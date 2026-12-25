import {
  EMAIL_MAX_LENGTH,
  isSessionRefreshRequestKey,
  isValidEmailAddress,
  isValidPassword,
  isValidUsername,
  normalizeUsername,
  PASSWORD_MAX_LENGTH,
  SESSION_REFRESH_REQUEST_HEADER,
  USERNAME_MAX_LENGTH,
} from '@image-playground/shared'
import { Elysia, t } from 'elysia'
import { accountProfileView } from '../lib/account-profile-view'
import { captureServerEvent } from '../lib/analytics'
import { passwordEntryAllowed, registrationEntryAllowed } from '../lib/auth-origin-policy'
import { capabilityUnavailable, isCapabilityEnabled } from '../lib/capabilities'
import { clientAddress } from '../lib/http'
import { log } from '../lib/logger'
import {
  PasswordResetDeliveryError,
  requestPasswordReset,
  resetPassword,
} from '../lib/password-reset'
import { createRateLimiter, createWindowLimiter } from '../lib/rate-limit'
import {
  issueRegistrationVerification,
  RegistrationVerificationIssueError,
} from '../lib/registration-verification'
import {
  listLoginMethods,
  registerUser,
  setOwnPassword,
  UserOperationError,
} from '../lib/user-admin'
import { resolveAuthUser } from '../lib/user-auth'
import { completePasswordLogin, findUserByUsername } from '../lib/user-login'
import {
  clearUserSessionCookie,
  readAccessExpiry,
  reclaimSwitchedAccount,
  refreshWebSessionToken,
  resolveRefreshSessionUserId,
  resolveSessionUserId,
  revokeUserSession,
  sessionClientFromRequest,
  setUserSessionCookie,
  USER_LOGOUT_PATH,
  USER_REFRESH_COOKIE,
  USER_SESSION_COOKIE,
} from '../lib/user-session'
import { endStageAuthorizationsForUser } from '../modules/agent/orchestration'

// 固定的无效账号 hash 仅用于等时校验，不是凭证或 secret。
function cookieValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=2,p=1$TTNDEQYYmWpQHJyMtmCCcw3/ju3Jwww0SB/ACmMN53U$9VqGN+Ud4kjOI2bzudleozWu49uFGhNeWn3lZCfSAdc'
const sourceLimiter = createRateLimiter({
  maxFailures: 5,
  windowMs: 60_000,
  lockMs: 10 * 60_000,
  maxEntries: 2048,
})

// 来源 header 可能在未锁定反代入口时被伪造；账号维度的第二道限速防止攻击者
// 轮换 IP/header 后继续对同一账号暴力尝试。
const accountLimiter = createRateLimiter({
  maxFailures: 10,
  windowMs: 60_000,
  lockMs: 10 * 60_000,
  maxEntries: 2048,
})

const registrationLimiter = createRateLimiter({
  maxFailures: 5,
  windowMs: 60 * 60_000,
  lockMs: 60 * 60_000,
  maxEntries: 2048,
})
const verificationSourceLimiter = createWindowLimiter(60 * 60_000, 2048)
const verificationEmailLimiter = createWindowLimiter(60 * 60_000, 2048)

// 找回密码单独计数，不和注册验证码共用额度：先注册、再找回的用户不会一上来就被拦。
// 额度沿用原来的数值：同一来源每小时 5 次、同一邮箱每小时 3 次。
const passwordResetSourceLimiter = createWindowLimiter(60 * 60_000, 2048)
const passwordResetEmailLimiter = createWindowLimiter(60 * 60_000, 2048)
const PASSWORD_RESET_SOURCE_MAX = 5
const PASSWORD_RESET_EMAIL_MAX = 3

/**
 * 授权回收是尽力而为。失败只记日志，会话和 cookie 仍在 finally 里清掉，
 * 避免回收事务出错时登出请求失败、登录态还留着。
 */
export async function finishLogout(
  token: string,
  clearCookie: () => void,
  reclaim: () => Promise<void>,
  refreshToken = '',
): Promise<void> {
  try {
    await reclaim()
  } catch (error) {
    log.warn(
      { err: error, event: 'auth.logout.reclaim_failed' },
      'stage authorization reclaim failed during logout',
    )
  } finally {
    clearCookie()
    await revokeUserSession(token, refreshToken)
  }
}

const passwordChangeLimiter = createRateLimiter({
  maxFailures: 10,
  windowMs: 60_000,
  lockMs: 10 * 60_000,
  maxEntries: 2048,
})

export const userAuthRoutes = new Elysia()
  .post(
    '/api/auth/password-reset/request',
    async ({ body, request, server, set, status }) => {
      if (
        !isCapabilityEnabled('accounts:login') ||
        !isCapabilityEnabled('accounts:email-verification')
      ) {
        return capabilityUnavailable('accounts:email-verification')
      }
      if (!passwordEntryAllowed(request)) return status(403, { error: 'login_method_unavailable' })
      const email = normalizeUsername(body.email)
      if (!isValidEmailAddress(email)) return status(400, { error: 'invalid_username' })
      const key = clientAddress(request, server?.requestIP(request)?.address ?? null)
      // 先查两个维度，都没满才各记一次：被拒的请求不消耗另一个维度的额度。
      const retryAfter = Math.max(
        passwordResetSourceLimiter.retryAfter(key, PASSWORD_RESET_SOURCE_MAX),
        passwordResetEmailLimiter.retryAfter(email, PASSWORD_RESET_EMAIL_MAX),
      )
      if (retryAfter > 0) {
        set.headers['retry-after'] = String(retryAfter)
        return status(429, { error: 'rate_limited', retry_after: retryAfter })
      }
      const sourceHit = passwordResetSourceLimiter.hit(key)
      const emailHit = passwordResetEmailLimiter.hit(email)
      try {
        await requestPasswordReset(email)
      } catch (error) {
        // Resend 明确拒绝（非 2xx）时邮件确定没发出，退回这次计数，用户可以马上重试。
        // 超时或连接中断时邮件可能已经发出，照常计数，避免 Resend 变慢时被反复请求、反复收信。
        if (error instanceof PasswordResetDeliveryError && error.rejected) {
          passwordResetSourceLimiter.refund(sourceHit)
          passwordResetEmailLimiter.refund(emailHit)
        }
        log.warn(
          { err: error, event: 'auth.password_reset.delivery_failed' },
          'password reset email delivery failed',
        )
        return status(503, { error: 'email_delivery_failed' })
      }
      return { ok: true }
    },
    { body: t.Object({ email: t.String({ minLength: 1, maxLength: EMAIL_MAX_LENGTH }) }) },
  )
  .post(
    '/api/auth/password-reset/confirm',
    async ({ body, status }) => {
      if (
        !isCapabilityEnabled('accounts:login') ||
        !isCapabilityEnabled('accounts:email-verification')
      ) {
        return capabilityUnavailable('accounts:email-verification')
      }
      if (!isValidPassword(body.password)) return status(400, { error: 'invalid_password' })
      try {
        await resetPassword(body.token, body.password)
      } catch (error) {
        if (error instanceof Error && error.message === 'invalid_password_reset') {
          return status(400, { error: 'invalid_password_reset' })
        }
        throw error
      }
      return { ok: true }
    },
    {
      body: t.Object({
        token: t.String({ minLength: 1, maxLength: 256 }),
        password: t.String({ minLength: 1, maxLength: PASSWORD_MAX_LENGTH }),
      }),
    },
  )
  .use(resolveAuthUser)
  .post(
    '/api/auth/register/verification',
    async ({ body, request, server, status }) => {
      if (!registrationEntryAllowed(request))
        return status(403, { error: 'login_method_unavailable' })
      if (
        !isCapabilityEnabled('accounts:self-register') ||
        !isCapabilityEnabled('accounts:email-verification')
      ) {
        return capabilityUnavailable('accounts:email-verification')
      }
      const email = normalizeUsername(body.email)
      if (!isValidEmailAddress(email)) return status(400, { error: 'invalid_username' })

      const source = clientAddress(request, server?.requestIP(request)?.address ?? null)
      if (verificationSourceLimiter.over(source, 5) || verificationEmailLimiter.over(email, 3)) {
        return status(429, { error: 'rate_limited' })
      }
      try {
        const verification = await issueRegistrationVerification(email)
        return {
          challenge_id: verification.challengeId,
          expires_in_seconds: verification.expiresInSeconds,
        }
      } catch (error) {
        if (error instanceof RegistrationVerificationIssueError) {
          return status(error.code === 'rate_limited' ? 429 : 503, { error: error.code })
        }
        throw error
      }
    },
    {
      body: t.Object({
        email: t.String({ minLength: 1, maxLength: EMAIL_MAX_LENGTH }),
      }),
    },
  )
  .post(
    '/api/auth/register',
    async ({ body, cookie, request, server, status }) => {
      if (!isCapabilityEnabled('accounts:self-register')) {
        return capabilityUnavailable('accounts:self-register')
      }
      if (!registrationEntryAllowed(request))
        return status(403, { error: 'login_method_unavailable' })
      // 自助注册只收邮箱；纯用户名只留给管理员建号。格式不对不计入限流失败次数。
      if (!isValidEmailAddress(body.username)) {
        return status(400, { error: 'invalid_username' })
      }

      const key = clientAddress(request, server?.requestIP(request)?.address ?? null)
      if (registrationLimiter.isLocked(key) || registrationLimiter.recordFailure(key)) {
        return status(429, { error: 'rate_limited' })
      }

      let registration: Awaited<ReturnType<typeof registerUser>>
      try {
        registration = await registerUser(body.username, body.password, {
          referralCode: body.referral_code,
          client: sessionClientFromRequest(request, server?.requestIP(request)?.address ?? null),
          verification: isCapabilityEnabled('accounts:email-verification')
            ? body.verification_id && body.verification_code
              ? { challengeId: body.verification_id, code: body.verification_code }
              : undefined
            : undefined,
        })
      } catch (error) {
        if (error instanceof UserOperationError) {
          if (error.code === 'username_taken') return status(409, { error: error.code })
          if (
            error.code === 'invalid_username' ||
            error.code === 'invalid_password' ||
            error.code === 'invalid_referral_code' ||
            error.code === 'registration_reward_unavailable' ||
            error.code === 'email_verification_required' ||
            error.code === 'invalid_email_verification' ||
            error.code === 'email_verification_expired'
          ) {
            return status(400, { error: error.code })
          }
        }
        throw error
      }

      const { issued, user } = registration
      await reclaimSwitchedAccount(cookie[USER_SESSION_COOKIE]?.value, user.id)
      setUserSessionCookie(cookie, issued)
      captureServerEvent({
        event: 'user_signed_up',
        distinctId: user.id,
        properties: { method: 'password', has_referral: Boolean(body.referral_code?.trim()) },
        setOnce: { signup_method: 'password', signed_up_at: new Date().toISOString() },
      })
      return status(201, {
        user: accountProfileView({
          id: user.id,
          username: user.username,
          nickname: null,
          bio: null,
          avatar_key: null,
          updated_at: user.updated_at,
        }),
      })
    },
    {
      body: t.Object({
        username: t.String({ minLength: 1, maxLength: EMAIL_MAX_LENGTH }),
        password: t.String({ minLength: 1, maxLength: PASSWORD_MAX_LENGTH }),
        referral_code: t.Optional(t.String({ maxLength: 64 })),
        verification_id: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
        verification_code: t.Optional(t.String({ pattern: '^[0-9]{6}$' })),
      }),
    },
  )
  .post(
    '/api/auth/login',
    async ({ body, cookie, request, server, status }) => {
      if (!isCapabilityEnabled('accounts:login')) return capabilityUnavailable('accounts:login')
      if (!passwordEntryAllowed(request)) return status(403, { error: 'login_method_unavailable' })

      const peer = server?.requestIP(request)?.address ?? null
      const key = clientAddress(request, peer)
      const username = normalizeUsername(body.username)
      if (sourceLimiter.isLocked(key) || accountLimiter.isLocked(username)) {
        return status(429, { error: 'rate_limited' })
      }
      const user = isValidUsername(username) ? await findUserByUsername(username) : null

      let passwordMatches = false
      try {
        passwordMatches = await Bun.password.verify(
          body.password,
          user?.password_hash ?? DUMMY_PASSWORD_HASH,
        )
      } catch {
        passwordMatches = false
      }

      if (!user || user.status !== 'active' || !passwordMatches) {
        const sourceLocked = sourceLimiter.recordFailure(key)
        const accountLocked = accountLimiter.recordFailure(username)
        const rateLimited = sourceLocked || accountLocked
        return status(rateLimited ? 429 : 401, {
          error: rateLimited ? 'rate_limited' : 'invalid_credentials',
        })
      }

      const authenticated = await completePasswordLogin(
        user.id,
        user.password_hash,
        sessionClientFromRequest(request, peer),
      )
      if (!authenticated) {
        sourceLimiter.recordFailure(key)
        accountLimiter.recordFailure(username)
        return status(401, { error: 'invalid_credentials' })
      }

      await reclaimSwitchedAccount(cookie[USER_SESSION_COOKIE]?.value, authenticated.user.id)
      setUserSessionCookie(cookie, authenticated.issued)
      sourceLimiter.recordSuccess(key)
      accountLimiter.recordSuccess(username)
      captureServerEvent({
        event: 'user_logged_in',
        distinctId: authenticated.user.id,
        properties: { method: 'password' },
      })
      return { user: authenticated.user }
    },
    {
      body: t.Object({
        username: t.String({ minLength: 1, maxLength: EMAIL_MAX_LENGTH }),
        password: t.String({ minLength: 1, maxLength: PASSWORD_MAX_LENGTH }),
      }),
    },
  )
  .post(USER_LOGOUT_PATH, async ({ cookie }) => {
    // 登录能力关掉之后，已经发出的会话仍要能退出。清理不能被这个开关挡住。
    const token = cookieValue(cookie[USER_SESSION_COOKIE]?.value)
    const refreshToken = cookieValue(cookie[USER_REFRESH_COOKIE]?.value)
    const userId = token
      ? ((await resolveSessionUserId(token)) ?? (await resolveRefreshSessionUserId(refreshToken)))
      : await resolveRefreshSessionUserId(refreshToken)
    await finishLogout(
      token,
      () => clearUserSessionCookie(cookie),
      async () => {
        if (userId) await endStageAuthorizationsForUser(userId)
      },
      refreshToken,
    )
    return { ok: true }
  })
  .post('/api/auth/refresh', async ({ cookie, request, server, status, set }) => {
    set.headers['cache-control'] = 'no-store'
    const requestKey = request.headers.get(SESSION_REFRESH_REQUEST_HEADER)
    if (requestKey !== null && !isSessionRefreshRequestKey(requestKey))
      return status(400, { error: 'invalid_refresh_request' })
    const refresh = cookieValue(cookie[USER_REFRESH_COOKIE]?.value)
    const access = cookieValue(cookie[USER_SESSION_COOKIE]?.value)
    const renewed = await refreshWebSessionToken(
      refresh,
      access,
      sessionClientFromRequest(request, server?.requestIP(request)?.address ?? null),
      requestKey,
    )
    if (!renewed.ok) {
      return status(renewed.error === 'unauthorized' ? 401 : 409, { error: renewed.error })
    }
    setUserSessionCookie(cookie, renewed)
    return { ok: true, access_expires_at: renewed.accessExpiresAt }
  })
  .get('/api/auth/me', async ({ authUser, cookie, status }) => {
    if (!isCapabilityEnabled('accounts:login')) return capabilityUnavailable('accounts:login')
    if (!authUser) return status(401, { error: 'unauthorized' })
    const accessExpiresAt = await readAccessExpiry(cookieValue(cookie[USER_SESSION_COOKIE]?.value))
    return { user: authUser, access_expires_at: accessExpiresAt }
  })
  .get('/api/auth/login-methods', async ({ authUser, status }) => {
    if (!isCapabilityEnabled('accounts:login')) return capabilityUnavailable('accounts:login')
    if (!authUser) return status(401, { error: 'unauthorized' })
    return listLoginMethods(authUser.id)
  })
  .post(
    '/api/auth/password',
    async ({ authUser, body, cookie, request, status }) => {
      if (!isCapabilityEnabled('accounts:login')) return capabilityUnavailable('accounts:login')
      if (!passwordEntryAllowed(request)) return status(403, { error: 'login_method_unavailable' })
      if (!authUser) return status(401, { error: 'unauthorized' })
      if (passwordChangeLimiter.isLocked(authUser.id)) return status(429, { error: 'rate_limited' })

      const raw = cookie[USER_SESSION_COOKIE]?.value
      let renewed: Awaited<ReturnType<typeof setOwnPassword>>
      try {
        renewed = await setOwnPassword(authUser.id, {
          currentPassword: body.current_password,
          newPassword: body.new_password,
          keepSessionToken: typeof raw === 'string' ? raw : '',
        })
      } catch (error) {
        if (error instanceof UserOperationError) {
          if (error.code === 'invalid_credentials') {
            const locked = passwordChangeLimiter.recordFailure(authUser.id)
            return status(locked ? 429 : 401, { error: locked ? 'rate_limited' : error.code })
          }
          if (error.code === 'current_password_required' || error.code === 'invalid_password') {
            return status(400, { error: error.code })
          }
        }
        throw error
      }
      passwordChangeLimiter.recordSuccess(authUser.id)
      if (renewed) setUserSessionCookie(cookie, renewed)
      return { ok: true }
    },
    {
      body: t.Object({
        current_password: t.Optional(t.String({ maxLength: PASSWORD_MAX_LENGTH })),
        new_password: t.String({ minLength: 1, maxLength: PASSWORD_MAX_LENGTH }),
      }),
    },
  )

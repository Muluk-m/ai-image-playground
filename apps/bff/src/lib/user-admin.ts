import { randomUUID } from 'node:crypto'
import { OAUTH_ONLY_PASSWORD_HASH } from '@image-playground/db'
import {
  ADMIN_USER_NOTE_MAX_LENGTH,
  isValidPassword,
  isValidUsername,
  type LoginMethodsView,
  NICKNAME_MAX_LENGTH,
  nicknameError,
  normalizeUsername,
} from '@image-playground/shared'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { loadAccountLifecyclePort } from './billing-ports'
import { isCapabilityEnabled } from './capabilities'
import { oauthUsernameCandidates } from './oauth/username'
import { revokePasswordResetTokens } from './password-reset'
import { captureProductEvent } from './product-analytics'
import { consumeRegistrationVerification } from './registration-verification'
import {
  type IssuedWebSession,
  issueUserSession,
  retainWebSessionAfterPasswordChange,
  revokeAllWebSessions,
  type SessionClient,
} from './user-session'

export type UserOperationErrorCode =
  | 'invalid_username'
  | 'invalid_password'
  | 'username_taken'
  | 'user_not_found'
  | 'invalid_status'
  | 'invalid_note'
  | 'account_disabled'
  | 'current_password_required'
  | 'invalid_credentials'
  | 'invalid_referral_code'
  | 'registration_reward_unavailable'
  | 'email_verification_required'
  | 'invalid_email_verification'
  | 'email_verification_expired'
  | 'invalid_password_reset'

export class UserOperationError extends Error {
  constructor(readonly code: UserOperationErrorCode) {
    super(code)
    this.name = 'UserOperationError'
  }
}

interface OperationalUser {
  id: string
  username: string
  status: 'active' | 'disabled'
  created_at: number
  updated_at: number
  last_login_at: number | null
}

export interface OperatorActor {
  operatorId?: string
  reason?: string
}

function operatorAudit(
  action: string,
  targetId: string,
  details: Record<string, unknown>,
  actor?: OperatorActor,
) {
  const operatorId = actor?.operatorId?.trim()
  const reason = actor?.reason?.trim()
  return {
    id: randomUUID(),
    operator_id: operatorId && operatorId.length <= 320 ? operatorId : 'admin',
    action,
    target_type: 'user',
    target_id: targetId,
    details: reason ? { ...details, reason } : details,
    created_at: Date.now(),
  }
}

// Bun's SQL driver reports the PostgreSQL SQLSTATE in `errno`; `code` holds its own transport code.
export function isUniqueViolation(error: unknown): boolean {
  const databaseError =
    error !== null && typeof error === 'object' && 'cause' in error ? error.cause : error
  if (databaseError === null || typeof databaseError !== 'object') return false
  const sqlState = 'errno' in databaseError ? databaseError.errno : null
  return String(sqlState) === '23505'
}

const operationalUserColumns = {
  id: schema.users.id,
  username: schema.users.username,
  status: schema.users.status,
  created_at: schema.users.created_at,
  updated_at: schema.users.updated_at,
  last_login_at: schema.users.last_login_at,
}

interface ProvisionUserOptions {
  source: 'operator' | 'self-registration'
  referralCode?: string
  verification?: { challengeId: string; code: string }
  client?: SessionClient | null
  actor?: OperatorActor
}

async function provisionUser(
  usernameInput: string,
  password: string,
  options: ProvisionUserOptions,
): Promise<{
  user: OperationalUser
  sessionToken: string | null
  issued: IssuedWebSession | null
}> {
  const username = normalizeUsername(usernameInput)
  if (!isValidUsername(username)) throw new UserOperationError('invalid_username')
  if (!isValidPassword(password)) throw new UserOperationError('invalid_password')
  const [existing] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.username, username))
    .limit(1)
  if (existing) throw new UserOperationError('username_taken')

  const now = Date.now()
  const id = randomUUID()
  const taskHooks = await loadAccountLifecyclePort()
  try {
    const result = await db.transaction(async (tx) => {
      let emailVerifiedAt: number | null = null
      if (
        options.source === 'self-registration' &&
        isCapabilityEnabled('accounts:email-verification')
      ) {
        if (!options.verification) {
          return { ok: false as const, verificationError: 'email_verification_required' as const }
        }
        const verificationError = await consumeRegistrationVerification(tx, {
          challengeId: options.verification.challengeId,
          email: username,
          code: options.verification.code,
          now,
        })
        if (verificationError) return { ok: false as const, verificationError }
        emailVerifiedAt = now
      }
      const passwordHash = await Bun.password.hash(password, { algorithm: 'argon2id' })

      const [created] = await tx
        .insert(schema.users)
        .values({
          id,
          username,
          password_hash: passwordHash,
          status: 'active',
          email_verified_at: emailVerifiedAt,
          created_at: now,
          updated_at: now,
        })
        .returning(operationalUserColumns)
      if (!created) throw new Error('created user missing')
      await tx.insert(schema.operator_audits).values(
        options.source === 'operator'
          ? operatorAudit('user.create', id, { username }, options.actor)
          : {
              ...operatorAudit('user.register', id, { username }),
              operator_id: id,
            },
      )
      await taskHooks.onUserCreated({
        tx,
        userId: id,
        source: options.source,
        referralCode: options.referralCode,
      })
      const issued =
        options.source === 'self-registration'
          ? await issueUserSession(id, tx, options.client)
          : null
      return { ok: true as const, user: created, sessionToken: issued?.accessToken ?? null, issued }
    })
    if (!result.ok) throw new UserOperationError(result.verificationError)
    if (options.source === 'self-registration')
      captureProductEvent(id, 'account_registered', { method: 'password' })
    return { user: result.user, sessionToken: result.sessionToken, issued: result.issued }
  } catch (error) {
    if (isUniqueViolation(error)) throw new UserOperationError('username_taken')
    throw error
  }
}

export async function createUser(
  usernameInput: string,
  password: string,
  actor?: OperatorActor,
): Promise<OperationalUser> {
  return (await provisionUser(usernameInput, password, { source: 'operator', actor })).user
}

export async function registerUser(
  usernameInput: string,
  password: string,
  options: {
    referralCode?: string
    verification?: { challengeId: string; code: string }
    client?: SessionClient | null
  } = {},
): Promise<{ user: OperationalUser; sessionToken: string; issued: IssuedWebSession }> {
  const result = await provisionUser(usernameInput, password, {
    source: 'self-registration',
    ...options,
  })
  if (!result.sessionToken || !result.issued) throw new Error('registered user session missing')
  return { user: result.user, sessionToken: result.sessionToken, issued: result.issued }
}

export interface OAuthIdentityInput {
  readonly provider: string
  readonly subject: string
  readonly email: string | null
  /** Only an explicit verified assertion can seed a login email. */
  readonly emailVerified?: boolean
  readonly displayName: string | null
}

export interface OAuthLoginResult {
  readonly user: { id: string; username: string }
  readonly sessionToken: string
  readonly issued: IssuedWebSession
  /** 这次登录新建了账号（首次 OAuth 登录即注册）。 */
  readonly registered?: true
}

export type OAuthLoginOutcome = OAuthLoginResult | { readonly registrationClosed: true }

function oauthNickname(displayName: string | null): string | null {
  if (!displayName) return null
  const nickname = Array.from(displayName.trim()).slice(0, NICKNAME_MAX_LENGTH).join('').trim()
  return nicknameError(nickname) === null ? nickname : null
}

async function loginExistingIdentity(
  identity: OAuthIdentityInput,
  userId: string,
  client?: SessionClient | null,
): Promise<OAuthLoginResult> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        id: schema.users.id,
        username: schema.users.username,
        status: schema.users.status,
        nickname: schema.users.nickname,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for('update')
    if (!current) throw new UserOperationError('user_not_found')
    if (current.status !== 'active') throw new UserOperationError('account_disabled')

    const now = Date.now()
    await tx
      .update(schema.user_identities)
      .set({
        email: identity.email ? normalizeUsername(identity.email) : null,
        display_name: identity.displayName,
      })
      .where(
        and(
          eq(schema.user_identities.provider, identity.provider),
          eq(schema.user_identities.subject, identity.subject),
          eq(schema.user_identities.user_id, current.id),
        ),
      )
    await tx
      .update(schema.users)
      .set({
        ...(current.nickname === null ? { nickname: oauthNickname(identity.displayName) } : {}),
        last_login_at: now,
        updated_at: now,
      })
      .where(eq(schema.users.id, current.id))
    const issued = await issueUserSession(current.id, tx, client)
    return {
      user: { id: current.id, username: current.username },
      sessionToken: issued.accessToken,
      issued,
    }
  })
}

async function findIdentityUserId(identity: OAuthIdentityInput): Promise<string | null> {
  const [row] = await db
    .select({ user_id: schema.user_identities.user_id })
    .from(schema.user_identities)
    .where(
      and(
        eq(schema.user_identities.provider, identity.provider),
        eq(schema.user_identities.subject, identity.subject),
      ),
    )
    .limit(1)
  return row?.user_id ?? null
}

/** Candidates already claimed are dropped up front so a collision does not abort a transaction. */
async function firstFreeUsernames(candidates: string[]): Promise<string[]> {
  const taken = await db
    .select({ username: schema.users.username })
    .from(schema.users)
    .where(inArray(schema.users.username, candidates))
  const claimed = new Set(taken.map((row) => row.username))
  const free = candidates.filter((candidate) => !claimed.has(candidate))
  return free.length > 0 ? free : candidates.slice(-1)
}

/** Signs in a third-party subject, provisioning an account on first sight. */
export async function loginWithOAuthIdentity(
  identity: OAuthIdentityInput,
  options: { allowRegistration: boolean; referralCode?: string; client?: SessionClient | null },
): Promise<OAuthLoginOutcome> {
  const email = identity.email ? normalizeUsername(identity.email) : null
  const existingUserId = await findIdentityUserId(identity)
  if (existingUserId) return loginExistingIdentity(identity, existingUserId, options.client)
  if (!options.allowRegistration) return { registrationClosed: true }

  const taskHooks = await loadAccountLifecyclePort()
  const candidates = await firstFreeUsernames(
    oauthUsernameCandidates({
      ...identity,
      email: identity.emailVerified === true ? email : null,
    }),
  )
  for (const username of candidates) {
    const now = Date.now()
    const userId = randomUUID()
    try {
      const registered = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(schema.users)
          .values({
            id: userId,
            username,
            password_hash: OAUTH_ONLY_PASSWORD_HASH,
            status: 'active',
            email_verified_at: identity.emailVerified === true && email ? now : null,
            nickname: oauthNickname(identity.displayName),
            created_at: now,
            updated_at: now,
            last_login_at: now,
          })
          .returning({ id: schema.users.id, username: schema.users.username })
        if (!created) throw new Error('created user missing')
        await tx.insert(schema.user_identities).values({
          id: randomUUID(),
          user_id: created.id,
          provider: identity.provider,
          subject: identity.subject,
          email,
          display_name: identity.displayName,
          created_at: now,
        })
        await tx.insert(schema.operator_audits).values({
          ...operatorAudit('user.oauth-register', created.id, {
            username,
            provider: identity.provider,
          }),
          operator_id: created.id,
        })
        // Shares the password-signup hook so a paid deployment still grants the signup credits.
        await taskHooks.onUserCreated({
          tx,
          userId: created.id,
          source: 'self-registration',
          referralCode: options.referralCode,
          oauthProvider: identity.provider,
        })
        const issued = await issueUserSession(created.id, tx, options.client)
        return {
          user: created,
          sessionToken: issued.accessToken,
          issued,
          registered: true as const,
        }
      })
      captureProductEvent(userId, 'account_registered', { method: identity.provider })
      return registered
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      // A concurrent callback for the same subject wins the identity index; join its account.
      const raced = await findIdentityUserId(identity)
      if (raced) return loginExistingIdentity(identity, raced, options.client)
    }
  }
  throw new UserOperationError('username_taken')
}

export async function listLoginMethods(userId: string): Promise<LoginMethodsView> {
  const [user] = await db
    .select({ password_hash: schema.users.password_hash })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1)
  if (!user) throw new UserOperationError('user_not_found')

  const identities = await db
    .select({
      provider: schema.user_identities.provider,
      email: schema.user_identities.email,
      linked_at: schema.user_identities.created_at,
    })
    .from(schema.user_identities)
    .where(eq(schema.user_identities.user_id, userId))
    .orderBy(asc(schema.user_identities.created_at))

  return { password: user.password_hash !== OAUTH_ONLY_PASSWORD_HASH, identities }
}

/** Self-service counterpart of resetUserPassword: the caller's own session must survive. */
export async function setOwnPassword(
  userId: string,
  input: { currentPassword?: string; newPassword: string; keepSessionToken: string },
): Promise<IssuedWebSession | null> {
  if (!isValidPassword(input.newPassword)) throw new UserOperationError('invalid_password')

  const [user] = await db
    .select({ password_hash: schema.users.password_hash })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1)
  if (!user) throw new UserOperationError('user_not_found')

  if (user.password_hash !== OAUTH_ONLY_PASSWORD_HASH) {
    if (!input.currentPassword) throw new UserOperationError('current_password_required')
    const matches = await Bun.password
      .verify(input.currentPassword, user.password_hash)
      .catch(() => false)
    if (!matches) throw new UserOperationError('invalid_credentials')
  }

  const passwordHash = await Bun.password.hash(input.newPassword, { algorithm: 'argon2id' })
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ password_hash: schema.users.password_hash })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for('update')
    if (!current) throw new UserOperationError('user_not_found')
    // 两次并发改密时，后一次拿的旧密码已经作废，不能再放它通过。
    if (current.password_hash !== user.password_hash) {
      throw new UserOperationError('invalid_credentials')
    }

    await tx
      .update(schema.users)
      .set({ password_hash: passwordHash, updated_at: Date.now() })
      .where(eq(schema.users.id, userId))
    await revokePasswordResetTokens(tx, userId)
    const renewed = await retainWebSessionAfterPasswordChange(tx, userId, input.keepSessionToken)
    await tx.insert(schema.operator_audits).values({
      ...operatorAudit('user.password.self-update', userId, {
        sessions_revoked: renewed.revoked,
      }),
      operator_id: userId,
    })
    return renewed.issued
  })
}

/** Attaches a third-party subject to an account that is already signed in. Never provisions. */
export async function linkOAuthIdentity(
  userId: string,
  identity: OAuthIdentityInput,
): Promise<'linked' | 'identity_taken'> {
  const owner = await findIdentityUserId(identity)
  if (owner) return owner === userId ? 'linked' : 'identity_taken'

  try {
    await db.transaction(async (tx) => {
      await tx.insert(schema.user_identities).values({
        id: randomUUID(),
        user_id: userId,
        provider: identity.provider,
        subject: identity.subject,
        email: identity.email ? normalizeUsername(identity.email) : null,
        display_name: identity.displayName,
        created_at: Date.now(),
      })
      await tx.insert(schema.operator_audits).values({
        ...operatorAudit('user.identity.link', userId, { provider: identity.provider }),
        operator_id: userId,
      })
    })
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    return (await findIdentityUserId(identity)) === userId ? 'linked' : 'identity_taken'
  }
  return 'linked'
}

export async function unlinkOAuthIdentity(
  userId: string,
  provider: string,
): Promise<'unlinked' | 'not_linked' | 'last_login_method' | 'protected_identity'> {
  return db.transaction(async (tx) => {
    // 锁 users 行让并发解绑串行化，否则两个 provider 可以各自看到「还有另一个」而全被解掉。
    const [user] = await tx
      .select({ password_hash: schema.users.password_hash })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for('update')
    if (!user) throw new UserOperationError('user_not_found')

    const identities = await tx
      .select({
        id: schema.user_identities.id,
        provider: schema.user_identities.provider,
        subject: schema.user_identities.subject,
      })
      .from(schema.user_identities)
      .where(eq(schema.user_identities.user_id, userId))
    const target = identities.find((row) => row.provider === provider)
    if (!target) return 'not_linked'
    const unlinkPolicy = (await loadAccountLifecyclePort()).canUnlinkOAuthIdentity
    if (unlinkPolicy) {
      const decision = await unlinkPolicy({ tx, userId, provider, subject: target.subject })
      if (!decision.allowed) return 'protected_identity'
    }
    if (user.password_hash === OAUTH_ONLY_PASSWORD_HASH && identities.length === 1) {
      return 'last_login_method'
    }

    await tx.delete(schema.user_identities).where(eq(schema.user_identities.id, target.id))
    await tx.insert(schema.operator_audits).values({
      ...operatorAudit('user.identity.unlink', userId, { provider }),
      operator_id: userId,
    })
    return 'unlinked'
  })
}

export async function setUserStatus(
  userId: string,
  status: string,
  actor?: OperatorActor,
): Promise<OperationalUser> {
  if (status !== 'active' && status !== 'disabled') {
    throw new UserOperationError('invalid_status')
  }

  const changed = await db.transaction(async (tx) => {
    const [user] = await tx
      .update(schema.users)
      .set({ status, updated_at: Date.now() })
      .where(eq(schema.users.id, userId))
      .returning(operationalUserColumns)
    if (!user) return null
    if (status === 'disabled') {
      await revokeAllWebSessions(tx, userId, 'account_disabled')
    }
    await tx
      .insert(schema.operator_audits)
      .values(operatorAudit('user.status.update', userId, { status }, actor))
    return user
  })
  if (!changed) throw new UserOperationError('user_not_found')
  return changed
}

export async function setAdminUserNote(
  userId: string,
  input: string,
  actor?: OperatorActor,
): Promise<string> {
  const note = input.trim()
  if (note.length > ADMIN_USER_NOTE_MAX_LENGTH) throw new UserOperationError('invalid_note')

  await db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1)
      .for('update')
    if (!user) throw new UserOperationError('user_not_found')

    if (note) {
      const now = Date.now()
      await tx
        .insert(schema.admin_user_notes)
        .values({ user_id: userId, note, updated_at: now })
        .onConflictDoUpdate({
          target: schema.admin_user_notes.user_id,
          set: { note, updated_at: now },
        })
    } else {
      await tx.delete(schema.admin_user_notes).where(eq(schema.admin_user_notes.user_id, userId))
    }
    await tx
      .insert(schema.operator_audits)
      .values(operatorAudit('user.note.update', userId, { has_note: Boolean(note) }, actor))
  })
  return note
}

export async function resetUserPassword(
  userId: string,
  password: string,
  actor?: OperatorActor,
): Promise<void> {
  if (!isValidPassword(password)) throw new UserOperationError('invalid_password')
  const passwordHash = await Bun.password.hash(password, { algorithm: 'argon2id' })

  const changed = await db.transaction(async (tx) => {
    const rows = await tx
      .update(schema.users)
      .set({ password_hash: passwordHash, updated_at: Date.now() })
      .where(eq(schema.users.id, userId))
      .returning({ id: schema.users.id })
    if (rows.length === 0) return false
    const revoked = await revokeAllWebSessions(tx, userId, 'password_reset')
    await revokePasswordResetTokens(tx, userId)
    await tx
      .insert(schema.operator_audits)
      .values(operatorAudit('user.password.reset', userId, { sessions_revoked: revoked }, actor))
    return true
  })
  if (!changed) throw new UserOperationError('user_not_found')
}

export async function revokeUserSessions(userId: string, actor?: OperatorActor): Promise<number> {
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1)
      .for('update')
    if (!user) throw new UserOperationError('user_not_found')
    const revoked = await revokeAllWebSessions(tx, userId, 'sessions_revoked')
    await tx
      .insert(schema.operator_audits)
      .values(operatorAudit('user.sessions.revoke', userId, { sessions_revoked: revoked }, actor))
    return revoked
  })
}

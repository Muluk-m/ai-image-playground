import './appearance.css'
import {
  OAUTH_ERROR_QUERY_PARAM,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  passwordProblem,
} from '@image-playground/shared'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import Overlay from '../components/patterns/Overlay'
import { Button } from '../components/ui/button'
import { Icon } from '../components/ui/icon'
import { Input } from '../components/ui/input'
import { Label } from '../components/ui/label'
import { useTranslation } from '../i18n'
import {
  AuthRequestError,
  confirmPasswordReset,
  fetchLoginOptions,
  type LoginOptions,
  loginUser,
  oauthStartUrl,
  registerUser,
  requestPasswordReset,
  requestRegistrationVerification,
} from '../lib/authClient'
import { isClientCapabilityEnabled } from '../lib/clientCapabilities'
import { PrivateWebSupportsReferrals } from '../lib/privateOverlay'
import { bffBaseUrl } from '../lib/runtimeConfig'
import AuthConsent from './AuthConsent'
import type { LoginPromptReason } from './loginPrompt'
import { OAuthProviderMark } from './OAuthProviderMark'
import { preservePendingSubmissionForLogin } from './pendingSubmission'
import { type RegistrationCredentials, RegistrationPanel } from './RegistrationPanel'

function AuthBrand() {
  const { t } = useTranslation('auth')
  return (
    <div className="auth-wordmark">
      <img src="/brand/muvloom-mark.svg" alt="" width={28} height={28} />
      <span>{t('brand.name')}</span>
    </div>
  )
}
function AuthShowcase() {
  const { t } = useTranslation('auth')
  return (
    <section className="auth-creator-art">
      <img className="auth-creator-cover" src="/website-assets/creator-hero.webp" alt="" />
      <AuthBrand />
      <h2>
        {t('showcase.headlineLine1')}
        <br />
        {t('showcase.headlineLine2')}
      </h2>
    </section>
  )
}

/** 叶子名与 BFF 的 `error.code` 同名，新增错误码时两边对照即可。 */
type LoginErrorKey =
  | 'login.invalid_credentials'
  | 'login.rate_limited'
  | 'login.fallback'
  | 'oauth.registration_closed'
  | 'oauth.invalid_referral_code'
  | 'oauth.registration_reward_unavailable'
  | 'oauth.account_disabled'
  | 'oauth.access_denied'
  | 'oauth.fallback'
  | 'registration.username_taken'
  | 'registration.invalid_username'
  | 'registration.invalid_password'
  | 'registration.rate_limited'
  | 'registration.invalid_referral_code'
  | 'registration.registration_reward_unavailable'
  | 'registration.fallback'
  | 'registration.email_delivery_failed'
  | 'registration.email_verification_required'
  | 'registration.invalid_email_verification'
  | 'registration.email_verification_expired'
  | 'recovery.invalid_password'
  | 'recovery.invalid_password_reset'
  | 'recovery.email_delivery_failed'
  | 'recovery.rate_limited'
  | 'recovery.fallback'
  | 'validation.passwordBlank'
  | 'validation.passwordLength'
  | 'validation.passwordMismatch'

function loginErrorKey(error: unknown): LoginErrorKey {
  if (error instanceof AuthRequestError) {
    if (error.code === 'invalid_credentials') return 'login.invalid_credentials'
    if (error.code === 'rate_limited') return 'login.rate_limited'
  }
  return 'login.fallback'
}

function recoveryErrorKey(error: unknown): LoginErrorKey {
  if (error instanceof AuthRequestError) {
    if (error.code === 'invalid_password') return 'recovery.invalid_password'
    if (error.code === 'invalid_password_reset') return 'recovery.invalid_password_reset'
    if (error.code === 'email_delivery_failed') return 'recovery.email_delivery_failed'
    if (error.code === 'rate_limited') return 'recovery.rate_limited'
  }
  return 'recovery.fallback'
}

function oauthErrorKey(code: string): LoginErrorKey {
  if (code === 'registration_closed') return 'oauth.registration_closed'
  if (code === 'invalid_referral_code') return 'oauth.invalid_referral_code'
  if (code === 'registration_reward_unavailable') return 'oauth.registration_reward_unavailable'
  if (code === 'account_disabled') return 'oauth.account_disabled'
  if (code === 'access_denied') return 'oauth.access_denied'
  return 'oauth.fallback'
}

function cliConfirmationReturnUrl(): string | null {
  if (typeof window === 'undefined') return null
  const target = new URL(window.location.href).searchParams.get('return_to')
  if (
    !target ||
    !/^\/oauth\/device(?:\?|$)/.test(target) ||
    target.startsWith('//') ||
    /[\u0000-\u001f\u007f\\]/.test(target)
  )
    return null
  return `${bffBaseUrl()}${target}`
}

function registrationErrorKey(error: unknown): LoginErrorKey {
  if (error instanceof AuthRequestError) {
    if (error.code === 'username_taken') return 'registration.username_taken'
    if (error.code === 'invalid_username') return 'registration.invalid_username'
    if (error.code === 'invalid_password') return 'registration.invalid_password'
    if (error.code === 'rate_limited') return 'registration.rate_limited'
    if (error.code === 'email_delivery_failed') return 'registration.email_delivery_failed'
    if (error.code === 'email_verification_required') {
      return 'registration.email_verification_required'
    }
    if (error.code === 'invalid_email_verification') {
      return 'registration.invalid_email_verification'
    }
    if (error.code === 'email_verification_expired') {
      return 'registration.email_verification_expired'
    }
    if (error.code === 'invalid_referral_code') return 'registration.invalid_referral_code'
    if (error.code === 'registration_reward_unavailable') {
      return 'registration.registration_reward_unavailable'
    }
  }
  return 'registration.fallback'
}

interface LoginDialogProps {
  onClose: () => void
  presentation?: 'dialog' | 'page'
  plansHref?: string
  onAuthenticated?: () => void
  /** 为什么弹出来：决定副标题那一句，其余流程完全一样。 */
  reason?: LoginPromptReason
}

/**
 * 登录框。访客不登录也能用工作台：进入工作台时可能自动出现，顶栏登录和需要
 * 账号的动作也会打开它。它是浮层而不是整页——身后那半张草稿、那条提示词都还在。
 *
 * 登录成功后整页 reload：地址栏不动，重新启动时 AuthGate 会把匿名期间攒下的
 * 本地历史认领进账号，channel 与同步引擎也一并按新身份重来。
 */
export function LoginDialog({
  onClose,
  reason = 'gated-action',
  presentation = 'dialog',
  onAuthenticated,
  plansHref,
}: LoginDialogProps) {
  const { t } = useTranslation(['auth', 'common'])
  const { t: tError } = useTranslation('errors')
  const [options, setOptions] = useState<LoginOptions | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const passwordEnabled = options?.loginMethods.password === true
  const registrationEnabled =
    options?.loginMethods.registration === true &&
    isClientCapabilityEnabled('accounts:self-register')
  const emailVerificationEnabled = isClientCapabilityEnabled('accounts:email-verification')
  const referralEnabled =
    PrivateWebSupportsReferrals &&
    registrationEnabled &&
    isClientCapabilityEnabled('billing:credits')
  const [referralCode, setReferralCode] = useState(() =>
    typeof window === 'undefined'
      ? ''
      : (new URLSearchParams(window.location.search).get('ref') ?? ''),
  )
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [pending, setPending] = useState(false)
  const [errorKey, setErrorKey] = useState<LoginErrorKey | null>(null)
  const [retryAfterSeconds, setRetryAfterSeconds] = useState<number | null>(null)
  const [view, setView] = useState<'login' | 'registration' | 'recovery'>('login')
  const [recoverySent, setRecoverySent] = useState(false)
  const [resetToken, setResetToken] = useState<string | null>(null)
  const [newPassword, setNewPassword] = useState('')
  const [confirmNewPassword, setConfirmNewPassword] = useState('')
  const [showNewPassword, setShowNewPassword] = useState(false)
  const [showConfirmNewPassword, setShowConfirmNewPassword] = useState(false)
  const [resetComplete, setResetComplete] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const previousView = useRef(view)
  useEffect(() => {
    if (previousView.current !== view) {
      panelRef.current?.querySelector('h1')?.focus({ preventScroll: true })
      previousView.current = view
    }
  }, [view])
  const providers = options?.providers ?? []
  const retryWait =
    errorKey === 'recovery.rate_limited' && retryAfterSeconds !== null
      ? retryAfterSeconds < 60
        ? { key: 'recovery.rate_limited_wait_seconds', count: retryAfterSeconds }
        : { key: 'recovery.rate_limited_wait_minutes', count: Math.ceil(retryAfterSeconds / 60) }
      : null
  const error = errorKey
    ? retryWait
      ? (t as unknown as (key: string, opts?: Record<string, unknown>) => string)(retryWait.key, {
          count: retryWait.count,
        })
      : errorKey.startsWith('recovery.') || errorKey.startsWith('validation.')
        ? (t as unknown as (key: string, opts?: Record<string, unknown>) => string)(errorKey, {
            min: PASSWORD_MIN_LENGTH,
            max: PASSWORD_MAX_LENGTH,
          })
        : (tError as unknown as (key: string) => string)(errorKey)
    : null

  useEffect(() => {
    let cancelled = false
    setLoadFailed(false)
    void fetchLoginOptions().then(
      (available) => {
        if (cancelled) return
        setOptions(available)
        if (
          available.loginMethods.registration &&
          isClientCapabilityEnabled('accounts:self-register') &&
          PrivateWebSupportsReferrals &&
          isClientCapabilityEnabled('billing:credits') &&
          new URLSearchParams(window.location.search).get('ref')
        ) {
          setView('registration')
        }
      },
      () => {
        if (!cancelled) setLoadFailed(true)
      },
    )
    return () => {
      cancelled = true
    }
  }, [loadAttempt])

  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get('reset_token')
    if (token) {
      setResetToken(token)
      setView('recovery')
    }
  }, [])

  useEffect(() => {
    const url = new URL(window.location.href)
    const code = url.searchParams.get(OAUTH_ERROR_QUERY_PARAM)
    if (!code) return
    setErrorKey(oauthErrorKey(code))
    // Strip the parameter so a reload does not resurface a failure the user already saw.
    url.searchParams.delete(OAUTH_ERROR_QUERY_PARAM)
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!passwordEnabled || !username.trim() || !password || pending) return
    setPending(true)
    setErrorKey(null)
    try {
      await loginUser(username, password)
      preservePendingSubmissionForLogin()
      const confirmationUrl = cliConfirmationReturnUrl()
      if (confirmationUrl) window.location.assign(confirmationUrl)
      else if (onAuthenticated) onAuthenticated()
      else window.location.reload()
    } catch (err) {
      setErrorKey(loginErrorKey(err))
      setPending(false)
    }
  }

  async function submitRecovery(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (resetToken) {
      if (!newPassword || pending) return
      const problem = passwordProblem(newPassword)
      if (problem) {
        setErrorKey(problem === 'blank' ? 'validation.passwordBlank' : 'validation.passwordLength')
        return
      }
      if (newPassword !== confirmNewPassword) {
        setErrorKey('validation.passwordMismatch')
        return
      }
      setPending(true)
      setErrorKey(null)
      setRetryAfterSeconds(null)
      try {
        await confirmPasswordReset(resetToken, newPassword)
        setResetComplete(true)
        setResetToken(null)
        setNewPassword('')
        setConfirmNewPassword('')
        window.history.replaceState(null, '', window.location.pathname)
      } catch (err) {
        setRetryAfterSeconds(err instanceof AuthRequestError ? err.retryAfterSeconds : null)
        setErrorKey(recoveryErrorKey(err))
      } finally {
        setPending(false)
      }
      return
    }
    if (!username.trim() || pending) return
    setPending(true)
    setErrorKey(null)
    setRetryAfterSeconds(null)
    try {
      await requestPasswordReset(username)
      setRecoverySent(true)
    } catch (err) {
      setRetryAfterSeconds(err instanceof AuthRequestError ? err.retryAfterSeconds : null)
      setErrorKey(recoveryErrorKey(err))
    } finally {
      setPending(false)
    }
  }

  async function requestVerification(
    email: string,
  ): Promise<{ challengeId: string; expiresInSeconds: number } | null> {
    if (!registrationEnabled || pending) return null
    setPending(true)
    setErrorKey(null)
    try {
      return await requestRegistrationVerification(email)
    } catch (err) {
      setErrorKey(registrationErrorKey(err))
      return null
    } finally {
      setPending(false)
    }
  }

  async function submitRegistration(credentials: RegistrationCredentials): Promise<void> {
    if (!registrationEnabled || pending) return
    setPending(true)
    setErrorKey(null)
    try {
      await registerUser(credentials.username, credentials.password, {
        referralCode: referralEnabled ? referralCode : undefined,
        verification: credentials.verification,
      })
      preservePendingSubmissionForLogin()
      const confirmationUrl = cliConfirmationReturnUrl()
      if (confirmationUrl) window.location.assign(confirmationUrl)
      else if (onAuthenticated) onAuthenticated()
      else window.location.reload()
    } catch (err) {
      setErrorKey(registrationErrorKey(err))
      setPending(false)
    }
  }

  const invitationField = referralEnabled ? (
    <div className="auth-referral">
      <Label className="mt-4 grid gap-2 first:mt-0">
        <span>{t('referral.label')}</span>
        <Input
          name="referral_code"
          value={referralCode}
          maxLength={64}
          onChange={(event) => {
            setReferralCode(event.currentTarget.value)
            setErrorKey(null)
          }}
          autoCapitalize="none"
          spellCheck={false}
          autoComplete="off"
          disabled={pending}
          placeholder={t('referral.placeholder')}
        />
      </Label>
    </div>
  ) : null
  const providerButtons =
    providers.length > 0 ? (
      <>
        <div className="grid auto-cols-fr grid-flow-col gap-2" data-auth-providers>
          {providers.map((provider) => (
            <Button
              key={provider.id}
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => {
                preservePendingSubmissionForLogin()
                window.location.href = oauthStartUrl(
                  provider.id,
                  view === 'registration' && referralEnabled ? referralCode : undefined,
                )
              }}
            >
              <OAuthProviderMark provider={provider} />
              <span>{provider.label}</span>
            </Button>
          ))}
        </div>
        {passwordEnabled || (view === 'registration' && registrationEnabled) ? (
          <div className="auth-divider">
            <span>
              {view === 'registration' ? t('login.dividerRegister') : t('login.dividerLogin')}
            </span>
          </div>
        ) : null}
      </>
    ) : null

  const content = (
    <div
      role={presentation === 'dialog' ? 'dialog' : undefined}
      aria-modal={presentation === 'dialog' ? true : undefined}
      aria-label={t('dialog.label')}
      className={`auth-surface ${presentation === 'page' ? 'auth-page' : 'auth-dialog'}`}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="absolute right-4 top-4 z-10 text-muted-foreground"
        disabled={pending}
        onClick={onClose}
        aria-label={presentation === 'page' ? t('page.back') : t('dialog.close')}
      >
        <Icon name={presentation === 'page' ? 'back' : 'close'} />
      </Button>

      {presentation === 'page' ? <AuthShowcase /> : null}

      <section className="auth-panel">
        <div className="auth-panel-content" ref={panelRef}>
          <AuthBrand />
          {view === 'registration' && registrationEnabled ? (
            <RegistrationPanel
              plansHref={plansHref}
              pending={pending}
              error={error}
              onClearError={() => setErrorKey(null)}
              verificationEnabled={emailVerificationEnabled}
              onRequestVerification={requestVerification}
              onBack={() => {
                setErrorKey(null)
                setView('login')
              }}
              invitationField={invitationField}
              onRegister={(credentials) => void submitRegistration(credentials)}
            >
              {providerButtons}
            </RegistrationPanel>
          ) : view === 'recovery' ? (
            <div className="auth-form-view auth-login">
              <h1 className="text-xl font-semibold text-foreground" tabIndex={-1}>
                {t('recovery.title')}
              </h1>
              {resetComplete ? (
                <p className="mt-4 text-sm text-muted-foreground">{t('recovery.complete')}</p>
              ) : recoverySent ? (
                <p className="mt-4 text-sm text-muted-foreground">{t('recovery.sent')}</p>
              ) : (
                <form
                  className="auth-form"
                  noValidate={Boolean(resetToken)}
                  onSubmit={(event) => void submitRecovery(event)}
                >
                  <Label className="mt-4 grid gap-2">
                    <span>{resetToken ? t('recovery.newPassword') : t('login.emailLabel')}</span>
                    {resetToken ? (
                      <div className="relative">
                        <Input
                          type={showNewPassword ? 'text' : 'password'}
                          className="pr-10"
                          value={newPassword}
                          disabled={pending}
                          placeholder={t('registration.passwordPlaceholder', {
                            min: PASSWORD_MIN_LENGTH,
                            max: PASSWORD_MAX_LENGTH,
                          })}
                          onChange={(event) => {
                            setNewPassword(event.currentTarget.value)
                            setErrorKey(null)
                          }}
                          autoComplete="new-password"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="absolute right-0.5 top-0.5 text-muted-foreground"
                          onClick={() => setShowNewPassword((value) => !value)}
                          disabled={pending}
                          aria-label={showNewPassword ? t('password.hide') : t('password.show')}
                        >
                          <Icon name={showNewPassword ? 'hidden' : 'visible'} />
                        </Button>
                      </div>
                    ) : (
                      <Input
                        type="email"
                        value={username}
                        disabled={pending}
                        placeholder={t('login.emailPlaceholder')}
                        onChange={(event) => {
                          setUsername(event.currentTarget.value)
                          setErrorKey(null)
                        }}
                        autoComplete="email"
                      />
                    )}
                  </Label>
                  {resetToken ? (
                    <Label className="mt-4 grid gap-2">
                      <span>{t('registration.confirmationLabel')}</span>
                      <div className="relative">
                        <Input
                          type={showConfirmNewPassword ? 'text' : 'password'}
                          className="pr-10"
                          value={confirmNewPassword}
                          disabled={pending}
                          placeholder={t('registration.confirmationPlaceholder')}
                          onChange={(event) => {
                            setConfirmNewPassword(event.currentTarget.value)
                            setErrorKey(null)
                          }}
                          autoComplete="new-password"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="absolute right-0.5 top-0.5 text-muted-foreground"
                          onClick={() => setShowConfirmNewPassword((value) => !value)}
                          disabled={pending}
                          aria-label={
                            showConfirmNewPassword
                              ? t('password.hideConfirmation')
                              : t('password.showConfirmation')
                          }
                        >
                          <Icon name={showConfirmNewPassword ? 'hidden' : 'visible'} />
                        </Button>
                      </div>
                    </Label>
                  ) : null}
                  {error ? (
                    <p role="alert" className="auth-error">
                      {error}
                    </p>
                  ) : null}
                  <Button
                    type="submit"
                    className="mt-4 w-full"
                    disabled={
                      pending ||
                      (resetToken ? !newPassword || !confirmNewPassword : !username.trim())
                    }
                  >
                    {pending ? <Icon name="loading" className="animate-spin" /> : null}
                    {resetToken
                      ? pending
                        ? t('recovery.resetting')
                        : t('recovery.resetSubmit')
                      : pending
                        ? t('recovery.submitting')
                        : t('recovery.submit')}
                  </Button>
                </form>
              )}
              <Button
                type="button"
                variant="link"
                size="xs"
                disabled={pending}
                onClick={() => {
                  setView('login')
                  setRecoverySent(false)
                  setResetComplete(false)
                  setResetToken(null)
                  setNewPassword('')
                  setConfirmNewPassword('')
                  setErrorKey(null)
                }}
              >
                {t('recovery.back')}
              </Button>
            </div>
          ) : (
            <div className="auth-form-view auth-login">
              <div className="mb-6">
                <h1 className="text-xl font-semibold text-foreground" tabIndex={-1}>
                  {t('login.title')}
                </h1>
                <p className="sr-only">
                  {reason === 'session-expired'
                    ? t('dialog.expiredSubtitle')
                    : t('dialog.gatedSubtitle')}
                </p>
              </div>

              {providerButtons}

              {!options ? (
                <div className="flex items-center justify-between gap-3">
                  <p
                    role={loadFailed ? 'alert' : 'status'}
                    className="text-sm text-muted-foreground"
                  >
                    {t(loadFailed ? 'methods.loadFailed' : 'methods.loading')}
                  </p>
                  {loadFailed ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setLoadAttempt((count) => count + 1)}
                    >
                      <Icon name="refresh" />
                      {t('common:action.retry')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {!passwordEnabled && error ? (
                <p role="alert" className="auth-error">
                  {error}
                </p>
              ) : null}
              {passwordEnabled ? (
                <form
                  className="auth-form"
                  onSubmit={(event) => void submit(event)}
                  aria-label={t('login.formLabel')}
                >
                  <Label className="mt-4 grid gap-2 first:mt-0">
                    <span>{t('login.emailLabel')}</span>
                    <Input
                      name="username"
                      type="text"
                      inputMode="email"
                      value={username}
                      onChange={(event) => {
                        setUsername(event.currentTarget.value)
                        setErrorKey(null)
                      }}
                      autoComplete="username"
                      autoCapitalize="none"
                      spellCheck={false}
                      disabled={pending}
                      placeholder={t('login.emailPlaceholder')}
                    />
                  </Label>

                  <Label className="mt-4 grid gap-2 first:mt-0">
                    <span>{t('login.passwordLabel')}</span>
                    <div className="relative">
                      <Input
                        name="password"
                        type={showPassword ? 'text' : 'password'}
                        className="pr-10"
                        value={password}
                        onChange={(event) => {
                          setPassword(event.currentTarget.value)
                          setErrorKey(null)
                        }}
                        autoComplete="current-password"
                        disabled={pending}
                        placeholder={t('login.passwordPlaceholder')}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="absolute right-0.5 top-0.5 text-muted-foreground"
                        onClick={() => setShowPassword((value) => !value)}
                        disabled={pending}
                        aria-label={showPassword ? t('password.hide') : t('password.show')}
                      >
                        <Icon name={showPassword ? 'hidden' : 'visible'} />
                      </Button>
                    </div>
                  </Label>

                  <div className="auth-message-slot" aria-live="polite">
                    {error ? (
                      <p role="alert" className="auth-error">
                        {error}
                      </p>
                    ) : null}
                  </div>

                  <Button
                    type="submit"
                    className="w-full"
                    disabled={pending || !username.trim() || !password}
                  >
                    {pending ? (
                      <>
                        <Icon name="loading" className="animate-spin" />
                        {t('login.submitting')}
                      </>
                    ) : (
                      t('login.submit')
                    )}
                  </Button>
                  {emailVerificationEnabled ? (
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      disabled={pending}
                      className="self-center"
                      onClick={() => {
                        setView('recovery')
                        setErrorKey(null)
                      }}
                    >
                      {t('login.forgotPassword')}
                    </Button>
                  ) : null}
                </form>
              ) : null}

              {passwordEnabled || registrationEnabled ? (
                <p className="mt-6 flex flex-wrap items-center justify-center gap-1 text-xs text-muted-foreground">
                  {t('login.noAccount')}
                  {registrationEnabled ? (
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      disabled={pending}
                      onClick={() => {
                        setErrorKey(null)
                        setView('registration')
                      }}
                    >
                      {t('login.registerLink')}
                    </Button>
                  ) : (
                    <span>{t('login.registrationClosed')}</span>
                  )}
                </p>
              ) : null}
              <AuthConsent
                plansHref={plansHref}
                kind="login"
                showPlans={passwordEnabled || registrationEnabled}
              />
            </div>
          )}
        </div>
      </section>
    </div>
  )
  return presentation === 'page' ? (
    <main>{content}</main>
  ) : (
    <Overlay onClose={pending ? () => {} : onClose} tier="raised" role="none">
      {content}
    </Overlay>
  )
}

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { resetTestDatabase } from '@image-playground/db/testing'
import { eq } from 'drizzle-orm'

const TEST_DB = await resetTestDatabase('bff_password_reset_rate_limit')

process.env.PORT = '0'
process.env.UPSTREAM_BASE_URL = 'http://localhost:9999'
process.env.UPSTREAM_API_KEY = 'test'
process.env.DATABASE_URL = TEST_DB
process.env.CORS_ALLOWED_ORIGINS = 'https://app.example.com'
process.env.INTERNAL_API_TOKEN = 'fixture-service-credential-alpha'
process.env.OPERATOR_CONFIG_FILE = resolve(
  import.meta.dir,
  '../authenticated-email-verification-operator-config.json',
)
process.env.RESEND_API_KEY = 're_test'
process.env.EMAIL_FROM = 'Muvloom <login@auth.example.com>'
process.env.EMAIL_CODE_SECRET = 'fixture-email-code-secret-at-least-32-characters'
process.env.CLIENT_IP_SOURCE = 'cf-connecting-ip'

// The app and DB are module singletons, so test env must be installed before these imports.
const { app } = await import('../../app')
const { close: closeDb, db, schema } = await import('../../db/client')
const { PasswordResetDeliveryError, setPasswordResetEmailSenderForTesting } = await import(
  '../../lib/password-reset'
)
const { setRegistrationEmailSenderForTesting } = await import('../../lib/registration-verification')
const { createUser } = await import('../../lib/user-admin')

beforeAll(async () => {
  await db.delete(schema.user_sessions)
  await db.delete(schema.password_reset_tokens)
  await db.delete(schema.users)
  await db.delete(schema.email_verification_codes)
  setRegistrationEmailSenderForTesting(async () => {})
})

afterAll(async () => {
  setPasswordResetEmailSenderForTesting()
  setRegistrationEmailSenderForTesting()
  await closeDb()
})

process.on('exit', () => {
  void closeDb()
})

function post(path: string, body: Record<string, unknown>, ip: string): Promise<Response> {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify(body),
    }),
  )
}

const reset = (email: string, ip: string) => post('/api/auth/password-reset/request', { email }, ip)

async function verifiedUser(email: string): Promise<void> {
  await createUser(email, 'correct horse battery staple')
  await db
    .update(schema.users)
    .set({ email_verified_at: Date.now() })
    .where(eq(schema.users.username, email))
}

describe('password reset request rate limit', () => {
  it('limits one email to 3 requests per hour and answers 429 with Retry-After', async () => {
    const sent: string[] = []
    setPasswordResetEmailSenderForTesting(async ({ to }) => {
      sent.push(to)
    })
    const email = 'limit-email@example.com'
    await verifiedUser(email)
    for (let i = 0; i < 3; i++) {
      const ok = await reset(email, `10.90.0.${i + 1}`)
      expect(ok.status).toBe(200)
    }
    const blocked = await reset(email, '10.90.0.9')
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('retry-after')).toMatch(/^\d+$/)
    const body = (await blocked.json()) as { error: string; retry_after: number }
    expect(body.error).toBe('rate_limited')
    expect(body.retry_after).toBeGreaterThan(0)
    expect(body.retry_after).toBeLessThanOrEqual(3600)
    expect(Number(blocked.headers.get('retry-after'))).toBe(body.retry_after)
    expect(sent).toEqual([email, email, email])
  })

  it('limits one source to 5 requests per hour across emails', async () => {
    setPasswordResetEmailSenderForTesting(async () => {})
    const ip = '10.91.0.1'
    for (let i = 0; i < 5; i++) {
      expect((await reset(`source-${i}@example.com`, ip)).status).toBe(200)
    }
    const blocked = await reset('source-5@example.com', ip)
    expect(blocked.status).toBe(429)
    expect((await blocked.json()) as unknown).toMatchObject({ error: 'rate_limited' })
  })

  it('does not share quota with registration verification', async () => {
    setPasswordResetEmailSenderForTesting(async () => {})
    const email = 'shared-quota@example.com'
    const ip = '10.92.0.1'
    for (let i = 0; i < 3; i++) {
      // 注册验证码同一邮箱有 60 秒冷却，这里只验证计数器是否独立；被冷却拒绝也无所谓。
      await post('/api/auth/register/verification', { email }, ip)
      await db.delete(schema.email_verification_codes)
    }
    expect((await reset(email, ip)).status).toBe(200)
  })

  it('does not spend the source quota on requests rejected by the email quota', async () => {
    setPasswordResetEmailSenderForTesting(async () => {})
    const ip = '10.93.0.1'
    const hot = 'hot-email@example.com'
    for (let i = 0; i < 3; i++) expect((await reset(hot, ip)).status).toBe(200)
    // 邮箱额度已满：这些请求被拒，但不应消耗该来源剩下的 2 次。
    for (let i = 0; i < 4; i++) expect((await reset(hot, ip)).status).toBe(429)
    expect((await reset('other-a@example.com', ip)).status).toBe(200)
    expect((await reset('other-b@example.com', ip)).status).toBe(200)
    expect((await reset('other-c@example.com', ip)).status).toBe(429)
  })

  it('refunds the count when Resend explicitly rejects the email', async () => {
    const email = 'delivery-rejected@example.com'
    await verifiedUser(email)
    const ip = '10.94.0.1'
    setPasswordResetEmailSenderForTesting(async () => {
      throw new PasswordResetDeliveryError(true)
    })
    for (let i = 0; i < 4; i++) {
      const failed = await reset(email, ip)
      expect(failed.status).toBe(503)
      expect(await failed.json()).toEqual({ error: 'email_delivery_failed' })
    }
    const sent: string[] = []
    setPasswordResetEmailSenderForTesting(async ({ to }) => {
      sent.push(to)
    })
    for (let i = 0; i < 3; i++) expect((await reset(email, ip)).status).toBe(200)
    expect(sent).toHaveLength(3)
    expect((await reset(email, ip)).status).toBe(429)
  })

  it('keeps counting when delivery times out or fails without a response', async () => {
    const email = 'delivery-timeout@example.com'
    await verifiedUser(email)
    const ip = '10.96.0.1'
    setPasswordResetEmailSenderForTesting(async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError')
    })
    for (let i = 0; i < 3; i++) expect((await reset(email, ip)).status).toBe(503)
    // 超时的 3 次照常计数，第 4 次被邮箱额度拦住，不会无限重试。
    const blocked = await reset(email, ip)
    expect(blocked.status).toBe(429)
  })

  it('sends to an active unverified account, and stays silent for missing or disabled ones', async () => {
    const sent: string[] = []
    setPasswordResetEmailSenderForTesting(async ({ to }) => {
      sent.push(to)
    })
    expect((await reset('nobody@example.com', '10.95.0.1')).status).toBe(200)
    await createUser('unverified@example.com', 'correct horse battery staple')
    expect((await reset('unverified@example.com', '10.95.0.2')).status).toBe(200)
    await createUser('disabled-unverified@example.com', 'correct horse battery staple')
    await db
      .update(schema.users)
      .set({ status: 'disabled' })
      .where(eq(schema.users.username, 'disabled-unverified@example.com'))
    expect((await reset('disabled-unverified@example.com', '10.95.0.3')).status).toBe(200)
    expect(sent).toEqual(['unverified@example.com'])
  })
})

async function requestToken(email: string, ip: string): Promise<string> {
  let url = ''
  setPasswordResetEmailSenderForTesting(async (input) => {
    url = input.url
  })
  expect((await reset(email, ip)).status).toBe(200)
  const token = new URL(url).searchParams.get('reset_token')
  if (!token) throw new Error('reset email was not sent')
  return token
}

async function userRow(email: string) {
  const [row] = await db
    .select({
      password_hash: schema.users.password_hash,
      email_verified_at: schema.users.email_verified_at,
    })
    .from(schema.users)
    .where(eq(schema.users.username, email))
  if (!row) throw new Error('user missing')
  return row
}

describe('password reset confirm and email verification', () => {
  it('marks an unverified account as verified after a successful reset', async () => {
    const email = 'confirm-unverified@example.com'
    await createUser(email, 'correct horse battery staple')
    expect((await userRow(email)).email_verified_at).toBeNull()
    const before = (await userRow(email)).password_hash
    const token = await requestToken(email, '10.97.0.1')
    const started = Date.now()
    const confirmed = await post(
      '/api/auth/password-reset/confirm',
      { token, password: 'another correct horse' },
      '10.97.0.1',
    )
    expect(confirmed.status).toBe(200)
    const after = await userRow(email)
    expect(after.password_hash).not.toBe(before)
    expect(after.email_verified_at).not.toBeNull()
    expect(after.email_verified_at ?? 0).toBeGreaterThanOrEqual(started - 1000)
    // 令牌一次性：再用同一个令牌失败，验证时间不变。
    const reuse = await post(
      '/api/auth/password-reset/confirm',
      { token, password: 'yet another horse' },
      '10.97.0.1',
    )
    expect(reuse.status).toBe(400)
  })

  it('keeps the original verification time for an already verified account', async () => {
    const email = 'confirm-verified@example.com'
    await verifiedUser(email)
    const original = (await userRow(email)).email_verified_at
    expect(original).not.toBeNull()
    const token = await requestToken(email, '10.98.0.1')
    const confirmed = await post(
      '/api/auth/password-reset/confirm',
      { token, password: 'another correct horse' },
      '10.98.0.1',
    )
    expect(confirmed.status).toBe(200)
    expect((await userRow(email)).email_verified_at).toBe(original)
  })

  it('does not mark an account verified when the reset token is invalid', async () => {
    const email = 'confirm-invalid@example.com'
    await createUser(email, 'correct horse battery staple')
    const failed = await post(
      '/api/auth/password-reset/confirm',
      { token: 'not-a-real-token', password: 'another correct horse' },
      '10.99.0.1',
    )
    expect(failed.status).toBe(400)
    expect((await userRow(email)).email_verified_at).toBeNull()
  })
})

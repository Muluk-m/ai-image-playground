import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { resetTestDatabase, selectTestTasks } from '@image-playground/db/testing'
import { eq, sql } from 'drizzle-orm'
import type { PrivateTaskHooks } from '../../lib/private-overlay'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'

const TEST_DB = await resetTestDatabase('bff_cli_routes')

process.env.PORT = '0'
process.env.UPSTREAM_BASE_URL = 'http://localhost:9999'
process.env.UPSTREAM_API_KEY = 'test'
process.env.DATABASE_URL = TEST_DB
process.env.CORS_ALLOWED_ORIGINS = 'https://studio.test,https://enterprise.example'
process.env.AUTH_PUBLIC_ORIGINS = 'https://api.enterprise.example'
process.env.OPERATOR_CONFIG_FILE = resolve(import.meta.dir, '../cli-operator-config.json')
process.env.CLIENT_IP_SOURCE = 'cf-connecting-ip'
process.env.GPT_DIRECT_ENABLED = 'true'
process.env.OPENAI_API_KEY = 'fixture-direct-key'
process.env.GPT_IMAGE_26_ENABLED = 'true'

// 计费能力要求 overlay 在场：替身必须在 app 求值之前装好。
const { _setPrivateBffOverlayForTesting, EMPTY_PRIVATE_BFF_OVERLAY } = await import(
  '../../lib/private-overlay'
)

type ReservationLog = { taskId: string; model: string; credits: number; unitMultiplier: number }
const billing = {
  members: new Set<string>(),
  unmetered: new Set<string>(),
  walletless: new Set<string>(),
  quote: 10,
  reservePrice: undefined as number | undefined,
  insufficientAvailable: undefined as number | undefined,
  /** Makes the next reservations answer that the daily quota is used up. */
  quotaResetAt: undefined as string | undefined,
  reservations: [] as ReservationLog[],
  settlements: [] as { taskId: string; outcome: string }[],
}

_setPrivateBffOverlayForTesting(
  Object.freeze({
    ...EMPTY_PRIVATE_BFF_OVERLAY,
    present: true,
    taskHooks: {
      ...EMPTY_PRIVATE_BFF_OVERLAY.taskHooks,
      async canSubmitTask({ userId }: { userId: string }) {
        return billing.members.has(userId)
      },
      async isActiveMember({ userId }: { userId: string }) {
        return billing.members.has(userId)
      },
      async quoteTask({
        quantity,
        unitMultiplier,
      }: Parameters<NonNullable<PrivateTaskHooks['quoteTask']>>[0]) {
        return { estimatedCredits: billing.quote * quantity * unitMultiplier, pricing: {} as never }
      },
      async reserveTask({
        tx,
        taskId,
        model,
        quantity,
        unitMultiplier,
      }: Parameters<PrivateTaskHooks['reserveTask']>[0]) {
        if (billing.quotaResetAt)
          return {
            kind: 'quota_exceeded' as const,
            used: 3,
            quota: 3,
            resetAt: billing.quotaResetAt,
          }
        const credits = (billing.reservePrice ?? billing.quote) * quantity * unitMultiplier
        if (
          billing.insufficientAvailable !== undefined &&
          billing.insufficientAvailable < credits
        ) {
          return {
            kind: 'insufficient_credits' as const,
            required: credits,
            available: billing.insufficientAvailable,
          }
        }
        billing.reservations.push({ taskId, model, credits, unitMultiplier })
        await tx.execute(
          sql`INSERT INTO cli_test_holds (task_id, credits) VALUES (${taskId}, ${credits})`,
        )
        return { kind: 'reserved' as const, credits }
      },
      async finalizeTask({ taskId, outcome }: { taskId: string; outcome: string }) {
        billing.settlements.push({ taskId, outcome })
      },
      async accountSummary({ userId }: { userId: string }) {
        if (billing.unmetered.has(userId)) {
          return { credits: 0, isMember: false, unmetered: true }
        }
        if (billing.walletless.has(userId)) {
          return { credits: 0, isMember: false, unmetered: false }
        }
        return { credits: 500, isMember: billing.members.has(userId) }
      },
      async meteringDecision({ userId }: { userId: string }) {
        if (billing.unmetered.has(userId)) {
          return { kind: 'unmetered' as const, metering: 'none' as const }
        }
        if (billing.walletless.has(userId)) {
          return { kind: 'denied' as const, reason: 'billing_account_unavailable' }
        }
        return { kind: 'metered' as const, metering: 'credits' as const }
      },
      async consumeUnmeteredQuota() {
        return { kind: 'consumed' as const }
      },
    },
  }),
)

const { config } = await import('../../config')
const { app } = await import('../../app')
const { close: closeDb, db, schema } = await import('../../db/client')
const { log } = await import('../../lib/logger')
const { captureLogLines } = await import('../helpers/logCapture')
const { setObjectStoreForTesting } = await import('../../lib/objectStore')
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')
const { _setChannelsForTesting, parseChannelsConfig } = await import('../../lib/channels')
const { _resetInactiveModelsForTesting } = await import('../../lib/model-availability')
const { createUserSession, USER_SESSION_COOKIE } = await import('../../lib/user-session')
const { hashCliSecret } = await import('../../lib/cli/auth')
const analytics = await import('../../lib/analytics')
// These modules must load after the test database, environment and billing overlay are installed.
const { runTask } = await import('../../workers/task-runner')
const { setUpstreamFetchForTesting } = await import('../../lib/upstream')
const { _resetDirectBudgetCacheForTesting } = await import('../../lib/upstream/gpt-budget')

const ANALYTICS_ENV = {
  POSTHOG_API_KEY: 'phc_testProjectKey0123456789abcdefABCDEF',
  POSTHOG_ENVIRONMENT: 'test',
}

function enableCliAnalytics() {
  analytics._resetAnalyticsForTesting({
    env: ANALYTICS_ENV,
    fetch: async () => new Response('{}'),
  })
  Object.assign(config.operator.capabilities, { 'analytics:product': true })
}

function cliConnectedEvents() {
  return analytics
    ._pendingAnalyticsEventsForTesting()
    .filter((event) => event.event === 'cli_device_connected')
}

const CHANNELS = parseChannelsConfig(
  {
    channels: [
      {
        id: 'gemini-direct',
        kind: 'gemini-queue',
        label: 'Gemini',
        baseUrl: 'https://gemini.example.com/v1',
        auth: { type: 'bearer', secretRef: 'GEMINI_TEST_KEY' },
        defaults: { apiMode: 'images', timeout: 600 },
        allowedPaths: ['models/gemini-3-pro-image:generateContent'],
        models: [
          {
            id: 'gemini-3-pro-image',
            label: 'Nano Banana Pro',
            capabilities: ['generate', 'edit', 'size'],
          },
        ],
      },
      {
        id: 'openai-images',
        kind: 'openai-queue',
        label: 'GPT',
        baseUrl: 'https://openai.example.com/v1',
        auth: { type: 'bearer', secretRef: 'GEMINI_TEST_KEY' },
        defaults: { apiMode: 'images', timeout: 600 },
        allowedPaths: ['images/generations', 'images/edits'],
        models: [
          {
            id: 'gpt-image-2.5-flare',
            label: 'GPT Image 2.5 Flare',
            capabilities: ['generate', 'edit', 'size', 'quality'],
          },
          {
            id: 'gpt-image-2.6-flare',
            label: 'GPT Image 2.6 Flare',
            capabilities: ['generate', 'edit', 'size', 'quality'],
          },
        ],
      },
    ],
  },
  (key) => (key === 'GEMINI_TEST_KEY' ? 'fixture-key' : undefined),
).channels

// Test-owned ledger: transaction rollback must undo holds, not merely delete the task row.
await db.execute(
  sql`CREATE TABLE cli_test_holds (task_id text PRIMARY KEY, credits integer NOT NULL)`,
)

beforeEach(async () => {
  setObjectStoreForTesting(new InMemoryObjectStore())
  setDurableMediaStoreForTesting(
    Object.assign(new InMemoryObjectStore(), {
      sign: (key: string) => `https://media.test/${key}`,
    }) as never,
  )
  _setChannelsForTesting(CHANNELS)
  _resetInactiveModelsForTesting()
  billing.members.clear()
  billing.unmetered.clear()
  billing.walletless.clear()
  billing.quote = 10
  billing.reservePrice = undefined
  billing.insufficientAvailable = undefined
  billing.quotaResetAt = undefined
  process.env.GPT_DIRECT_ENABLED = 'true'
  _resetDirectBudgetCacheForTesting()
  billing.reservations.length = 0
  billing.settlements.length = 0
  await db.execute(sql`TRUNCATE cli_test_holds`)
  await db.delete(schema.scheduler_leases)
  await db.delete(schema.scheduler_buckets)
  await db.delete(schema.gpt_direct_usage)
  await db.execute(
    sql`TRUNCATE cli_jobs, cli_reference_media, cli_retired_refresh_tokens, cli_connections, device_authorizations, generation_images, generation_records, generation_commands, tasks, media_objects, user_sessions, operator_audits, users CASCADE`,
  )
})

afterEach(() => {
  setObjectStoreForTesting()
  setDurableMediaStoreForTesting()
  _setChannelsForTesting([])
  setUpstreamFetchForTesting()
})

afterAll(async () => {
  await closeDb()
})

async function call(
  method: string,
  path: string,
  options: { body?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {},
) {
  // 每次换一个来源 IP：令牌端点按 IP 限流，整个文件共用一个进程内限流器。
  const ip = `198.51.100.${Math.floor(Math.random() * 250) + 1}`
  const headers: Record<string, string> = {
    'cf-connecting-ip': ip,
    origin: 'https://studio.test',
    ...options.headers,
  }
  let body: string | undefined
  if (options.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = new URLSearchParams(options.form).toString()
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  const res = await app.handle(new Request(`http://localhost${path}`, { method, headers, body }))
  const text = await res.text()
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null }
}

async function createUser(id: string) {
  const now = Date.now()
  await db.insert(schema.users).values({
    id,
    username: id,
    password_hash: 'x',
    status: 'active',
    created_at: now,
    updated_at: now,
  })
  const session = await db.transaction((tx) => createUserSession(id, tx))
  return { id, cookie: `${USER_SESSION_COOKIE}=${session}` }
}

async function startDevice() {
  const res = await call('POST', '/v1/oauth/device_authorization', {
    form: { client_id: 'muvloom-cli' },
  })
  expect(res.status).toBe(200)
  return res.json as { device_code: string; user_code: string; verification_uri_complete: string }
}

function pollToken(deviceCode: string, requestId?: string) {
  return call('POST', '/v1/oauth/token', {
    form: {
      client_id: 'muvloom-cli',
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
      ...(requestId ? { request_id: requestId } : {}),
    },
  })
}

function refreshToken(value: string, requestId?: string) {
  return call('POST', '/v1/oauth/token', {
    form: {
      client_id: 'muvloom-cli',
      grant_type: 'refresh_token',
      refresh_token: value,
      ...(requestId ? { request_id: requestId } : {}),
    },
  })
}

/** 跑完一遍设备授权，返回这次签发的令牌。 */
async function connect(user: { cookie: string }) {
  const device = await startDevice()
  const decision = await call('POST', '/api/cli/device', {
    body: { user_code: device.user_code.toLowerCase(), decision: 'approve' },
    headers: { cookie: user.cookie },
  })
  expect(decision.status).toBe(200)
  const token = await pollToken(device.device_code)
  expect(token.status).toBe(200)
  return token.json as { access_token: string; refresh_token: string }
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

function imageJob(overrides: Record<string, unknown> = {}) {
  return {
    prompt: 'a red fox in snow',
    idempotency_key: `key-${crypto.randomUUID()}`,
    ...overrides,
  }
}

describe('CLI API capability gate', () => {
  it('keeps every CLI entry closed while the capability is off, without touching other routes', async () => {
    Object.assign(config.operator.capabilities, { 'cli:api': false })
    try {
      const me = await call('GET', '/v1/me', { headers: bearer('anything') })
      expect(me.status).toBe(404)
      expect(me.json).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE' } })
      const device = await call('POST', '/v1/oauth/device_authorization', {
        form: { client_id: 'muvloom-cli' },
      })
      expect(device.status).toBe(404)
      const channels = await call('GET', '/api/channels')
      expect(channels.status).toBe(200)
    } finally {
      Object.assign(config.operator.capabilities, { 'cli:api': true })
    }
  })

  it('leaves website routes untouched while the capability is on', async () => {
    const channels = await call('GET', '/api/channels')
    expect(channels.status).toBe(200)
    const unauthenticated = await call('GET', '/v1/me')
    expect(unauthenticated.status).toBe(401)
    expect(unauthenticated.json).toMatchObject({
      schema_version: 1,
      ok: false,
      error: { code: 'UNAUTHENTICATED' },
    })
  })
})

describe('device authorization', () => {
  // 用户要先去浏览器登录，再在对话里回一句，十分钟不够。
  it('keeps a device code usable for 20 minutes, and says so', async () => {
    const before = Date.now()
    const res = await call('POST', '/v1/oauth/device_authorization', {
      form: { client_id: 'muvloom-cli' },
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ expires_in: 1200 })
    const [row] = await db.select().from(schema.device_authorizations)
    expect(row!.expires_at - before).toBeGreaterThanOrEqual(1200_000)
    expect(row!.expires_at - Date.now()).toBeLessThanOrEqual(1200_000)
  })

  it('walks pending, slow_down, approval and single-use exchange, storing only hashes', async () => {
    const user = await createUser('device-owner')
    const device = await startDevice()
    expect(device.verification_uri_complete).toStartWith('https://studio.test/device?user_code=')

    expect((await pollToken(device.device_code)).json).toEqual({ error: 'authorization_pending' })
    expect((await pollToken(device.device_code)).json).toEqual({ error: 'slow_down' })

    const page = await call(
      'GET',
      `/api/cli/device?user_code=${encodeURIComponent(device.user_code)}`,
      { headers: { cookie: user.cookie } },
    )
    expect(page.json).toMatchObject({ client_name: 'Muvloom CLI' })
    expect(page.json.scopes).toContain('images:write')

    await db.update(schema.device_authorizations).set({ last_polled_at: Date.now() - 60_000 })
    await call('POST', '/api/cli/device', {
      body: { user_code: device.user_code, decision: 'approve' },
      headers: { cookie: user.cookie },
    })
    const issued = await pollToken(device.device_code)
    expect(issued.status).toBe(200)
    expect(issued.json).toMatchObject({ token_type: 'Bearer', expires_in: 7200 })
    expect((await pollToken(device.device_code)).json).toEqual({ error: 'invalid_grant' })

    const stored = JSON.stringify(await db.select().from(schema.cli_connections))
    expect(stored).not.toContain(issued.json.access_token)
    expect(stored).not.toContain(issued.json.refresh_token)
    const audits = await db.select().from(schema.operator_audits)
    expect(JSON.stringify(audits)).not.toContain(issued.json.access_token)
    expect(audits.map((row) => row.action)).toContain('cli.token.issued')
  })

  it('reports a denial and requires a website session to decide', async () => {
    const user = await createUser('device-denier')
    const device = await startDevice()
    const anonymous = await call('POST', '/api/cli/device', {
      body: { user_code: device.user_code, decision: 'approve' },
    })
    expect(anonymous.status).toBe(401)
    const crossSite = await call('POST', '/api/cli/device', {
      body: { user_code: device.user_code, decision: 'approve' },
      headers: { cookie: user.cookie, origin: 'https://evil.example' },
    })
    expect(crossSite.status).toBe(403)
    await call('POST', '/api/cli/device', {
      body: { user_code: device.user_code, decision: 'deny' },
      headers: { cookie: user.cookie },
    })
    expect((await pollToken(device.device_code)).json).toEqual({ error: 'access_denied' })
  })

  it('replays the same tokens for a retried exchange with the same request id', async () => {
    const user = await createUser('device-retry')
    const device = await startDevice()
    await call('POST', '/api/cli/device', {
      body: { user_code: device.user_code, decision: 'approve' },
      headers: { cookie: user.cookie },
    })
    const requestId = crypto.randomUUID()
    const first = await pollToken(device.device_code, requestId)
    expect(first.status).toBe(200)
    // 响应在网络上丢失：CLI 带同一标识重试，拿回同一组令牌，仍然只有一条连接。
    const retried = await pollToken(device.device_code, requestId)
    expect(retried.status).toBe(200)
    expect(retried.json.access_token).toBe(first.json.access_token)
    expect(retried.json.refresh_token).toBe(first.json.refresh_token)
    expect(retried.json.expires_in).toBeLessThanOrEqual(7200)
    expect(await db.select().from(schema.cli_connections)).toHaveLength(1)
    expect((await call('GET', '/v1/me', { headers: bearer(first.json.access_token) })).status).toBe(
      200,
    )

    expect((await pollToken(device.device_code, crypto.randomUUID())).json).toEqual({
      error: 'invalid_grant',
    })
    expect((await pollToken(device.device_code)).json).toEqual({ error: 'invalid_grant' })

    // 设备码到期一小时后不再重发。
    const [deviceRow] = await db.select().from(schema.device_authorizations)
    await db
      .update(schema.device_authorizations)
      .set({ expires_at: Date.now() - 60 * 60 * 1000 - 1 })
    expect((await pollToken(device.device_code, requestId)).json).toEqual({
      error: 'invalid_grant',
    })
    await db.update(schema.device_authorizations).set({ expires_at: deviceRow!.expires_at })

    // 连接已经往前轮换过，就不再重发兑换时的那一组。
    expect((await refreshToken(first.json.refresh_token, crypto.randomUUID())).status).toBe(200)
    expect((await pollToken(device.device_code, requestId)).json).toEqual({
      error: 'invalid_grant',
    })
  })

  it('rejects a malformed request id before touching the device code', async () => {
    const device = await startDevice()
    const res = await pollToken(device.device_code, 'not-a-uuid')
    expect(res.status).toBe(400)
    expect(res.json).toEqual({ error: 'invalid_request' })
    const [row] = await db.select().from(schema.device_authorizations)
    expect(row!.last_polled_at).toBeNull()
  })

  it('expires codes after their lifetime', async () => {
    const device = await startDevice()
    await db.update(schema.device_authorizations).set({ expires_at: Date.now() - 1 })
    expect((await pollToken(device.device_code)).json).toEqual({ error: 'expired_token' })
  })

  it('does not consume a pending, denied, expired or already-used device code', async () => {
    const pending = await startDevice()
    expect((await pollToken(pending.device_code)).json).toEqual({ error: 'authorization_pending' })
    const [pendingRow] = await db
      .select()
      .from(schema.device_authorizations)
      .where(eq(schema.device_authorizations.device_code_hash, hashCliSecret(pending.device_code)))
    expect(pendingRow!.status).toBe('pending')
    expect(await db.select().from(schema.cli_connections)).toHaveLength(0)

    const denier = await createUser('device-consume-denier')
    const denied = await startDevice()
    await call('POST', '/api/cli/device', {
      body: { user_code: denied.user_code, decision: 'deny' },
      headers: { cookie: denier.cookie },
    })
    expect((await pollToken(denied.device_code)).json).toEqual({ error: 'access_denied' })
    const [deniedRow] = await db
      .select()
      .from(schema.device_authorizations)
      .where(eq(schema.device_authorizations.device_code_hash, hashCliSecret(denied.device_code)))
    expect(deniedRow!.status).toBe('denied')
    expect(await db.select().from(schema.cli_connections)).toHaveLength(0)

    const expired = await startDevice()
    await db
      .update(schema.device_authorizations)
      .set({ expires_at: Date.now() - 1 })
      .where(eq(schema.device_authorizations.device_code_hash, hashCliSecret(expired.device_code)))
    expect((await pollToken(expired.device_code)).json).toEqual({ error: 'expired_token' })
    const [expiredRow] = await db
      .select()
      .from(schema.device_authorizations)
      .where(eq(schema.device_authorizations.device_code_hash, hashCliSecret(expired.device_code)))
    expect(expiredRow!.status).toBe('pending')
    expect(await db.select().from(schema.cli_connections)).toHaveLength(0)

    const owner = await createUser('device-consume-owner')
    const used = await startDevice()
    await call('POST', '/api/cli/device', {
      body: { user_code: used.user_code, decision: 'approve' },
      headers: { cookie: owner.cookie },
    })
    const issued = await pollToken(used.device_code)
    expect(issued.status).toBe(200)
    expect((await pollToken(used.device_code)).json).toEqual({ error: 'invalid_grant' })
    const [usedRow] = await db
      .select()
      .from(schema.device_authorizations)
      .where(eq(schema.device_authorizations.device_code_hash, hashCliSecret(used.device_code)))
    expect(usedRow!.status).toBe('consumed')
    expect(await db.select().from(schema.cli_connections)).toHaveLength(1)
  })
})

function pkcePair() {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  const challenge = new Bun.CryptoHasher('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

const LOOPBACK = 'http://127.0.0.1:53682/callback'

async function startLoopback(challenge: string, redirectUri = LOOPBACK) {
  return call('POST', '/v1/oauth/device_authorization', {
    form: {
      client_id: 'muvloom-cli',
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    },
  })
}

function exchangeCode(
  code: string,
  verifier: string,
  options: { redirectUri?: string; requestId?: string } = {},
) {
  return call('POST', '/v1/oauth/token', {
    form: {
      client_id: 'muvloom-cli',
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: options.redirectUri ?? LOOPBACK,
      ...(options.requestId ? { request_id: options.requestId } : {}),
    },
  })
}

async function approveLoopback(user: { cookie: string }, userCode: string) {
  const res = await call('POST', '/api/cli/device', {
    body: { user_code: userCode, decision: 'approve', loopback: true },
    headers: { cookie: user.cookie },
  })
  expect(res.status).toBe(200)
  const target = new URL(res.json.redirect_to)
  expect(`${target.origin}${target.pathname}`).toBe(LOOPBACK)
  return target.searchParams.get('code')!
}

describe('loopback sign-in', () => {
  it('hands the approval page a one-time code that only the PKCE verifier redeems', async () => {
    const user = await createUser('loopback-owner')
    const { verifier, challenge } = pkcePair()
    const device = (await startLoopback(challenge)).json
    const code = await approveLoopback(user, device.user_code)

    expect((await exchangeCode(code, pkcePair().verifier)).json).toEqual({
      error: 'invalid_grant',
    })
    expect(
      (await exchangeCode(code, verifier, { redirectUri: 'http://127.0.0.1:1/callback' })).json,
    ).toEqual({ error: 'invalid_grant' })

    const issued = await exchangeCode(code, verifier)
    expect(issued.status).toBe(200)
    expect(
      (await call('GET', '/v1/me', { headers: bearer(issued.json.access_token) })).status,
    ).toBe(200)
    // 一次性：同一授权码不能再换，设备码那条路也随之用掉。
    expect((await exchangeCode(code, verifier)).json).toEqual({ error: 'invalid_grant' })
    expect((await pollToken(device.device_code)).json).toEqual({ error: 'invalid_grant' })
    expect(JSON.stringify(await db.select().from(schema.device_authorizations))).not.toContain(code)
  })

  it('refuses expired codes and non-loopback redirects', async () => {
    const user = await createUser('loopback-expiry')
    const { verifier, challenge } = pkcePair()
    const device = (await startLoopback(challenge)).json
    const code = await approveLoopback(user, device.user_code)
    await db
      .update(schema.device_authorizations)
      .set({ authorization_code_expires_at: Date.now() - 1 })
    expect((await exchangeCode(code, verifier)).json).toEqual({ error: 'invalid_grant' })

    for (const redirect of [
      'http://localhost:53682/callback',
      'https://127.0.0.1:53682/callback',
      'http://127.0.0.1/callback',
      'http://127.0.0.1:53682/other',
      'http://127.0.0.1:53682/callback?next=x',
      'http://evil.example:53682/callback',
    ]) {
      const res = await startLoopback(challenge, redirect)
      expect(res.status).toBe(400)
      expect(res.json).toEqual({ error: 'invalid_request' })
    }
    expect(
      (
        await call('POST', '/v1/oauth/device_authorization', {
          form: { client_id: 'muvloom-cli', redirect_uri: LOOPBACK, code_challenge: challenge },
        })
      ).json,
    ).toEqual({ error: 'invalid_request' })
  })

  it('replays the same tokens for a retried code exchange with the same request id', async () => {
    const user = await createUser('loopback-retry')
    const { verifier, challenge } = pkcePair()
    const device = (await startLoopback(challenge)).json
    const code = await approveLoopback(user, device.user_code)
    const requestId = crypto.randomUUID()
    const first = await exchangeCode(code, verifier, { requestId })
    const retried = await exchangeCode(code, verifier, { requestId })
    expect(retried.status).toBe(200)
    expect(retried.json.refresh_token).toBe(first.json.refresh_token)
    expect(await db.select().from(schema.cli_connections)).toHaveLength(1)
    expect((await exchangeCode(code, verifier, { requestId: crypto.randomUUID() })).json).toEqual({
      error: 'invalid_grant',
    })
  })

  it('lets the callback finish first, and device polling take over once the code lapses', async () => {
    const user = await createUser('loopback-fallback')
    const { challenge } = pkcePair()
    const device = (await startLoopback(challenge)).json
    await approveLoopback(user, device.user_code)
    // 浏览器正带着授权码回本机：设备码不能抢先完成，否则 CLI 退出、浏览器回到关掉的端口。
    expect((await pollToken(device.device_code)).json).toEqual({ error: 'authorization_pending' })
    // 三十秒内没回来，多半回不到本机：轮询接手，授权码仍在有效期内。
    await db.update(schema.device_authorizations).set({
      authorization_code_expires_at: Date.now() + 2 * 60 * 1000 - 31_000,
      last_polled_at: null,
    })
    const issued = await pollToken(device.device_code)
    expect(issued.status).toBe(200)
  })

  it('still lets polling finish a login approved just before the device code expired', async () => {
    const user = await createUser('loopback-late')
    const { challenge } = pkcePair()
    const device = (await startLoopback(challenge)).json
    await approveLoopback(user, device.user_code)
    await db.update(schema.device_authorizations).set({
      expires_at: Date.now() - 1_000,
      authorization_code_expires_at: Date.now() + 2 * 60 * 1000 - 31_000,
      last_polled_at: null,
    })
    expect((await pollToken(device.device_code)).status).toBe(200)
  })

  it('completes by polling at once when the approval page will not hand back a code', async () => {
    const user = await createUser('loopback-elsewhere')
    const { challenge } = pkcePair()
    const device = (await startLoopback(challenge)).json
    // 在另一台设备上手输授权码：页面不跳回本机，也就不发授权码。
    const res = await call('POST', '/api/cli/device', {
      body: { user_code: device.user_code, decision: 'approve' },
      headers: { cookie: user.cookie },
    })
    expect(res.json).toEqual({ ok: true })
    expect((await pollToken(device.device_code)).status).toBe(200)
  })

  it('sends an enterprise API host to the enterprise approval page', async () => {
    const res = await call('POST', '/v1/oauth/device_authorization', {
      form: { client_id: 'muvloom-cli' },
      headers: { 'x-forwarded-host': 'api.enterprise.example', 'x-forwarded-proto': 'https' },
    })
    expect(res.json.verification_uri).toBe('https://enterprise.example/device')
    expect((await startDevice()).verification_uri_complete).toStartWith(
      'https://studio.test/device?user_code=',
    )
  })

  it('does not hand out a code for a denial or a device-only login', async () => {
    const user = await createUser('loopback-deny')
    const { challenge } = pkcePair()
    const device = (await startLoopback(challenge)).json
    const denied = await call('POST', '/api/cli/device', {
      body: { user_code: device.user_code, decision: 'deny' },
      headers: { cookie: user.cookie },
    })
    expect(denied.json).toEqual({ ok: true })
    const plain = await startDevice()
    const approved = await call('POST', '/api/cli/device', {
      body: { user_code: plain.user_code, decision: 'approve' },
      headers: { cookie: user.cookie },
    })
    expect(approved.json).toEqual({ ok: true })
    const rows = await db.select().from(schema.device_authorizations)
    expect(rows.every((row) => row.authorization_code_hash === null)).toBe(true)
  })
})

describe('cli_device_connected analytics', () => {
  afterEach(() => {
    Object.assign(config.operator.capabilities, { 'analytics:product': false })
    analytics._resetAnalyticsForTesting()
  })

  it('reports device_code once on the first exchange and skips the same-grant replay', async () => {
    enableCliAnalytics()
    const user = await createUser('device-analytics')
    const device = await startDevice()
    await call('POST', '/api/cli/device', {
      body: { user_code: device.user_code, decision: 'approve' },
      headers: { cookie: user.cookie },
    })
    const requestId = crypto.randomUUID()
    const first = await pollToken(device.device_code, requestId)
    expect(first.status).toBe(200)
    const connected = cliConnectedEvents()
    expect(connected).toHaveLength(1)
    expect(connected[0]!.distinct_id).toBe(user.id)
    expect(connected[0]!.properties.grant).toBe('device_code')

    const replayed = await pollToken(device.device_code, requestId)
    expect(replayed.status).toBe(200)
    expect(replayed.json.access_token).toBe(first.json.access_token)
    expect(replayed.json.refresh_token).toBe(first.json.refresh_token)
    expect(cliConnectedEvents()).toHaveLength(1)
  })

  it('reports authorization_code once on the first exchange and skips the same-grant replay', async () => {
    enableCliAnalytics()
    const user = await createUser('loopback-analytics')
    const { verifier, challenge } = pkcePair()
    const device = (await startLoopback(challenge)).json
    const code = await approveLoopback(user, device.user_code)
    const requestId = crypto.randomUUID()
    const first = await exchangeCode(code, verifier, { requestId })
    expect(first.status).toBe(200)
    const connected = cliConnectedEvents()
    expect(connected).toHaveLength(1)
    expect(connected[0]!.distinct_id).toBe(user.id)
    expect(connected[0]!.properties.grant).toBe('authorization_code')

    const replayed = await exchangeCode(code, verifier, { requestId })
    expect(replayed.status).toBe(200)
    expect(replayed.json.access_token).toBe(first.json.access_token)
    expect(replayed.json.refresh_token).toBe(first.json.refresh_token)
    expect(cliConnectedEvents()).toHaveLength(1)
  })
})

describe('CLI tokens', () => {
  it('rotates on refresh and revokes the connection when an old refresh token is replayed', async () => {
    const user = await createUser('token-owner')
    const first = await connect(user)
    expect((await call('GET', '/v1/me', { headers: bearer(first.access_token) })).status).toBe(200)

    const refresh = (value: string) =>
      call('POST', '/v1/oauth/token', {
        form: { client_id: 'muvloom-cli', grant_type: 'refresh_token', refresh_token: value },
      })
    const second = await refresh(first.refresh_token)
    expect(second.status).toBe(200)
    expect((await call('GET', '/v1/me', { headers: bearer(first.access_token) })).status).toBe(401)
    expect(
      (await call('GET', '/v1/me', { headers: bearer(second.json.access_token) })).status,
    ).toBe(200)

    expect((await refresh(first.refresh_token)).json).toEqual({ error: 'invalid_grant' })
    expect(
      (await call('GET', '/v1/me', { headers: bearer(second.json.access_token) })).status,
    ).toBe(401)
    expect((await refresh(second.json.refresh_token)).json).toEqual({ error: 'invalid_grant' })
  })

  it('recovers a refresh whose response was lost, without revoking the connection', async () => {
    const user = await createUser('refresh-retry')
    const first = await connect(user)
    const requestId = crypto.randomUUID()
    const second = await refreshToken(first.refresh_token, requestId)
    expect(second.status).toBe(200)

    const retried = await refreshToken(first.refresh_token, requestId)
    expect(retried.status).toBe(200)
    expect(retried.json.access_token).toBe(second.json.access_token)
    expect(retried.json.refresh_token).toBe(second.json.refresh_token)
    expect(
      (await call('GET', '/v1/me', { headers: bearer(retried.json.access_token) })).status,
    ).toBe(200)

    const stored = JSON.stringify(await db.select().from(schema.cli_retired_refresh_tokens))
    expect(stored).not.toContain(requestId)
    expect(stored).not.toContain(first.refresh_token)

    // 恢复后照常用新标识继续轮换。
    const third = await refreshToken(second.json.refresh_token, crypto.randomUUID())
    expect(third.status).toBe(200)
    expect((await call('GET', '/v1/me', { headers: bearer(third.json.access_token) })).status).toBe(
      200,
    )
    // 已经被更新一代取代：同一标识也不再恢复那一组。
    expect((await refreshToken(first.refresh_token, requestId)).json).toEqual({
      error: 'invalid_grant',
    })
  })

  it('rejects unprovable old tokens without kicking out the healthy connection', async () => {
    const user = await createUser('refresh-stale')
    const first = await connect(user)
    const second = await refreshToken(first.refresh_token, crypto.randomUUID())
    expect(second.status).toBe(200)

    expect((await refreshToken(first.refresh_token, crypto.randomUUID())).json).toEqual({
      error: 'invalid_grant',
    })
    // 去掉标识冒充旧客户端，也不能借重放检测吊销新 CLI 的连接。
    expect((await refreshToken(first.refresh_token)).json).toEqual({ error: 'invalid_grant' })
    expect(
      (await call('GET', '/v1/me', { headers: bearer(second.json.access_token) })).status,
    ).toBe(200)
    expect((await refreshToken(second.json.refresh_token, crypto.randomUUID())).status).toBe(200)
  })

  it('keeps rotating a connection whose old client never sends a request id', async () => {
    const user = await createUser('refresh-keyless')
    let tokens = await connect(user)
    for (let round = 0; round < 3; round++) {
      const next = await refreshToken(tokens.refresh_token)
      expect(next.status).toBe(200)
      tokens = next.json
    }
    expect((await call('GET', '/v1/me', { headers: bearer(tokens.access_token) })).status).toBe(200)
  })

  it('revokes when a request id cannot prove a token another client rotated away', async () => {
    const user = await createUser('refresh-stolen')
    const first = await connect(user)
    // 有人拿走令牌、不带标识先轮换了；合法 CLI 再带自己的标识来时，按重放吊销。
    const thief = await refreshToken(first.refresh_token)
    expect(thief.status).toBe(200)
    expect((await refreshToken(first.refresh_token, crypto.randomUUID())).json).toEqual({
      error: 'invalid_grant',
    })
    expect((await call('GET', '/v1/me', { headers: bearer(thief.json.access_token) })).status).toBe(
      401,
    )
  })

  it('replays an expired access token with zero lifetime so the CLI rotates again', async () => {
    const user = await createUser('refresh-late')
    const first = await connect(user)
    const requestId = crypto.randomUUID()
    const second = await refreshToken(first.refresh_token, requestId)
    await db
      .update(schema.cli_connections)
      .set({ access_expires_at: Date.now() - 1 })
      .where(
        eq(schema.cli_connections.refresh_token_hash, hashCliSecret(second.json.refresh_token)),
      )
    const late = await refreshToken(first.refresh_token, requestId)
    expect(late.status).toBe(200)
    expect(late.json.expires_in).toBe(0)
    expect(late.json.refresh_token).toBe(second.json.refresh_token)
    const rotated = await refreshToken(late.json.refresh_token, crypto.randomUUID())
    expect(rotated.status).toBe(200)
    expect(
      (await call('GET', '/v1/me', { headers: bearer(rotated.json.access_token) })).status,
    ).toBe(200)
  })

  it('records a rejected stale token without revoking the connection', async () => {
    const user = await createUser('refresh-audit')
    const first = await connect(user)
    const second = await refreshToken(first.refresh_token, crypto.randomUUID())
    await refreshToken(first.refresh_token)
    const audits = await db.select().from(schema.operator_audits)
    expect(audits.map((row) => row.action)).toContain('cli.token.retired_rejected')
    expect(audits.map((row) => row.action)).not.toContain('cli.connection.revoked')
    expect(
      (await call('GET', '/v1/me', { headers: bearer(second.json.access_token) })).status,
    ).toBe(200)
  })

  it('refuses to advance a newer token with an already completed request id', async () => {
    const user = await createUser('refresh-completed')
    const first = await connect(user)
    const requestId = crypto.randomUUID()
    const second = await refreshToken(first.refresh_token, requestId)
    const again = await refreshToken(second.json.refresh_token, requestId)
    expect(again.status).toBe(400)
    expect(again.json).toEqual({ error: 'refresh_request_completed' })
    expect(
      (await call('GET', '/v1/me', { headers: bearer(second.json.access_token) })).status,
    ).toBe(200)
    expect((await refreshToken(second.json.refresh_token, crypto.randomUUID())).status).toBe(200)
  })

  it('serializes concurrent refreshes that share a request id', async () => {
    const user = await createUser('refresh-concurrent')
    const first = await connect(user)
    const requestId = crypto.randomUUID()
    const results = await Promise.all([
      refreshToken(first.refresh_token, requestId),
      refreshToken(first.refresh_token, requestId),
      refreshToken(first.refresh_token, requestId),
    ])
    expect(results.map((r) => r.status)).toEqual([200, 200, 200])
    expect(new Set(results.map((r) => r.json.refresh_token)).size).toBe(1)
    expect(
      (await call('GET', '/v1/me', { headers: bearer(results[0]!.json.access_token) })).status,
    ).toBe(200)
  })

  it('does not recover revoked or expired connections', async () => {
    const user = await createUser('refresh-ended')
    const revoked = await connect(user)
    const requestId = crypto.randomUUID()
    const rotated = await refreshToken(revoked.refresh_token, requestId)
    await call('POST', '/v1/oauth/revoke', {
      form: { client_id: 'muvloom-cli', token: rotated.json.refresh_token },
    })
    expect((await refreshToken(revoked.refresh_token, requestId)).json).toEqual({
      error: 'invalid_grant',
    })

    const expired = await connect(user)
    const expiredKey = crypto.randomUUID()
    const next = await refreshToken(expired.refresh_token, expiredKey)
    await db
      .update(schema.cli_connections)
      .set({ refresh_expires_at: Date.now() - 1 })
      .where(eq(schema.cli_connections.refresh_token_hash, hashCliSecret(next.json.refresh_token)))
    expect((await refreshToken(expired.refresh_token, expiredKey)).json).toEqual({
      error: 'invalid_grant',
    })
    expect((await refreshToken(next.json.refresh_token, crypto.randomUUID())).json).toEqual({
      error: 'invalid_grant',
    })
  })

  it('rejects the next request after logout or account-side revocation', async () => {
    const user = await createUser('revoker')
    const viaLogout = await connect(user)
    await call('POST', '/v1/oauth/revoke', {
      form: { client_id: 'muvloom-cli', token: viaLogout.refresh_token },
    })
    expect((await call('GET', '/v1/me', { headers: bearer(viaLogout.access_token) })).status).toBe(
      401,
    )

    const viaSettings = await connect(user)
    const listed = await call('GET', '/api/me/cli-connections', {
      headers: { cookie: user.cookie },
    })
    expect(listed.json.connections).toHaveLength(1)
    const removed = await call(
      'DELETE',
      `/api/me/cli-connections/${listed.json.connections[0].id}`,
      {
        headers: { cookie: user.cookie },
      },
    )
    expect(removed.status).toBe(200)
    expect(
      (await call('GET', '/v1/me', { headers: bearer(viaSettings.access_token) })).status,
    ).toBe(401)
  })

  it('lists connections sorted by recent activity with user_agent, scopes, expiry, and job_count', async () => {
    const user = await createUser('conn-meta')
    const older = await connect(user)
    const newer = await connect(user)
    const olderRows = await db
      .select({ id: schema.cli_connections.id })
      .from(schema.cli_connections)
      .where(eq(schema.cli_connections.access_token_hash, hashCliSecret(older.access_token)))
    const newerRows = await db
      .select({ id: schema.cli_connections.id })
      .from(schema.cli_connections)
      .where(eq(schema.cli_connections.access_token_hash, hashCliSecret(newer.access_token)))
    const olderId = olderRows[0]!.id
    const newerId = newerRows[0]!.id

    // Make `older` appear more recently active and give it a job + user_agent update via Bearer call.
    const now = Date.now()
    await db
      .update(schema.cli_connections)
      .set({ created_at: now - 10_000, last_used_at: now - 10_000 })
      .where(eq(schema.cli_connections.id, newerId))
    await db
      .update(schema.cli_connections)
      .set({ created_at: now - 20_000, last_used_at: now - 120_000, user_agent: null })
      .where(eq(schema.cli_connections.id, olderId))

    const meRes = await call('GET', '/v1/me', {
      headers: { ...bearer(older.access_token), 'user-agent': 'muvloom-cli/0.2.7 (darwin/arm64)' },
    })
    expect(meRes.status).toBe(200)
    // Wait briefly for the non-blocking connection touch update to settle.
    await Bun.sleep(50)

    const jobRes = await call('POST', '/v1/image-jobs', {
      body: imageJob(),
      headers: { ...bearer(older.access_token), 'user-agent': 'muvloom-cli/0.2.7 (darwin/arm64)' },
    })
    expect(jobRes.status).toBe(200)

    const listed = await call('GET', '/api/me/cli-connections', {
      headers: { cookie: user.cookie },
    })
    expect(listed.status).toBe(200)
    expect(listed.json.connections).toHaveLength(2)
    expect(listed.json.connections[0]).toMatchObject({
      id: olderId,
      client_name: 'Muvloom CLI',
      user_agent: 'muvloom-cli/0.2.7 (darwin/arm64)',
      job_count: 1,
      scopes: ['images:read', 'images:write', 'media:read', 'media:write'],
    })
    expect(typeof listed.json.connections[0].expires_at).toBe('number')
    expect(listed.json.connections[0].expires_at).toBeGreaterThan(now)
    expect(listed.json.connections[1]).toMatchObject({
      id: newerId,
      job_count: 0,
    })
  })

  it('enforces the scopes stored on the connection', async () => {
    const user = await createUser('read-only')
    const tokens = await connect(user)
    await db
      .update(schema.cli_connections)
      .set({ scopes: 'images:read' })
      .where(eq(schema.cli_connections.access_token_hash, hashCliSecret(tokens.access_token)))
    const create = await call('POST', '/v1/image-jobs', {
      body: imageJob(),
      headers: bearer(tokens.access_token),
    })
    expect(create.status).toBe(403)
    expect(create.json.error.code).toBe('FORBIDDEN')
    expect(await selectTestTasks(db)).toHaveLength(0)
  })
})

describe('native GIF and SVG', () => {
  const IMAGE_26 = 'gpt-image-2.6-flare'

  it('omits gif, svg, 2K and high quality when Image 2.6 direct cannot take an order', async () => {
    const saved = process.env.GPT_DIRECT_ENABLED
    process.env.GPT_DIRECT_ENABLED = 'false'
    try {
      const user = await createUser('formats-no-direct')
      const { access_token } = await connect(user)
      const caps = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
      const model = caps.json.data.models.find((item: { id: string }) => item.id === IMAGE_26)
      expect(model).toMatchObject({
        degraded: true,
        output_formats: ['image', 'gif', 'svg'],
        image_sizes: ['1K', '2K'],
        qualities: ['auto', 'low', 'medium', 'high'],
      })
      expect(model.image_sizes).not.toContain('4K')
    } finally {
      if (saved === undefined) delete process.env.GPT_DIRECT_ENABLED
      else process.env.GPT_DIRECT_ENABLED = saved
    }
  })

  it('lists the formats each model can output, with the GIF limits', async () => {
    const user = await createUser('formats')
    const { access_token } = await connect(user)
    const caps = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    const byId = Object.fromEntries(
      caps.json.data.models.map((model: { id: string }) => [model.id, model]),
    )
    expect(byId['gemini-3-pro-image'].output_formats).toEqual(['image'])
    expect(byId['gemini-3-pro-image'].gif).toBeUndefined()
    expect(byId[IMAGE_26]).toMatchObject({
      // 非会员与网站一致：直连可用时给到 2K 和高画质，4K 不列出。
      image_sizes: ['1K', '2K'],
      qualities: ['auto', 'low', 'medium', 'high'],
      output_formats: ['image', 'gif', 'svg'],
      gif: {
        frame_count: { min: 2, max: 16, default: 6 },
        frame_duration_ms: { min: 20, max: 2000, step: 10, default: 200 },
        suggested_frame_durations_ms: [300, 200, 100],
        frame_sizes: ['512x512', '768x768'],
        default_frame_size: '768x768',
        max_frames_by_size: { '512x512': 16, '768x768': 12 },
        reference_images: false,
        images_per_request: 1,
        price: { estimated_credits: 37 },
      },
      svg: { reference_images: false, images_per_request: 1, price: { estimated_credits: 61 } },
    })
  })

  it('submits a GIF with the website defaults, quoting it as a GIF', async () => {
    const user = await createUser('gif-maker')
    const { access_token } = await connect(user)
    const body = imageJob({ model: IMAGE_26, output_format: 'gif' })
    const preview = await call('POST', '/v1/image-jobs/validate', {
      body,
      headers: bearer(access_token),
    })
    expect(preview.status).toBe(200)
    expect(preview.json.data.normalized).toMatchObject({
      model: IMAGE_26,
      output_format: 'gif',
      frame_count: 6,
      frame_duration_ms: 200,
      frame_size: '768x768',
      quality: 'medium',
    })
    expect(preview.json.data.quote).toEqual({ estimated_credits: 37 })

    expect(preview.json.data.normalized.image_size).toBeUndefined()
    expect(preview.json.data.normalized.aspect_ratio).toBeUndefined()

    const created = await call('POST', '/v1/image-jobs', { body, headers: bearer(access_token) })
    expect(created.status).toBe(200)
    expect(billing.reservations).toEqual([
      expect.objectContaining({ model: IMAGE_26, credits: 37, unitMultiplier: 3.7 }),
    ])
    const [task] = await selectTestTasks(db)
    expect(JSON.stringify(task)).toContain('"output_format":"gif"')
    expect(JSON.stringify(task)).toContain('"frame_count":6')
    expect(JSON.stringify(task)).toContain('"size":"768x768"')
  })

  it('picks a model that can make the requested GIF or SVG when none is named', async () => {
    const user = await createUser('format-default')
    const { access_token } = await connect(user)
    for (const format of ['gif', 'svg']) {
      const preview = await call('POST', '/v1/image-jobs/validate', {
        body: imageJob({ output_format: format }),
        headers: bearer(access_token),
      })
      expect(preview.status).toBe(200)
      expect(preview.json.data.normalized).toMatchObject({ model: IMAGE_26, output_format: format })
    }
    // A plain image, png included, keeps the listed default and the same hash.
    const plain = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob({ prompt: 'same' }),
      headers: bearer(access_token),
    })
    expect(plain.json.data.normalized.model).toBe('gemini-3-pro-image')
    const png = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob({ prompt: 'same', output_format: 'png' }),
      headers: bearer(access_token),
    })
    expect(png.json.data.normalized.model).toBe('gemini-3-pro-image')
    expect(png.json.data.request_hash).toBe(plain.json.data.request_hash)

    // With the direct route off, the GIF model is still the one picked, and it says why it
    // cannot take the order instead of claiming the default model lacks GIF.
    process.env.GPT_DIRECT_ENABLED = 'false'
    const offline = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob({ output_format: 'gif' }),
      headers: bearer(access_token),
    })
    expect(offline.json.error.code).toBe('MODEL_UNAVAILABLE')
  })

  it('treats png as a regular image, keeping the request hash', async () => {
    const user = await createUser('png-alias')
    const { access_token } = await connect(user)
    const plain = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob({ model: IMAGE_26, prompt: 'same' }),
      headers: bearer(access_token),
    })
    const png = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob({ model: IMAGE_26, prompt: 'same', output_format: 'png' }),
      headers: bearer(access_token),
    })
    expect(png.status).toBe(200)
    expect(png.json.data.request_hash).toBe(plain.json.data.request_hash)
    expect(png.json.data.normalized.output_format).toBeUndefined()
  })

  it('gives a 2.6 still at 2K concrete pixels instead of quietly sending 1K', async () => {
    const user = await createUser('image26-2k')
    billing.members.add(user.id)
    const { access_token } = await connect(user)
    const preview = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob({ model: IMAGE_26, image_size: '2K' }),
      headers: bearer(access_token),
    })
    expect(preview.status).toBe(200)
    expect(preview.json.data.normalized).toMatchObject({ image_size: '2K', aspect_ratio: '1:1' })
    expect(preview.json.data.adjustments).toContainEqual({
      field: 'ratio',
      from: 'auto',
      to: '1:1',
    })
  })

  it('submits an SVG', async () => {
    const user = await createUser('svg-maker')
    const { access_token } = await connect(user)
    const created = await call('POST', '/v1/image-jobs', {
      body: imageJob({ model: IMAGE_26, output_format: 'svg' }),
      headers: bearer(access_token),
    })
    expect(created.status).toBe(200)
    const [task] = await selectTestTasks(db)
    expect(JSON.stringify(task)).toContain('"output_format":"svg"')
  })

  it('rejects what the website rejects, before any task or hold', async () => {
    const user = await createUser('gif-rules')
    const { access_token } = await connect(user)
    const cases: [Record<string, unknown>, string][] = [
      [{ model: 'gemini-3-pro-image', output_format: 'gif' }, 'does not support output_format gif'],
      [{ model: IMAGE_26, output_format: 'gif', frame_count: 20 }, 'frame_count'],
      [{ model: IMAGE_26, output_format: 'gif', frame_count: 16 }, 'too many frames'],
      [{ model: IMAGE_26, output_format: 'gif', frame_size: '1024x1024' }, 'frame_size'],
      [{ model: IMAGE_26, output_format: 'gif', frame_duration_ms: 15 }, 'frame_duration_ms'],
      [{ model: IMAGE_26, output_format: 'gif', image_size: '2K' }, 'frame_size instead'],
      [{ model: IMAGE_26, output_format: 'svg', quality: 'high' }, 'does not take quality'],
      [{ model: IMAGE_26, frame_count: 6 }, 'apply to output_format gif only'],
      [{ model: IMAGE_26, output_format: 'webm' }, 'output_format must be one of image, gif, svg'],
      [
        { model: IMAGE_26, output_format: 'gif', reference_media_ids: [crypto.randomUUID()] },
        'gif output does not accept reference images',
      ],
      [
        { model: IMAGE_26, output_format: 'svg', reference_media_ids: [crypto.randomUUID()] },
        'svg output does not accept reference images',
      ],
    ]
    for (const [overrides, message] of cases) {
      for (const path of ['/v1/image-jobs/validate', '/v1/image-jobs']) {
        const res = await call('POST', path, {
          body: imageJob(overrides),
          headers: bearer(access_token),
        })
        expect(res.status, JSON.stringify(overrides)).toBe(400)
        expect(res.json.error.code).toBe('INVALID_REQUEST')
        expect(res.json.error.message).toContain(message)
      }
    }
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(billing.reservations).toHaveLength(0)
  })
})

describe('capabilities and dry-run', () => {
  it('lists account-specific models and hides 4K from non-members', async () => {
    const user = await createUser('caps-user')
    const { access_token } = await connect(user)
    const caps = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    expect(caps.json.data.default_model).toBe('gemini-3-pro-image')
    expect(caps.json.data.models[0].image_sizes).toEqual(['1K', '2K'])
    expect(caps.json.data.models[0].price).toEqual({ estimated_credits: 10 })

    billing.members.add(user.id)
    const member = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    expect(member.json.data.models[0].image_sizes).toEqual(['1K', '2K', '4K'])
  })

  it('submits the default model the capabilities list when the first model is out of reach', async () => {
    // GPT Image 2.5 goes first and only offers 2K, which needs the direct route; with that route
    // off the account cannot submit any of its tiers, so the list skips it. (2.6 routes on its own.)
    const gptOnly2K = CHANNELS.filter((channel) => channel.id === 'openai-images').map(
      (channel): (typeof CHANNELS)[number] => ({
        ...channel,
        models: channel.models
          .filter((model) => model.id === 'gpt-image-2.5-flare')
          .map((model) => ({ ...model, imageSizes: ['2K' as const] })),
      }),
    )
    _setChannelsForTesting([
      ...gptOnly2K,
      ...CHANNELS.filter((channel) => channel.id !== 'openai-images'),
    ])
    process.env.GPT_DIRECT_ENABLED = 'false'
    const user = await createUser('default-model')
    const { access_token } = await connect(user)
    const caps = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    expect(caps.json.data.default_model).toBe('gemini-3-pro-image')
    expect(caps.json.data.models.map((model: { id: string }) => model.id)).toEqual([
      'gemini-3-pro-image',
    ])

    const preview = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob(),
      headers: bearer(access_token),
    })
    expect(preview.status).toBe(200)
    expect(preview.json.data.normalized.model).toBe(caps.json.data.default_model)
    const created = await call('POST', '/v1/image-jobs', {
      body: imageJob(),
      headers: bearer(access_token),
    })
    expect(created.status).toBe(200)
    const [task] = await selectTestTasks(db)
    expect(task?.model).toBe(caps.json.data.default_model)

    // With the direct route back, GPT 2K is submittable and the first model is the default again.
    process.env.GPT_DIRECT_ENABLED = 'true'
    const direct = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    expect(direct.json.data.default_model).toBe('gpt-image-2.5-flare')
    const again = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob(),
      headers: bearer(access_token),
    })
    expect(again.json.data.normalized.model).toBe('gpt-image-2.5-flare')
  })

  it('quotes without creating a task or holding credits, and agrees with submit on the hash', async () => {
    const user = await createUser('dry-run')
    const { access_token } = await connect(user)
    const body = imageJob({ aspect_ratio: '16:9' })
    const preview = await call('POST', '/v1/image-jobs/validate', {
      body,
      headers: bearer(access_token),
    })
    expect(preview.status).toBe(200)
    expect(preview.json.data).toMatchObject({
      normalized: { model: 'gemini-3-pro-image', aspect_ratio: '16:9', image_size: '1K', count: 1 },
      quote: { estimated_credits: 10 },
      creates_job: false,
    })
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(billing.reservations).toHaveLength(0)

    const created = await call('POST', '/v1/image-jobs', { body, headers: bearer(access_token) })
    expect(created.json.data.request_hash).toBe(preview.json.data.request_hash)
  })

  it('answers a used-up daily quota with QUOTA_EXCEEDED and its reset time, leaving no task', async () => {
    const user = await createUser('quota')
    const { access_token } = await connect(user)
    billing.quotaResetAt = '2099-01-01T00:00:00.000Z'
    const refused = await call('POST', '/v1/image-jobs', {
      body: imageJob(),
      headers: bearer(access_token),
    })
    expect(refused.status).toBe(429)
    expect(refused.json.error).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      details: { reset_at: '2099-01-01T00:00:00.000Z' },
    })
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(billing.reservations).toHaveLength(0)
  })

  it('rejects 4K for non-members and an exceeded max_credits before any task or hold', async () => {
    const user = await createUser('gated')
    const { access_token } = await connect(user)
    for (const path of ['/v1/image-jobs/validate', '/v1/image-jobs']) {
      const premium = await call('POST', path, {
        body: imageJob({ image_size: '4K' }),
        headers: bearer(access_token),
      })
      expect(premium.status).toBe(403)
      expect(premium.json.error).toMatchObject({
        code: 'PLAN_REQUIRED',
        details: {
          upgrade_url: 'https://studio.test/pricing',
          account: 'gated',
        },
      })
      const capped = await call('POST', path, {
        body: imageJob({ max_credits: 5 }),
        headers: bearer(access_token),
      })
      expect(capped.status).toBe(402)
      expect(capped.json.error).toMatchObject({
        code: 'MAX_CREDITS_EXCEEDED',
        details: { required: 10, max_credits: 5 },
      })
    }
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(billing.reservations).toHaveLength(0)

    // INSUFFICIENT_CREDITS includes origin-aware top_up_url and connected account username.
    billing.insufficientAvailable = 3
    const lowBalance = await call('POST', '/v1/image-jobs', {
      body: imageJob(),
      headers: bearer(access_token),
    })
    expect(lowBalance.status).toBe(402)
    expect(lowBalance.json.error).toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
      details: {
        required: 10,
        available: 3,
        top_up_url: 'https://studio.test/pricing',
        account: 'gated',
      },
    })

    const enterpriseLowBalance = await call('POST', '/v1/image-jobs', {
      body: imageJob(),
      headers: {
        ...bearer(access_token),
        host: 'api.enterprise.example',
        'x-forwarded-proto': 'https',
      },
    })
    expect(enterpriseLowBalance.status).toBe(402)
    expect(enterpriseLowBalance.json.error).toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
      details: {
        required: 10,
        available: 3,
        top_up_url: 'https://enterprise.example/pricing',
        account: 'gated',
      },
    })
  })

  it('suppresses credit balances, quotes and upgrade links for unmetered enterprise accounts', async () => {
    const user = await createUser('feishu-corp')
    billing.unmetered.add(user.id)
    const { access_token } = await connect(user)

    const me = await call('GET', '/v1/me', { headers: bearer(access_token) })
    expect(me.status).toBe(200)
    expect(me.json.data).toMatchObject({
      credits: null,
      member: false,
      unmetered: true,
    })

    const caps = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    expect(caps.status).toBe(200)
    expect(caps.json.data.models[0].price).toBeNull()

    const preview = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob(),
      headers: bearer(access_token),
    })
    expect(preview.status).toBe(200)
    expect(preview.json.data.quote).toBeNull()

    for (const path of ['/v1/image-jobs/validate', '/v1/image-jobs']) {
      const denied4k = await call('POST', path, {
        body: imageJob({ image_size: '4K' }),
        headers: bearer(access_token),
      })
      expect(denied4k.status).toBe(403)
      expect(denied4k.json.error.code).toBe('PLAN_REQUIRED')
      expect(denied4k.json.error.details).toBeUndefined()
    }

    const created = await call('POST', '/v1/image-jobs', {
      body: imageJob(),
      headers: bearer(access_token),
    })
    expect(created.status).toBe(200)
    expect(billing.reservations).toHaveLength(0)

    // Disabled enterprise account without a credit wallet: validate and submit agree on FORBIDDEN/PLAN_REQUIRED,
    // /v1/me reports null credits rather than 0, and 4K does not emit an unusable upgrade_url.
    billing.unmetered.delete(user.id)
    billing.walletless.add(user.id)

    const disabledMe = await call('GET', '/v1/me', { headers: bearer(access_token) })
    expect(disabledMe.status).toBe(200)
    expect(disabledMe.json.data).toMatchObject({ credits: null, member: false })
    expect(disabledMe.json.data.unmetered).toBeUndefined()

    const disabledCaps = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    expect(disabledCaps.json.data.models[0].price).toBeNull()

    for (const path of ['/v1/image-jobs/validate', '/v1/image-jobs']) {
      const denied1k = await call('POST', path, {
        body: imageJob(),
        headers: bearer(access_token),
      })
      expect(denied1k.status).toBe(403)
      expect(denied1k.json.error.code).toBe('FORBIDDEN')

      const deniedDisabled4k = await call('POST', path, {
        body: imageJob({ image_size: '4K' }),
        headers: bearer(access_token),
      })
      expect(deniedDisabled4k.status).toBe(403)
      expect(deniedDisabled4k.json.error.code).toBe('PLAN_REQUIRED')
      expect(deniedDisabled4k.json.error.details).toBeUndefined()
    }
  })

  it('quotes Gemini Pro by the requested tier, including 4K before the site offers it', async () => {
    const user = await createUser('gemini-tier')
    billing.members.add(user.id)
    const { access_token } = await connect(user)
    // 测试替身单价是 10。真实价目 Nano 100/150/340、Pro 150/150/270，倍率相同。
    for (const [image_size, credits, multiplier] of [
      ['1K', 10, 1],
      ['2K', 10, 1],
      ['4K', 18, 1.8],
    ] as const) {
      billing.reservations.length = 0
      const preview = await call('POST', '/v1/image-jobs/validate', {
        body: imageJob({ image_size }),
        headers: bearer(access_token),
      })
      expect(preview.status).toBe(200)
      expect(preview.json.data.normalized.image_size).toBe(image_size)
      expect(preview.json.data.quote).toEqual({ estimated_credits: credits })
      const created = await call('POST', '/v1/image-jobs', {
        body: imageJob({ image_size }),
        headers: bearer(access_token),
      })
      expect(created.status).toBe(200)
      expect(billing.reservations).toEqual([
        {
          taskId: created.json.data.job.job_id,
          model: 'gemini-3-pro-image',
          credits,
          unitMultiplier: multiplier,
        },
      ])
      const [task] = await selectTestTasks(db).where(
        eq(schema.tasks.id, created.json.data.job.job_id as string),
      )
      expect(task?.request_payload.image_size).toBe(image_size)
    }
  })

  it('accepts 4K for an active member', async () => {
    const user = await createUser('member')
    billing.members.add(user.id)
    const { access_token } = await connect(user)
    const created = await call('POST', '/v1/image-jobs', {
      body: imageJob({ image_size: '4K' }),
      headers: bearer(access_token),
    })
    expect(created.status).toBe(200)
    const [task] = await selectTestTasks(db)
    expect(task?.request_payload.image_size).toBe('4K')
  })

  it('rejects more than one image and requires an idempotency key on submit', async () => {
    const user = await createUser('strict')
    const { access_token } = await connect(user)
    const many = await call('POST', '/v1/image-jobs', {
      body: imageJob({ count: 2 }),
      headers: bearer(access_token),
    })
    expect(many.status).toBe(400)
    const { idempotency_key: _drop, ...keyless } = imageJob()
    const unkeyed = await call('POST', '/v1/image-jobs', {
      body: keyless,
      headers: bearer(access_token),
    })
    expect(unkeyed.status).toBe(400)
    expect(unkeyed.json.error.code).toBe('INVALID_REQUEST')
  })
})

describe('CLI GPT image pricing', () => {
  it.each([
    { image_size: '4K' },
    { quality: 'high' },
    { image_size: '2K', quality: 'high' },
  ])('rejects non-member premium parameters %j without a task or hold', async (parameters) => {
    const user = await createUser('gpt-nonmember')
    const { access_token } = await connect(user)
    for (const path of ['/v1/image-jobs/validate', '/v1/image-jobs']) {
      const denied = await call('POST', path, {
        body: imageJob({ model: 'gpt-image-2.5-flare', ...parameters }),
        headers: bearer(access_token),
      })
      expect(denied.status).toBe(403)
      expect(denied.json.error.code).toBe('PLAN_REQUIRED')
    }
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(await db.select().from(schema.generation_commands)).toHaveLength(0)
    expect(billing.reservations).toHaveLength(0)
    expect(await db.execute(sql`SELECT * FROM cli_test_holds`)).toHaveLength(0)
  })

  it('accepts 2K for a non-member and prices it at the 2K medium rate', async () => {
    const user = await createUser('gpt-nonmember-2k')
    const { access_token } = await connect(user)
    const body = imageJob({
      model: 'gpt-image-2.5-flare',
      image_size: '2K',
      aspect_ratio: '16:9',
      quality: 'medium',
    })
    const preview = await call('POST', '/v1/image-jobs/validate', {
      body,
      headers: bearer(access_token),
    })
    expect(preview.status).toBe(200)
    expect(preview.json.data.quote).toEqual({ estimated_credits: 12 })
    const created = await call('POST', '/v1/image-jobs', { body, headers: bearer(access_token) })
    expect(created.status).toBe(200)
    const [task] = await selectTestTasks(db)
    expect(task?.request_payload).toMatchObject({
      size: '2560x1440',
      quality: 'medium',
      strict_image_request: true,
    })
    expect(billing.reservations).toEqual([
      { taskId: task!.id, model: 'gpt-image-2.5-flare', credits: 12, unitMultiplier: 1.2 },
    ])
  })

  it.each([
    {
      image_size: '2K',
      aspect_ratio: 'auto',
      quality: 'medium',
      size: '2048x2048',
      ratio: '1:1',
      credits: 12,
      multiplier: 1.2,
    },
    {
      image_size: '4K',
      aspect_ratio: 'auto',
      quality: 'medium',
      size: '2880x2880',
      ratio: '1:1',
      credits: 15,
      multiplier: 1.5,
    },
    {
      image_size: '4K',
      aspect_ratio: '16:9',
      quality: 'high',
      size: '3840x2160',
      ratio: '16:9',
      credits: 15,
      multiplier: 1.5,
    },
    {
      image_size: '1K',
      aspect_ratio: '1:1',
      quality: 'high',
      size: '1024x1024',
      ratio: '1:1',
      credits: 10,
      multiplier: 1,
    },
    {
      image_size: '2K',
      aspect_ratio: '1:1',
      quality: 'low',
      size: '2048x2048',
      ratio: '1:1',
      credits: 12,
      multiplier: 1.2,
    },
  ])('quotes and holds the canonical member parameters %j', async ({
    image_size,
    aspect_ratio,
    quality,
    size,
    ratio,
    credits,
    multiplier,
  }) => {
    const user = await createUser('gpt-member')
    billing.members.add(user.id)
    const { access_token } = await connect(user)
    const body = imageJob({
      model: 'gpt-image-2.5-flare',
      image_size,
      aspect_ratio,
      quality,
      max_credits: credits,
    })
    const preview = await call('POST', '/v1/image-jobs/validate', {
      body,
      headers: bearer(access_token),
    })
    expect(preview.status).toBe(200)
    expect(preview.json.data).toMatchObject({
      normalized: { image_size, aspect_ratio: ratio, quality },
      quote: { estimated_credits: credits },
      creates_job: false,
    })
    expect(preview.json.data.adjustments).toEqual(
      aspect_ratio === 'auto' ? [{ field: 'ratio', from: 'auto', to: '1:1' }] : [],
    )
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(await db.execute(sql`SELECT * FROM cli_test_holds`)).toHaveLength(0)
    const created = await call('POST', '/v1/image-jobs', { body, headers: bearer(access_token) })
    expect(created.status).toBe(200)
    expect(created.json.data.request_hash).toBe(preview.json.data.request_hash)
    expect(created.json.data.adjustments).toEqual(preview.json.data.adjustments)
    const [task] = await selectTestTasks(db)
    expect(task?.request_payload).toMatchObject({ size, quality, strict_image_request: true })
    expect(task?.request_payload.n).toBe(1)
    expect(task?.request_payload.image_size).toBeUndefined()
    expect(billing.reservations).toEqual([
      { taskId: task!.id, model: 'gpt-image-2.5-flare', credits, unitMultiplier: multiplier },
    ])
    expect(await db.execute(sql`SELECT credits FROM cli_test_holds`)).toEqual([{ credits }])
  })

  it.each([
    'disabled',
    '503',
  ] as const)('keeps premium CLI intent through worker execution when direct is %s', async (failure) => {
    const user = await createUser(`gpt-executor-${failure}`)
    billing.members.add(user.id)
    const { access_token } = await connect(user)
    const created = await call('POST', '/v1/image-jobs', {
      body: imageJob({ model: 'gpt-image-2.5-flare', image_size: '2K' }),
      headers: bearer(access_token),
    })
    expect(created.status).toBe(200)
    const jobId = created.json.data.job.job_id as string
    const requests: string[] = []
    setUpstreamFetchForTesting(async (url) => {
      requests.push(String(url))
      return new Response(JSON.stringify({ error: { message: 'unavailable' } }), { status: 503 })
    })
    if (failure === 'disabled') process.env.GPT_DIRECT_ENABLED = 'false'

    await runTask(jobId)

    const job = await call('GET', `/v1/jobs/${jobId}`, { headers: bearer(access_token) })
    expect(job.json.data).toMatchObject({
      status: 'failed',
      terminal: true,
      error: { code: 'PLAN_REQUIRED' },
    })
    expect(billing.settlements).toEqual([{ taskId: jobId, outcome: 'failed' }])
    expect(requests).toHaveLength(failure === 'disabled' ? 0 : 1)
    expect(requests.every((url) => new URL(url).hostname === 'api.openai.com')).toBe(true)
    const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, jobId))
    expect(task).toMatchObject({ error_type: 'plan_required', next_retry_at: null })
  })

  it('rejects a zero budget and leaves the denied idempotency key reusable', async () => {
    const user = await createUser('gpt-zero-budget')
    billing.members.add(user.id)
    const { access_token } = await connect(user)
    const body = imageJob({ model: 'gpt-image-2.5-flare', image_size: '2K', max_credits: 0 })
    for (const path of ['/v1/image-jobs/validate', '/v1/image-jobs']) {
      const denied = await call('POST', path, { body, headers: bearer(access_token) })
      expect(denied.status).toBe(402)
      expect(denied.json.error).toMatchObject({
        code: 'MAX_CREDITS_EXCEEDED',
        details: { required: 12, max_credits: 0 },
      })
    }
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(await db.select().from(schema.generation_commands)).toHaveLength(0)
    expect(billing.reservations).toHaveLength(0)
    expect(await db.execute(sql`SELECT * FROM cli_test_holds`)).toHaveLength(0)
    const allowed = await call('POST', '/v1/image-jobs', {
      body: { ...body, max_credits: 12 },
      headers: bearer(access_token),
    })
    expect(allowed.status).toBe(200)
    expect(await selectTestTasks(db)).toHaveLength(1)
  })

  it.each([
    'membership',
    'direct route',
  ] as const)('rechecks %s between quote and submit without downgrading', async (changed) => {
    const user = await createUser('gpt-entitlement-change')
    billing.members.add(user.id)
    const { access_token } = await connect(user)
    const body = imageJob({
      model: 'gpt-image-2.5-flare',
      image_size: changed === 'membership' ? '4K' : '2K',
    })
    const preview = await call('POST', '/v1/image-jobs/validate', {
      body,
      headers: bearer(access_token),
    })
    expect(preview.status).toBe(200)
    if (changed === 'membership') billing.members.delete(user.id)
    else process.env.GPT_DIRECT_ENABLED = 'false'
    for (const path of ['/v1/image-jobs/validate', '/v1/image-jobs']) {
      const denied = await call('POST', path, { body, headers: bearer(access_token) })
      expect(denied.status).toBe(403)
      expect(denied.json.error.code).toBe('PLAN_REQUIRED')
      if (changed === 'membership') {
        expect(denied.json.error.details).toEqual({
          upgrade_url: 'https://studio.test/pricing',
          account: 'gpt-entitlement-change',
        })
      } else {
        expect(denied.json.error.details).toBeUndefined()
      }
    }
    if (changed === 'direct route') {
      billing.members.delete(user.id)
      const nonMemberDirectOff = await call('POST', '/v1/image-jobs/validate', {
        body: imageJob({ model: 'gpt-image-2.5-flare', image_size: '4K' }),
        headers: bearer(access_token),
      })
      expect(nonMemberDirectOff.status).toBe(403)
      expect(nonMemberDirectOff.json.error.code).toBe('PLAN_REQUIRED')
      expect(nonMemberDirectOff.json.error.details).toBeUndefined()
    }
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(await db.select().from(schema.generation_commands)).toHaveLength(0)
    expect(billing.reservations).toHaveLength(0)
    expect(await db.execute(sql`SELECT * FROM cli_test_holds`)).toHaveLength(0)
  })

  it('rechecks the price after a quote and rolls back an actual hold above max_credits', async () => {
    const user = await createUser('gpt-price-change')
    billing.members.add(user.id)
    const { access_token } = await connect(user)
    const body = imageJob({ model: 'gpt-image-2.5-flare', image_size: '2K', max_credits: 12 })
    const preview = await call('POST', '/v1/image-jobs/validate', {
      body,
      headers: bearer(access_token),
    })
    expect(preview.json.data.quote.estimated_credits).toBe(12)
    billing.quote = 15
    const repriced = await call('POST', '/v1/image-jobs', { body, headers: bearer(access_token) })
    expect(repriced.status).toBe(402)
    expect(repriced.json.error).toMatchObject({
      code: 'MAX_CREDITS_EXCEEDED',
      details: { required: 18, max_credits: 12 },
    })
    expect(billing.reservations).toHaveLength(0)
    billing.quote = 10
    billing.reservePrice = 15
    const reserveChanged = await call('POST', '/v1/image-jobs', {
      body,
      headers: bearer(access_token),
    })
    expect(reserveChanged.status).toBe(402)
    expect(reserveChanged.json.error).toMatchObject({
      code: 'MAX_CREDITS_EXCEEDED',
      details: { required: 18, max_credits: 12 },
    })
    expect(billing.reservations).toHaveLength(1)
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(await db.select().from(schema.generation_commands)).toHaveLength(0)
    expect(await db.execute(sql`SELECT * FROM cli_test_holds`)).toHaveLength(0)
    billing.reservePrice = 10
    const created = await call('POST', '/v1/image-jobs', { body, headers: bearer(access_token) })
    expect(created.status).toBe(200)
    expect(await db.execute(sql`SELECT credits FROM cli_test_holds`)).toEqual([{ credits: 12 }])
  })

  it('checks actual reserved credits even when both the quote and budget are zero', async () => {
    const user = await createUser('gpt-zero-quote')
    const { access_token } = await connect(user)
    billing.quote = 0
    billing.reservePrice = 10
    const denied = await call('POST', '/v1/image-jobs', {
      body: imageJob({ model: 'gpt-image-2.5-flare', max_credits: 0 }),
      headers: bearer(access_token),
    })
    expect(denied.status).toBe(402)
    expect(denied.json.error).toMatchObject({
      code: 'MAX_CREDITS_EXCEEDED',
      details: { required: 10, max_credits: 0 },
    })
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(await db.select().from(schema.generation_commands)).toHaveLength(0)
    expect(await db.execute(sql`SELECT * FROM cli_test_holds`)).toHaveLength(0)
  })

  it('replays a premium command unchanged after membership and price change', async () => {
    const user = await createUser('gpt-replay')
    billing.members.add(user.id)
    const { access_token } = await connect(user)
    const body = imageJob({ model: 'gpt-image-2.5-flare', image_size: '2K', quality: 'high' })
    const created = await call('POST', '/v1/image-jobs', { body, headers: bearer(access_token) })
    expect(created.status).toBe(200)
    billing.members.delete(user.id)
    billing.quote = 50
    process.env.GPT_DIRECT_ENABLED = 'false'
    const replay = await call('POST', '/v1/image-jobs', {
      body: { ...body, max_credits: 0 },
      headers: bearer(access_token),
    })
    expect(replay.status).toBe(200)
    expect(replay.json.data.job.id).toBe(created.json.data.job.id)
    expect(replay.json.data.request_hash).toBe(created.json.data.request_hash)
    expect(await selectTestTasks(db)).toHaveLength(1)
    expect(billing.reservations).toHaveLength(1)
    expect(await db.execute(sql`SELECT credits FROM cli_test_holds`)).toEqual([{ credits: 12 }])
    const mismatch = await call('POST', '/v1/image-jobs', {
      body: { ...body, quality: 'low' },
      headers: bearer(access_token),
    })
    expect(mismatch.status).toBe(409)
    expect(mismatch.json.error.code).toBe('IDEMPOTENCY_CONFLICT')
  })

  it('keeps website non-member downgrade behavior', async () => {
    const user = await createUser('gpt-website')
    const created = await call('POST', '/v1/queue/openai-compat/gpt-image-2.5-flare/submit', {
      body: {
        prompt: 'a fox',
        size: '3840x2160',
        quality: 'high',
        device_id: 'website-device',
        client_request_id: 'website-gpt-command',
      },
      headers: { cookie: user.cookie },
    })
    expect(created.status).toBe(200)
    const [task] = await selectTestTasks(db)
    expect(task?.request_payload).toMatchObject({ size: '2720x1536', quality: 'medium' })
    expect(await db.execute(sql`SELECT credits FROM cli_test_holds`)).toEqual([{ credits: 12 }])
  })

  it('lists only the GPT tiers and qualities the account may submit', async () => {
    const user = await createUser('gpt-capabilities')
    const { access_token } = await connect(user)
    const caps = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    expect(caps.json.data.models[1]).toMatchObject({
      id: 'gpt-image-2.5-flare',
      image_sizes: ['1K', '2K'],
      qualities: ['auto', 'low', 'medium'],
    })
    billing.members.add(user.id)
    const member = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    expect(member.json.data.models[1]).toMatchObject({
      image_sizes: ['1K', '2K', '4K'],
      qualities: ['auto', 'low', 'medium', 'high'],
    })
    process.env.GPT_DIRECT_ENABLED = 'false'
    const disabled = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    expect(disabled.json.data.models[1]).toMatchObject({
      image_sizes: ['1K'],
      qualities: ['auto', 'low', 'medium'],
    })
  })
})

describe('jobs', () => {
  it('replays the same key to the same job and rejects the key with different parameters', async () => {
    const user = await createUser('replayer')
    const { access_token } = await connect(user)
    const body = imageJob()
    const first = await call('POST', '/v1/image-jobs', { body, headers: bearer(access_token) })
    const again = await call('POST', '/v1/image-jobs', { body, headers: bearer(access_token) })
    expect(again.json.data.job.job_id).toBe(first.json.data.job.job_id)
    expect(await selectTestTasks(db)).toHaveLength(1)
    expect(billing.reservations).toHaveLength(1)
    expect(await db.select().from(schema.cli_jobs)).toHaveLength(1)

    const conflict = await call('POST', '/v1/image-jobs', {
      body: { ...body, prompt: 'something else' },
      headers: bearer(access_token),
    })
    expect(conflict.status).toBe(409)
    expect(conflict.json.error.code).toBe('IDEMPOTENCY_CONFLICT')

    const recovered = await call(
      'GET',
      `/v1/jobs?idempotency_key=${encodeURIComponent(body.idempotency_key)}`,
      { headers: bearer(access_token) },
    )
    expect(recovered.json.data.jobs.map((job: { job_id: string }) => job.job_id)).toEqual([
      first.json.data.job.job_id,
    ])
  })

  it('cancels a queued job once, refuses persisting jobs, and hides other accounts', async () => {
    const owner = await createUser('job-owner')
    const stranger = await createUser('job-stranger')
    const ownerTokens = await connect(owner)
    const strangerTokens = await connect(stranger)
    const created = await call('POST', '/v1/image-jobs', {
      body: imageJob(),
      headers: bearer(ownerTokens.access_token),
    })
    const jobId = created.json.data.job.job_id as string
    expect(created.json.data.job).toMatchObject({ status: 'queued', terminal: false })

    const foreign = await call('GET', `/v1/jobs/${jobId}`, {
      headers: bearer(strangerTokens.access_token),
    })
    expect(foreign.status).toBe(404)
    const foreignCancel = await call('POST', `/v1/jobs/${jobId}/cancel`, {
      headers: bearer(strangerTokens.access_token),
    })
    expect(foreignCancel.status).toBe(404)

    const cancelled = await call('POST', `/v1/jobs/${jobId}/cancel`, {
      headers: bearer(ownerTokens.access_token),
    })
    expect(cancelled.json.data).toMatchObject({ status: 'canceled', terminal: true })
    const repeat = await call('POST', `/v1/jobs/${jobId}/cancel`, {
      headers: bearer(ownerTokens.access_token),
    })
    expect(repeat.json.data.status).toBe('canceled')
    expect(billing.settlements).toEqual([{ taskId: jobId, outcome: 'cancelled' }])

    const persisting = await call('POST', '/v1/image-jobs', {
      body: imageJob(),
      headers: bearer(ownerTokens.access_token),
    })
    const persistingId = persisting.json.data.job.job_id as string
    await db
      .update(schema.task_payloads)
      .set({ archive_payload: { images: [] } as never })
      .where(eq(schema.task_payloads.task_id, persistingId))
    const status = await call('GET', `/v1/jobs/${persistingId}`, {
      headers: bearer(ownerTokens.access_token),
    })
    expect(status.json.data.status).toBe('persisting')
    const refused = await call('POST', `/v1/jobs/${persistingId}/cancel`, {
      headers: bearer(ownerTokens.access_token),
    })
    expect(refused.status).toBe(409)
    expect(refused.json.error.code).toBe('JOB_NOT_CANCELLABLE')
  })

  it('returns artifact identities for a succeeded job and signs downloads per request', async () => {
    const owner = await createUser('artifact-owner')
    const stranger = await createUser('artifact-stranger')
    const ownerTokens = await connect(owner)
    const strangerTokens = await connect(stranger)
    const created = await call('POST', '/v1/image-jobs', {
      body: imageJob(),
      headers: bearer(ownerTokens.access_token),
    })
    const jobId = created.json.data.job.job_id as string
    const now = Date.now()
    await db
      .update(schema.tasks)
      .set({ status: 'completed', completed_at: now })
      .where(eq(schema.tasks.id, jobId))
    await db
      .insert(schema.generation_records)
      .values({
        id: jobId,
        user_id: owner.id,
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        status: 'completed',
        prompt: 'a red fox in snow',
        created_at: now,
        revision: 1n,
      })
      .onConflictDoUpdate({
        target: schema.generation_records.id,
        set: { status: 'completed' },
      })
    const mediaId = crypto.randomUUID()
    await db.insert(schema.media_objects).values({
      id: mediaId,
      user_id: owner.id,
      sha256: 'a'.repeat(64),
      bytes: 1234,
      content_type: 'image/png',
      status: 'ready',
      reserved_bytes: 1234,
      staging_key: `staging/${mediaId}`,
      object_key: `media/${mediaId}`,
      preview_key: `preview/${mediaId}`,
      expires_at: now,
      created_at: now,
      updated_at: now,
    })
    await db
      .insert(schema.generation_images)
      .values({ generation_id: jobId, role: 'output', position: 0, media_id: mediaId })

    const job = await call('GET', `/v1/jobs/${jobId}`, {
      headers: bearer(ownerTokens.access_token),
    })
    expect(job.json.data).toMatchObject({ status: 'succeeded', terminal: true })
    expect(job.json.data).not.toHaveProperty('actual_model')
    const [artifact] = job.json.data.artifacts
    expect(artifact).toEqual({
      artifact_id: `art_${jobId}_0`,
      media_id: mediaId,
      content_type: 'image/png',
    })

    const detail = await call('GET', `/v1/artifacts/${artifact.artifact_id}`, {
      headers: bearer(ownerTokens.access_token),
    })
    expect(detail.json.data).not.toHaveProperty('download_url')
    const download = await call('GET', `/v1/artifacts/${artifact.artifact_id}/download`, {
      headers: bearer(ownerTokens.access_token),
    })
    expect(download.json.data.download_url).toBe(`https://media.test/media/${mediaId}`)
    expect(download.json.data.expires_at).toBeGreaterThan(Date.now())

    const foreign = await call('GET', `/v1/artifacts/${artifact.artifact_id}/download`, {
      headers: bearer(strangerTokens.access_token),
    })
    expect(foreign.status).toBe(404)
    expect(await db.select().from(schema.cli_reference_media)).toHaveLength(0)
    // 生成原件不是 CLI 参考图：media 接口不发它的下载链接，只能走 artifacts。
    const asMedia = await call('GET', `/v1/media/${mediaId}/download`, {
      headers: bearer(ownerTokens.access_token),
    })
    expect(asMedia.status).toBe(404)
    const asReference = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob({ reference_media_ids: [mediaId] }),
      headers: bearer(ownerTokens.access_token),
    })
    expect(asReference.status).toBe(404)

    await db
      .update(schema.generation_records)
      .set({ deleted_at: Date.now() })
      .where(eq(schema.generation_records.id, jobId))
    const afterDelete = await call('GET', `/v1/jobs/${jobId}`, {
      headers: bearer(ownerTokens.access_token),
    })
    expect(afterDelete.json.data.artifacts).toEqual([])
  })
})

describe('reference media', () => {
  it('reserves an upload and refuses another account’s media as a reference', async () => {
    const owner = await createUser('media-owner')
    const stranger = await createUser('media-stranger')
    const ownerTokens = await connect(owner)
    const strangerTokens = await connect(stranger)
    const reserved = await call('POST', '/v1/media', {
      body: { sha256: 'b'.repeat(64), bytes: 2048, content_type: 'image/png' },
      headers: bearer(ownerTokens.access_token),
    })
    expect(reserved.status).toBe(200)
    expect(reserved.json.data).toMatchObject({ status: 'pending' })
    expect(reserved.json.data.upload_url).toBeString()
    const mediaId = reserved.json.data.media_id as string

    const listed = await call('GET', '/v1/media', { headers: bearer(ownerTokens.access_token) })
    expect(listed.json.data.media).toHaveLength(0)

    const foreign = await call('POST', '/v1/image-jobs/validate', {
      body: imageJob({ reference_media_ids: [mediaId] }),
      headers: bearer(strangerTokens.access_token),
    })
    expect(foreign.status).toBe(404)
    expect(foreign.json.error.details).toEqual({ media_ids: [mediaId] })
    const foreignGet = await call('GET', `/v1/media/${mediaId}`, {
      headers: bearer(strangerTokens.access_token),
    })
    expect(foreignGet.status).toBe(404)
  })
})

describe('OAuth and CLI access logs', () => {
  it('records sanitized OAuth/CLI error codes without leaking secrets, and logs authorization_pending at info', async () => {
    const lines = captureLogLines(log)
    const device = await startDevice()
    const bogusToken = 'secret-invalid-bearer-token-value'
    const bogusDeviceCode = 'secret-bogus-device-code-value'

    // 1. 首次轮询等待批准 → 400 authorization_pending（预期轮询，记 info + error 码）
    expect((await pollToken(device.device_code)).status).toBe(400)
    // 2. 紧接着再次轮询触发 slow_down → 400 slow_down（记 warn + error 码）
    expect((await pollToken(device.device_code)).status).toBe(400)
    // 3. 无效设备码 → 400 invalid_grant（记 warn + error 码）
    expect((await pollToken(bogusDeviceCode)).status).toBe(400)
    // 4. 错误 client_id → 401 invalid_client（记 warn + error 码）
    expect(
      (
        await call('POST', '/v1/oauth/token', {
          form: {
            client_id: 'unknown-client',
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: device.device_code,
          },
        })
      ).status,
    ).toBe(401)
    // 5. 不支持的 grant_type → 400 unsupported_grant_type（记 warn + error 码）
    expect(
      (
        await call('POST', '/v1/oauth/token', {
          form: { client_id: 'muvloom-cli', grant_type: 'client_credentials' },
        })
      ).status,
    ).toBe(400)
    // 6. CLI Bearer 边界直接返回 401（onBeforeHandle）与抛出 CliRequestError（onError）都带 error 码
    expect((await call('GET', '/v1/me')).status).toBe(401)
    expect((await call('GET', '/v1/me', { headers: bearer(bogusToken) })).status).toBe(401)

    await new Promise((resolve) => setTimeout(resolve, 20))
    const logged = lines
      .splice(0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event === 'http.request')
    expect(
      logged.map(({ route, level, status, error }) => ({ route, level, status, error })),
    ).toEqual([
      { route: 'POST /v1/oauth/device_authorization', level: 30, status: 200, error: undefined },
      {
        route: 'POST /v1/oauth/token',
        level: 30,
        status: 400,
        error: 'authorization_pending',
      },
      { route: 'POST /v1/oauth/token', level: 40, status: 400, error: 'slow_down' },
      { route: 'POST /v1/oauth/token', level: 40, status: 400, error: 'invalid_grant' },
      { route: 'POST /v1/oauth/token', level: 40, status: 401, error: 'invalid_client' },
      { route: 'POST /v1/oauth/token', level: 40, status: 400, error: 'unsupported_grant_type' },
      { route: 'GET /v1/me', level: 40, status: 401, error: 'unauthenticated' },
      { route: 'GET /v1/me', level: 40, status: 401, error: 'unauthenticated' },
    ])
    const serialized = JSON.stringify(logged)
    for (const secret of [device.device_code, device.user_code, bogusDeviceCode, bogusToken])
      expect(serialized).not.toContain(secret)
  })

  it('hides video models and rejects video endpoints with CAPABILITY_UNAVAILABLE when generation:video is off', async () => {
    const user = await createUser('no-video-cli-user')
    const { access_token } = await connect(user)

    const caps = await call('GET', '/v1/capabilities', { headers: bearer(access_token) })
    expect(caps.status).toBe(200)
    expect(caps.json.data.default_video_model).toBeNull()
    expect(caps.json.data.video_models).toEqual([])

    const validate = await call('POST', '/v1/video-jobs/validate', {
      headers: bearer(access_token),
      body: { prompt: 'a cat walking' },
    })
    expect(validate.status).toBe(404)
    expect(validate.json.error.code).toBe('CAPABILITY_UNAVAILABLE')

    const submit = await call('POST', '/v1/video-jobs', {
      headers: bearer(access_token),
      body: { prompt: 'a cat walking', idempotency_key: 'novideo-key-01' },
    })
    expect(submit.status).toBe(404)
    expect(submit.json.error.code).toBe('CAPABILITY_UNAVAILABLE')
  })
})

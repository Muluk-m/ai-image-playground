import { afterEach, expect, it } from 'bun:test'

process.env.PORT = '0'
process.env.DATABASE_URL = 'postgres://unused/unused'
process.env.UPSTREAM_BASE_URL = 'http://gateway.test'
process.env.UPSTREAM_API_KEY = 'fixture-key'
process.env.OPERATOR_CONFIG_FILE = ''
process.env.LOG_LEVEL = 'silent'
process.env.APP_VERSION = 'test-sha'

const analytics = await import('../../lib/analytics')
const { config } = await import('../../config')
const operator = config.operator

const KEY = 'phc_testProjectKey0123456789abcdefABCDEF'
const ENV = { POSTHOG_API_KEY: KEY, POSTHOG_ENVIRONMENT: 'prod' }

function setCapabilities(values: Partial<Record<'analytics:product', boolean>>) {
  config.operator = { ...operator, capabilities: { ...operator.capabilities, ...values } }
}

function recordingFetch() {
  const calls: Array<{
    url: string
    body: { api_key: string; batch: Array<Record<string, unknown>> }
  }> = []
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) })
    return new Response('{}', { status: 200 })
  }
  return { calls, fetch }
}

afterEach(() => {
  config.operator = operator
  analytics._resetAnalyticsForTesting()
})

it('relays only event bytes without browser credentials or upstream cookies', async () => {
  const { telemetryRoutes } = await import('../../routes/capabilities')
  const original = globalThis.fetch
  const previousOrigins = config.corsOrigins
  const calls: Request[] = []
  const send = (origin = 'https://app.example', body = new Uint8Array([31, 139, 0])) =>
    telemetryRoutes.handle(
      new Request('https://app.example/api/telemetry/i/v0/e/?compression=gzip-js&private=hidden', {
        method: 'POST',
        headers: { origin, cookie: 'private', authorization: 'private' },
        body,
      }),
    )
  try {
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(new Request(input, init))
        return new Response('ok', { headers: { 'set-cookie': 'private' } })
      },
      { preconnect: original.preconnect },
    )
    analytics._resetAnalyticsForTesting({ env: ENV })
    setCapabilities({ 'analytics:product': false })
    expect((await send()).status).toBe(403)
    setCapabilities({ 'analytics:product': true })
    config.corsOrigins = 'https://app.example'
    expect((await send('https://other.example')).status).toBe(403)
    expect((await send(undefined, new Uint8Array(2 * 1024 * 1024 + 1))).status).toBe(413)
    const probe = await telemetryRoutes.handle(
      new Request('https://app.example/api/telemetry/i/v0/e/'),
    )
    expect(probe.status).toBe(204)
    expect(calls).toHaveLength(0)
    const response = await send()
    expect(response.status).toBe(200)
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(calls).toHaveLength(1)
    const forwarded = calls[0]!
    expect(forwarded.url).toBe('https://us.i.posthog.com/i/v0/e/?compression=gzip-js')
    expect(forwarded.headers.has('cookie')).toBe(false)
    expect(forwarded.headers.has('authorization')).toBe(false)
    expect(new Uint8Array(await forwarded.arrayBuffer())).toEqual(new Uint8Array([31, 139, 0]))
    config.corsOrigins = '*'
    expect((await send('https://other.example')).status).toBe(200)
  } finally {
    config.corsOrigins = previousOrigins
    globalThis.fetch = original
  }
})

it('does nothing without a project key, even with the capability on', async () => {
  const { calls, fetch } = recordingFetch()
  analytics._resetAnalyticsForTesting({ env: {}, fetch })
  setCapabilities({ 'analytics:product': true })
  analytics.captureServerEvent({
    event: 'user_logged_in',
    distinctId: 'user-1',
    properties: { method: 'password' },
  })
  await analytics.flushAnalytics()
  expect(analytics.analyticsEnabled()).toBe(false)
  expect(analytics.clientPostHogConfig()).toBeUndefined()
  expect(calls).toHaveLength(0)
})

it('does nothing while the operator switch is off', async () => {
  const { calls, fetch } = recordingFetch()
  analytics._resetAnalyticsForTesting({ env: ENV, fetch })
  setCapabilities({ 'analytics:product': false })
  analytics.captureServerEvent({
    event: 'user_logged_in',
    distinctId: 'user-1',
    properties: { method: 'password' },
  })
  await analytics.flushAnalytics()
  expect(analytics.analyticsEnabled()).toBe(false)
  expect(analytics.clientPostHogConfig()).toBeUndefined()
  expect(calls).toHaveLength(0)
})

it('rejects keys that are not public project keys', () => {
  expect(analytics.readAnalyticsSettings({ POSTHOG_API_KEY: 'phx_personal_secret' })).toBe(null)
  expect(
    analytics.readAnalyticsSettings({
      POSTHOG_API_KEY: KEY,
      POSTHOG_HOST: 'http://x.test',
    }),
  ).toBeNull()
})

it('batches events with common properties and drops non-scalar values', async () => {
  const { calls, fetch } = recordingFetch()
  analytics._resetAnalyticsForTesting({ env: ENV, fetch })
  setCapabilities({ 'analytics:product': true })
  analytics.captureServerEvent({
    event: 'generation_completed',
    distinctId: 'user-1',
    timestamp: Date.UTC(2026, 11, 7),
    dedupeKey: 'task-1',
    properties: {
      model: 'gpt-image-2',
      duration_ms: 1200,
      // @ts-expect-error 不允许对象属性
      request: { prompt: 'secret prompt' },
    },
    setOnce: { signup_method: 'password', signed_up_at: '2026-12-07T00:00:00.000Z' },
  })
  analytics.captureServerEvent({
    event: 'user_logged_in',
    distinctId: null,
    properties: { method: 'password' },
  })
  await analytics.flushAnalytics()

  expect(calls).toHaveLength(1)
  expect(analytics.clientPostHogConfig()).toEqual({
    apiKey: KEY,
    apiHost: 'https://us.i.posthog.com',
    environment: 'prod',
  })
  expect(calls[0]!.url).toBe('https://us.i.posthog.com/batch/')
  expect(calls[0]!.body.api_key).toBe(KEY)
  expect(calls[0]!.body.batch).toHaveLength(1)
  const [event] = calls[0]!.body.batch
  expect(event).toMatchObject({
    event: 'generation_completed',
    distinct_id: 'user-1',
    timestamp: '2026-12-07T00:00:00.000Z',
    uuid: analytics.analyticsEventUuid('generation_completed', 'task-1'),
    properties: {
      model: 'gpt-image-2',
      duration_ms: 1200,
      environment: 'prod',
      app_version: 'test-sha',
      event_source: 'server',
      $set_once: { signup_method: 'password' },
    },
  })
  expect(JSON.stringify(event)).not.toContain('secret prompt')
})

it('derives stable, valid UUIDs per event and business key', () => {
  const first = analytics.analyticsEventUuid('order_paid', 'order-1')
  expect(first).toBe(analytics.analyticsEventUuid('order_paid', 'order-1'))
  expect(first).not.toBe(analytics.analyticsEventUuid('order_created', 'order-1'))
  expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

it('never throws when the collector is unreachable', async () => {
  analytics._resetAnalyticsForTesting({
    env: ENV,
    fetch: async () => {
      throw new Error('network down')
    },
  })
  setCapabilities({ 'analytics:product': true })
  analytics.captureServerEvent({
    event: 'user_logged_in',
    distinctId: 'user-1',
    properties: { method: 'password' },
  })
  await expect(analytics.flushAnalytics()).resolves.toBeUndefined()
  expect(analytics._pendingAnalyticsEventsForTesting()).toHaveLength(0)
})

it('keeps sending after the previous response stream failed during cleanup', async () => {
  let requests = 0
  analytics._resetAnalyticsForTesting({
    env: ENV,
    fetch: async () => {
      requests++
      if (requests === 1)
        return new Response(
          new ReadableStream({
            cancel() {
              throw new Error('interrupted')
            },
          }),
        )
      return new Response(null)
    },
  })
  setCapabilities({ 'analytics:product': true })
  for (const id of ['u1', 'u2']) {
    analytics.captureServerEvent({
      event: 'user_logged_in',
      distinctId: id,
      properties: { method: 'password' },
    })
    await analytics.flushAnalytics()
  }
  expect(requests).toBe(2)
})
it('drops already-queued events once the operator switch is turned off', async () => {
  const { calls, fetch } = recordingFetch()
  analytics._resetAnalyticsForTesting({ env: ENV, fetch })
  setCapabilities({ 'analytics:product': true })
  analytics.captureServerEvent({ event: 'user_logged_in', distinctId: 'u1', properties: {} })
  expect(analytics._pendingAnalyticsEventsForTesting()).toHaveLength(1)

  setCapabilities({ 'analytics:product': false })
  await analytics.flushAnalytics()
  expect(calls).toHaveLength(0)
  expect(analytics._pendingAnalyticsEventsForTesting()).toHaveLength(0)
})

it('waits for in-progress captures before the final flush on shutdown', async () => {
  const { calls, fetch } = recordingFetch()
  analytics._resetAnalyticsForTesting({ env: ENV, fetch })
  setCapabilities({ 'analytics:product': true })
  analytics.trackAnalyticsWork(
    (async () => {
      await Bun.sleep(20)
      analytics.captureServerEvent({
        event: 'generation_completed',
        distinctId: 'u1',
        properties: { task_id: 'task-1' },
      })
    })(),
  )
  await analytics.shutdownAnalytics()
  expect(calls).toHaveLength(1)
  expect(calls[0]?.body.batch[0]?.event).toBe('generation_completed')
})

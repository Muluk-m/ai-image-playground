import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { resolve } from 'node:path'
import { resetTestDatabase } from '@image-playground/db/testing'
import {
  CLIENT_ERROR_LIMITS,
  CLIENT_ERROR_RECOVERY_OPERATIONS,
  CLIENT_ERRORS_PATH,
} from '@image-playground/shared'

const bffRoot = resolve(import.meta.dir, '../../..')
process.env.PORT = '0'
process.env.CORS_ALLOWED_ORIGINS = 'https://app.example.com'
process.env.DATABASE_URL = await resetTestDatabase('bff_client_errors')
process.env.OPERATOR_CONFIG_FILE = resolve(bffRoot, 'operator-config.example.json')
process.env.INTERNAL_API_TOKEN = 'fixture-service-credential-alpha'
process.env.CLIENT_IP_SOURCE = 'x-forwarded-for'

const { app } = await import('../../app')
const { close, db, schema } = await import('../../db/client')
const { purgeOldClientErrors } = await import('../../lib/client-errors')
const { log } = await import('../../lib/logger')

afterAll(async () => {
  await close()
})

beforeEach(async () => {
  await db.delete(schema.client_errors)
  await db.delete(schema.client_error_recoveries)
})

let address = 0
function report(body: unknown, init: { raw?: string; ip?: string } = {}): Promise<Response> {
  address += 1
  return app.handle(
    new Request(`http://localhost${CLIENT_ERRORS_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain;charset=UTF-8',
        'user-agent': 'fixture-agent',
        'x-forwarded-for': init.ip ?? `198.51.100.${address}`,
      },
      body: init.raw ?? JSON.stringify(body),
    }),
  )
}

const stackAt = (asset: string, line: number) =>
  `TypeError: x is undefined\n    at render (https://muvloom.online/assets/${asset}:${line}:17)`

describe('POST /api/client-errors', () => {
  it('stores beacon reports and groups the same bug across builds', async () => {
    const response = await report({
      deviceId: 'device-fixture-01',
      errors: [
        {
          kind: 'error',
          name: 'TypeError',
          message: 'x is undefined at item 3',
          stack: stackAt('index-BxY12z9a.js', 120),
          url: 'https://muvloom.online/#/projects',
          release: 'build-a',
        },
        {
          kind: 'error',
          name: 'TypeError',
          message: 'x is undefined at item 17',
          stack: stackAt('index-Qr0p55Lm.js', 98),
          release: 'build-b',
        },
        { kind: 'boot', message: 'timeout', context: { rendered: false } },
        {
          kind: 'error',
          message: 'nul\u0000 byte',
          context: { 'k\u0000': 'v\u0000', literal: '\\u0000' },
        },
        { kind: 'not-a-kind', message: 'dropped' },
        { kind: 'error' },
      ],
    })
    expect(response.status).toBe(204)

    const rows = await db.select().from(schema.client_errors)
    expect(rows).toHaveLength(4)
    expect(rows.find((row) => row.message === 'nul byte')?.context).toEqual({
      k: 'v',
      literal: '\\u0000',
    })
    const runtime = rows.filter((row) => row.kind === 'error' && row.name === 'TypeError')
    expect(new Set(runtime.map((row) => row.fingerprint)).size).toBe(1)
    expect(runtime[0]).toMatchObject({
      device_id: 'device-fixture-01',
      user_agent: 'fixture-agent',
    })
    expect(rows.find((row) => row.kind === 'boot')?.context).toEqual({ rendered: false })
  })

  it('keeps a well-formed trace id in context for the ops page and drops anything else', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const base = {
      kind: 'error',
      name: 'TypeError',
      message: 'trace probe',
      stack: stackAt('a.js', 1),
    }
    const response = await report({
      errors: [
        { ...base, traceId, context: { operation: 'canvas.scene.save' } },
        { ...base, traceId },
        { ...base, traceId: '0'.repeat(32) },
        { ...base, traceId: traceId.toUpperCase() },
        { ...base, traceId: `${traceId}; DROP` },
      ],
    })
    expect(response.status).toBe(204)
    const rows = await db.select().from(schema.client_errors)
    const contexts = rows.map((row) => row.context)
    expect(contexts).toHaveLength(5)
    expect(contexts).toContainEqual({ operation: 'canvas.scene.save', traceId })
    expect(contexts).toContainEqual({ traceId })
    // 全零、大写、带尾巴的三条都不留链路。
    expect(contexts.filter((context) => context === null)).toHaveLength(3)
    // 链路不进指纹：同一个 bug 不因每次请求的 trace 不同而拆成多组。
    expect(new Set(rows.map((row) => row.fingerprint)).size).toBe(1)

    await db.delete(schema.client_errors)
    // context 合并链路后照样受长度上限约束：超了保留原 context，丢掉链路。
    const nearLimit = { note: 'x'.repeat(CLIENT_ERROR_LIMITS.context - 20) }
    expect((await report({ errors: [{ ...base, traceId, context: nearLimit }] })).status).toBe(204)
    const [bounded] = await db.select().from(schema.client_errors)
    expect(bounded?.context).toEqual(nearLimit)
  })

  it('lets a cross-origin page send traceparent and read the trace id back', async () => {
    const origin = 'https://app.example.com'
    const preflight = await app.handle(
      new Request('http://localhost/api/channels', {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type,traceparent',
        },
      }),
    )
    expect(preflight.headers.get('access-control-allow-headers')?.toLowerCase()).toContain(
      'traceparent',
    )
    const response = await app.handle(
      new Request('http://localhost/api/channels', { headers: { origin } }),
    )
    expect(response.headers.get('access-control-expose-headers')?.toLowerCase()).toContain(
      'x-trace-id',
    )
  })

  it('rejects unreadable bodies and oversize payloads', async () => {
    expect((await report(null, { raw: 'not json' })).status).toBe(400)
    expect((await report({ errors: 'nope' })).status).toBe(400)
    expect((await report(null, { raw: 'x'.repeat(70 * 1024) })).status).toBe(413)
  })

  it('throttles a looping page per device', async () => {
    const body = { deviceId: 'device-fixture-loop', errors: [{ kind: 'error', message: 'loop' }] }
    const statuses: number[] = []
    for (let i = 0; i < 12; i += 1) statuses.push((await report(body)).status)
    expect(statuses.filter((code) => code === 204)).toHaveLength(10)
    expect(statuses.at(-1)).toBe(429)
  })

  it('purges events past the retention window', async () => {
    await report({ errors: [{ kind: 'error', message: 'old' }] })
    expect(await purgeOldClientErrors(30 * 24 * 3600_000, Date.now() + 31 * 24 * 3600_000)).toBe(1)
    expect(await db.select().from(schema.client_errors)).toHaveLength(0)
  })
})

it.each([
  ...CLIENT_ERROR_RECOVERY_OPERATIONS,
])('stores %s recovery separately even when it arrives before the error', async (operation) => {
  const incidentId = crypto.randomUUID()
  expect(
    (
      await report({
        deviceId: 'device-fixture-recovery',
        errors: [],
        recoveries: [
          { incidentId, operation },
          { incidentId: 'invalid', operation },
          { incidentId, operation: 'unrelated' },
        ],
      })
    ).status,
  ).toBe(204)
  expect(await db.select().from(schema.client_errors)).toHaveLength(0)
  const evidence = await db.select().from(schema.client_error_recoveries)
  expect(evidence).toHaveLength(1)
  expect(evidence[0]).toMatchObject({
    incident_id: incidentId,
    device_id: 'device-fixture-recovery',
    user_id: null,
  })
  await report({
    deviceId: 'device-fixture-recovery',
    errors: [{ kind: 'error', message: 'failed', context: { incidentId, operation } }],
  })
  expect(await db.select().from(schema.client_errors)).toHaveLength(1)
  await purgeOldClientErrors(1, Date.now() + 100)
  expect(await db.select().from(schema.client_error_recoveries)).toHaveLength(0)
})

it('does not accept unidentifiable recovery events', async () => {
  await report({
    errors: [],
    recoveries: [{ incidentId: crypto.randomUUID(), operation: 'project.catalog' }],
  })
  expect(await db.select().from(schema.client_error_recoveries)).toHaveLength(0)
})

it('separates catalog failure causes while retaining grouping across builds', async () => {
  await report({
    errors: ['UnknownError', 'QuotaExceededError', 'UnknownError'].map((name, index) => ({
      kind: 'error',
      message: 'Project catalog unavailable',
      stack: stackAt(index === 0 ? 'App-BxY12z9a.js' : 'App-Qr0p55Lm.js', index + 1),
      context: {
        operation: 'project.catalog',
        stage: 'read-local',
        causes: [{ name, message: 'storage failed' }],
      },
    })),
  })
  const rows = await db.select().from(schema.client_errors)
  expect(new Set(rows.map((row) => row.fingerprint)).size).toBe(2)
})

it('does not let malformed diagnostic fields reject an otherwise valid error batch', async () => {
  const response = await report({
    errors: [
      {
        kind: 'error',
        message: 'Project catalog unavailable',
        context: {
          operation: 'project.catalog',
          stage: { toString: null },
          causes: [{ name: { toString: null }, code: { toString: null } }],
        },
      },
    ],
  })
  expect(response.status).toBe(204)
  expect(await db.select().from(schema.client_errors)).toHaveLength(1)
})

it('emits structured warn logs for queue.stall reports with allowlisted fields only', async () => {
  const warn = spyOn(log, 'warn').mockImplementation(() => {})
  try {
    const response = await report({
      deviceId: 'device-fixture-stall',
      errors: [
        {
          kind: 'error',
          message: 'queue poll-failing',
          release: 'build-stall-1',
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
          context: {
            operation: 'queue.stall',
            stage: 'poll-failing',
            taskId: 'task-stall-123',
            phase: 'running',
            errorName: 'TypeError',
            online: true,
            elapsedMs: 185_432.6,
            streak: 3,
            untrustedField: 'must-not-be-logged',
          },
        },
        {
          kind: 'error',
          message: 'queue image-timeout',
          context: {
            operation: 'queue.stall',
            stage: 'image-timeout',
            taskId: 'task-stall-456',
            online: 'yes',
            elapsedMs: -10,
            attempt: 2,
            index: 0,
          },
        },
        {
          kind: 'error',
          message: 'unrelated error',
          context: { operation: 'canvas.scene.save', taskId: 'ignored' },
        },
      ],
    })
    expect(response.status).toBe(204)

    const stallCalls = warn.mock.calls.filter(
      (call) =>
        typeof call[0] === 'object' &&
        call[0] !== null &&
        (call[0] as Record<string, unknown>).event === 'client.queue_stall',
    )
    expect(stallCalls).toHaveLength(2)
    expect(stallCalls[0]?.[0]).toEqual({
      event: 'client.queue_stall',
      stage: 'poll-failing',
      taskId: 'task-stall-123',
      phase: 'running',
      errorName: 'TypeError',
      online: true,
      elapsedMs: 185433,
      streak: 3,
      attempt: undefined,
      index: undefined,
      userId: undefined,
      deviceId: 'device-fixture-stall',
      release: 'build-stall-1',
      clientTraceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    })
    expect(stallCalls[0]?.[0]).not.toHaveProperty('untrustedField')
    expect(stallCalls[1]?.[0]).toMatchObject({
      event: 'client.queue_stall',
      stage: 'image-timeout',
      taskId: 'task-stall-456',
      online: undefined,
      elapsedMs: undefined,
      attempt: 2,
      index: 0,
      deviceId: 'device-fixture-stall',
    })
  } finally {
    warn.mockRestore()
  }
})

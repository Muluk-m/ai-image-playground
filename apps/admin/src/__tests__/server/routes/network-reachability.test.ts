import { afterAll, describe, expect, it } from 'bun:test'
import { createDb } from '@image-playground/db'
import { resetTestDatabase } from '@image-playground/db/testing'
import type { ReachabilityOverview, ReachabilityTargetResult } from '@image-playground/shared'

const databaseUrl = await resetTestDatabase('admin_ops_reachability_route')
process.env.ADMIN_PASSWORD = 'test-pass-1234'
process.env.ADMIN_COOKIE_SECRET = 'test-cookie-secret-32-bytes-min!!'
process.env.DATABASE_URL = databaseUrl
process.env.INTERNAL_API_TOKEN = 'fixture-service-credential-alpha'
process.env.PORT = '0'

const forwarded: Array<{
  method: string
  path: string
  authorization: string | null
  operator: string | null
  body: string
}> = []

const mockBff = Bun.serve({
  port: 0,
  async fetch(request) {
    const body = await request.text()
    forwarded.push({
      method: request.method,
      path: new URL(request.url).pathname,
      authorization: request.headers.get('authorization'),
      operator: request.headers.get('x-admin-operator'),
      body,
    })
    if (request.method === 'POST') return Response.json({ id: 'run-123' }, { status: 202 })
    return Response.json({
      enabled: true,
      ipv6_addresses: ['2606:4700:3030::6815:1001'],
      ipv6_host: 'api.muvloom.online',
      updated_at: Date.now(),
      operator_id: 'admin',
    })
  },
})
process.env.BFF_INTERNAL_URL = `http://127.0.0.1:${mockBff.port}`

const writer = createDb(databaseUrl)
const { app } = await import('../../../../server/app')

afterAll(async () => {
  mockBff.stop(true)
  await writer.close()
})

async function login(): Promise<string> {
  const response = await app.handle(
    new Request('http://localhost/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-pass-1234' }),
    }),
  )
  return response.headers.get('set-cookie')!.split(';')[0]!
}

const sampleResults: ReachabilityTargetResult[] = [
  {
    target: { kind: 'site', id: 'api.muvloom.online', host: 'api.muvloom.online', path: '/health' },
    carriers: [
      {
        carrier: 'mobile',
        reachable: 0,
        total: 2,
        verdict: 'down',
        error: null,
        probes: [
          {
            city: 'Chengdu',
            asn: 9808,
            network: 'China Mobile',
            reachable: false,
            status_code: null,
            address: '2606:4700:3030::6815:1001',
            total_ms: 210,
            error: 'read ECONNRESET',
          },
          {
            city: 'Guangzhou',
            asn: 56040,
            network: 'China Mobile',
            reachable: false,
            status_code: null,
            address: '2606:4700:3030::6815:1001',
            total_ms: 160,
            error: 'read ECONNRESET',
          },
        ],
      },
    ],
  },
]

describe('Admin /api/ops/reachability routes', () => {
  it('requires authentication on all reachability endpoints', async () => {
    expect((await app.handle(new Request('http://localhost/api/ops/reachability'))).status).toBe(
      401,
    )
    expect(
      (
        await app.handle(
          new Request('http://localhost/api/ops/reachability/run', { method: 'POST' }),
        )
      ).status,
    ).toBe(401)
    expect(
      (
        await app.handle(
          new Request('http://localhost/api/ops/reachability/settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: true, ipv6_addresses: [], ipv6_host: null }),
          }),
        )
      ).status,
    ).toBe(401)
  })

  it('reads overview from DB, keeps latest probes, and strips probes from history', async () => {
    const now = Date.now()
    await writer.db.insert(writer.schema.network_reachability_settings).values({
      id: 1,
      enabled: true,
      ipv6_addresses: ['2606:4700:3030::6815:1001'],
      ipv6_host: 'api.muvloom.online',
      operator_id: 'nain',
      updated_at: now - 60_000,
    })
    await writer.db.insert(writer.schema.network_reachability_checks).values([
      {
        id: 'older-done',
        trigger: 'schedule',
        schedule_slot: '2026-12-02',
        status: 'completed',
        started_at: now - 86_400_000,
        finished_at: now - 86_380_000,
        results: sampleResults,
        alerts: [],
        alert_delivery: 'none',
      },
      {
        id: 'latest-done',
        trigger: 'manual',
        schedule_slot: null,
        status: 'completed',
        started_at: now - 120_000,
        finished_at: now - 100_000,
        operator_id: 'nain',
        results: sampleResults,
        alerts: [{ rule: 'reachability', kind: 'firing', text: '国内访问异常' }],
        alert_delivery: 'sent',
      },
      {
        id: 'current-running',
        trigger: 'manual',
        schedule_slot: null,
        status: 'running',
        started_at: now - 5_000,
        operator_id: 'nain',
      },
    ])

    const cookie = await login()
    const response = await app.handle(
      new Request('http://localhost/api/ops/reachability', { headers: { cookie } }),
    )
    expect(response.status).toBe(200)
    const data = (await response.json()) as ReachabilityOverview
    expect(data.running).toBe(true)
    expect(data.settings.enabled).toBe(true)
    expect(data.next_scheduled_at).not.toBeNull()
    expect(data.latest?.id).toBe('latest-done')
    expect(data.latest?.results?.[0]?.carriers[0]?.probes).toHaveLength(2)
    expect(data.history).toHaveLength(3)
    expect(
      data.history.every((check) =>
        (check.results ?? []).every((result) =>
          result.carriers.every((c) => c.probes.length === 0),
        ),
      ),
    ).toBe(true)
  })

  it('normalizes stale running history rows to failed on read', async () => {
    await writer.db.delete(writer.schema.network_reachability_checks)
    const now = Date.now()
    await writer.db.insert(writer.schema.network_reachability_checks).values({
      id: 'zombie-running',
      trigger: 'schedule',
      schedule_slot: '2026-12-01',
      status: 'running',
      started_at: now - 20 * 60_000,
    })
    const cookie = await login()
    const response = await app.handle(
      new Request('http://localhost/api/ops/reachability', { headers: { cookie } }),
    )
    expect(response.status).toBe(200)
    const data = (await response.json()) as ReachabilityOverview
    expect(data.running).toBe(false)
    expect(data.history[0]?.status).toBe('failed')
    expect(data.history[0]?.error).toBe('检查中途中断（进程重启或发布）')
  })

  it('forwards settings update and manual run to BFF with internal token and operator header', async () => {
    const cookie = await login()
    const put = await app.handle(
      new Request('http://localhost/api/ops/reachability/settings', {
        method: 'PUT',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          ipv6_addresses: ['2606:4700:3030::6815:1001'],
          ipv6_host: 'api.muvloom.online',
        }),
      }),
    )
    expect(put.status).toBe(200)

    const post = await app.handle(
      new Request('http://localhost/api/ops/reachability/run', {
        method: 'POST',
        headers: { cookie },
      }),
    )
    expect(post.status).toBe(202)
    expect(await post.json()).toEqual({ id: 'run-123' })

    expect(forwarded).toHaveLength(2)
    expect(forwarded[0]).toMatchObject({
      method: 'PUT',
      path: '/internal/admin/ops/reachability/settings',
      authorization: 'Bearer fixture-service-credential-alpha',
    })
    expect(forwarded[0]?.operator).toBeTruthy()
    expect(forwarded[1]).toMatchObject({
      method: 'POST',
      path: '/internal/admin/ops/reachability/run',
      authorization: 'Bearer fixture-service-credential-alpha',
    })
  })
})

import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { createDb } from '@image-playground/db'
import { resetTestDatabase } from '@image-playground/db/testing'
import {
  type AlertMessage,
  REACHABILITY_CARRIERS,
  REACHABILITY_THRESHOLDS,
  type ReachabilityTarget,
  type ReachabilityTargetResult,
  reachabilityVerdict,
} from '@image-playground/shared'
import { eq } from 'drizzle-orm'

const bffRoot = resolve(import.meta.dir, '../../..')
const databaseUrl = await resetTestDatabase('bff_internal_ops_reachability')
process.env.PORT = '0'
process.env.CORS_ALLOWED_ORIGINS = 'https://muvloom.online,https://image.nainma.online'
process.env.AUTH_PUBLIC_ORIGIN = 'https://api.muvloom.online'
process.env.AUTH_PUBLIC_ORIGINS = 'https://api.muvloom.online,https://api.nainma.online'
process.env.PUBLIC_ASSET_BASE_URL = 'https://assets.muvloom.online'
process.env.DATABASE_URL = databaseUrl
process.env.OPERATOR_CONFIG_FILE = resolve(bffRoot, 'operator-config.example.json')
process.env.INTERNAL_API_TOKEN = 'fixture-service-credential-alpha'

const reader = createDb(databaseUrl)
const { app } = await import('../../app')
const { close, db, schema } = await import('../../db/client')
const {
  isPublicIpv6,
  reachabilitySiteTargets,
  runReachabilityCheck,
  runScheduledReachabilityCheck,
  stopManualReachabilityChecks,
  updateReachabilitySettings,
} = await import('../../lib/network-reachability')
const { setManualReachabilityDepsForTesting } = await import('../../routes/internal-ops')

afterAll(async () => {
  setManualReachabilityDepsForTesting(undefined)
  await Promise.all([reader.close(), close()])
})

beforeEach(async () => {
  setManualReachabilityDepsForTesting(undefined)
  await db.delete(schema.network_reachability_checks)
  await db.delete(schema.network_reachability_settings)
  await db.delete(schema.operator_audits)
})

function buildResults(
  targets: readonly ReachabilityTarget[],
  reachableByCarrier: (target: ReachabilityTarget, carrier: string) => number,
): ReachabilityTargetResult[] {
  return targets.map((target) => ({
    target,
    carriers: REACHABILITY_CARRIERS.map((carrier) => {
      const reachable = reachableByCarrier(target, carrier)
      return {
        carrier,
        reachable,
        total: 4,
        verdict: reachabilityVerdict(reachable, 4),
        error: null,
        probes: [],
      }
    }),
  }))
}

function call(path: string, method: 'PUT' | 'POST', body?: unknown, authorized = true) {
  return app.handle(
    new Request(`http://localhost/internal/admin/ops/reachability${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(authorized ? { authorization: 'Bearer fixture-service-credential-alpha' } : {}),
        'x-admin-operator': 'nain@example.com',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )
}

describe('internal network reachability routes & scheduler', () => {
  it('derives public API, frontend, and public asset site targets from deployment config', () => {
    const sites = reachabilitySiteTargets()
    expect(sites.map((s) => `${s.host}${s.path}`)).toEqual([
      'api.muvloom.online/health',
      'api.nainma.online/health',
      'muvloom.online/',
      'image.nainma.online/',
      'assets.muvloom.online/_health',
    ])
  })

  it('rejects unauthenticated requests and invalid settings, and writes audit on valid update', async () => {
    expect(
      (
        await call(
          '/settings',
          'PUT',
          { enabled: true, ipv6_addresses: [], ipv6_host: null },
          false,
        )
      ).status,
    ).toBe(401)
    expect((await call('/run', 'POST', undefined, false)).status).toBe(401)

    const badIp = await call('/settings', 'PUT', {
      enabled: true,
      ipv6_addresses: ['104.21.16.1'],
      ipv6_host: null,
    })
    expect(badIp.status).toBe(400)
    expect(await badIp.json()).toEqual({ error: 'invalid_ipv6_address' })

    const badHost = await call('/settings', 'PUT', {
      enabled: true,
      ipv6_addresses: ['2606:4700:3030::6815:1001'],
      ipv6_host: 'not a host!',
    })
    expect(badHost.status).toBe(400)
    expect(await badHost.json()).toEqual({ error: 'invalid_host' })

    const ok = await call('/settings', 'PUT', {
      enabled: true,
      ipv6_addresses: ['2606:4700:3030::6815:1001', '2606:4700:3030::6815:1001'],
      ipv6_host: 'api.muvloom.online',
    })
    expect(ok.status).toBe(200)
    const saved = await ok.json()
    expect(saved.enabled).toBe(true)
    expect(saved.ipv6_addresses).toEqual(['2606:4700:3030::6815:1001'])
    expect(saved.ipv6_host).toBe('api.muvloom.online')
    expect(saved.operator_id).toBe('nain@example.com')

    const audits = await reader.db.select().from(reader.schema.operator_audits)
    expect(audits).toHaveLength(1)
    expect(audits[0]?.action).toBe('ops.reachability.settings')
  })

  it('starts a manual check (202), rejects concurrent runs (409), and persists results', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    setManualReachabilityDepsForTesting({
      prober: {
        async probe(targets) {
          await gate
          return buildResults(targets, () => 4)
        },
      },
      send: async () => {},
    })

    const first = await call('/run', 'POST')
    expect(first.status).toBe(202)
    const { id } = (await first.json()) as { id: string }

    const second = await call('/run', 'POST')
    expect(second.status).toBe(409)

    release()
    for (let i = 0; i < 40; i += 1) {
      const [row] = await reader.db
        .select()
        .from(reader.schema.network_reachability_checks)
        .where(eq(reader.schema.network_reachability_checks.id, id))
      if (row?.status !== 'running') {
        expect(row?.status).toBe('completed')
        expect(row?.alert_delivery).toBe('none')
        expect(row?.results?.length).toBe(5)
        return
      }
      await Bun.sleep(25)
    }
    throw new Error('manual reachability check did not complete in time')
  })

  it('runs scheduled check once per CST day after 10:00, retries failed alert delivery, and recovers stale running rows', async () => {
    const before10 = Date.parse('2026-12-03T01:30:00Z')
    const after10 = Date.parse('2026-12-03T02:05:00Z')
    const nextDay = Date.parse('2026-12-04T02:05:00Z')
    const sent: AlertMessage[][] = []
    let failSend = true

    const deps = (nowValue: number) => ({
      now: () => nowValue,
      prober: {
        async probe(targets: readonly ReachabilityTarget[]) {
          return buildResults(targets, (target, carrier) =>
            target.kind === 'site' && target.id === 'api.muvloom.online' && carrier === 'mobile'
              ? 0
              : 4,
          )
        },
      },
      send: async (messages: AlertMessage[]) => {
        if (failSend) throw new Error('webhook down')
        sent.push(messages)
      },
    })

    expect(await runScheduledReachabilityCheck(deps(before10))).toBe('not-due')
    expect(await runScheduledReachabilityCheck(deps(after10))).toBe('disabled')

    await updateReachabilitySettings({
      enabled: true,
      ipv6Addresses: ['2606:4700:3030::6815:1001'],
      ipv6Host: 'api.muvloom.online',
      operatorId: 'nain',
    })

    // First scheduled run: alert send fails -> alert_state is NOT advanced so next run retries.
    expect(await runScheduledReachabilityCheck(deps(after10))).toBe('completed')
    expect(await runScheduledReachabilityCheck(deps(after10 + 60_000))).toBe('not-due')
    const [firstRow] = await reader.db.select().from(reader.schema.network_reachability_checks)
    expect(firstRow?.alert_delivery).toBe('failed')
    expect(firstRow?.alert_state).toEqual({ sites: {}, ipv6: {} })

    // Next day with working webhook: delivers the alert that was deferred.
    failSend = false
    expect(await runScheduledReachabilityCheck(deps(nextDay))).toBe('completed')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.some((m) => m.rule === 'reachability' && m.kind === 'firing')).toBe(true)

    // Stale running scheduled row on day 3 gets cleaned up and replaced.
    const day3 = Date.parse('2026-12-05T02:30:00Z')
    await db.insert(schema.network_reachability_checks).values({
      id: 'stale-run',
      trigger: 'schedule',
      schedule_slot: '2026-12-05',
      status: 'running',
      started_at: day3 - REACHABILITY_THRESHOLDS.RUNNING_STALE_MS - 60_000,
    })
    expect(await runScheduledReachabilityCheck(deps(day3))).toBe('completed')
    const [stale] = await reader.db
      .select()
      .from(reader.schema.network_reachability_checks)
      .where(eq(reader.schema.network_reachability_checks.id, 'stale-run'))
    expect(stale?.status).toBe('failed')
    expect(stale?.schedule_slot).toBeNull()
  })

  it('marks run as failed and alerts when Globalping returns zero probes across all carriers', async () => {
    await updateReachabilitySettings({
      enabled: true,
      ipv6Addresses: [],
      ipv6Host: null,
      operatorId: 'nain',
    })
    const sent: AlertMessage[][] = []
    const outcome = await runScheduledReachabilityCheck({
      now: () => Date.parse('2026-12-06T02:10:00Z'),
      prober: {
        async probe(targets) {
          return targets.map((target) => ({
            target,
            carriers: REACHABILITY_CARRIERS.map((carrier) => ({
              carrier,
              reachable: 0,
              total: 0,
              verdict: 'unknown' as const,
              error: 'globalping answered 503',
              probes: [],
            })),
          }))
        },
      },
      send: async (messages) => {
        sent.push(messages)
      },
    })
    expect(outcome).toBe('failed')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.[0]?.text).toContain('每日网络可达性检查没有完成')
    expect(sent[0]?.[0]?.text).toContain('globalping answered 503')
  })

  it('does not send alerts or overwrite row if a running check was already reaped as failed', async () => {
    const now = Date.parse('2026-12-07T02:10:00Z')
    await db.insert(schema.network_reachability_checks).values({
      id: 'reaped-run',
      trigger: 'manual',
      status: 'running',
      started_at: now - 60_000,
      operator_id: 'nain',
    })
    const sent: AlertMessage[][] = []
    const outcome = await runReachabilityCheck('reaped-run', {
      now: () => now,
      prober: {
        async probe(targets) {
          // Simulate another process reaping this run as stale while probing was in flight.
          await db
            .update(schema.network_reachability_checks)
            .set({ status: 'failed', finished_at: now, error: '检查中途中断（进程重启或发布）' })
            .where(eq(schema.network_reachability_checks.id, 'reaped-run'))
          return buildResults(targets, () => 0)
        },
      },
      send: async (messages) => {
        sent.push(messages)
      },
    })
    expect(outcome).toBe('failed')
    expect(sent).toHaveLength(0)
    const [row] = await reader.db
      .select()
      .from(reader.schema.network_reachability_checks)
      .where(eq(reader.schema.network_reachability_checks.id, 'reaped-run'))
    expect(row?.status).toBe('failed')
    expect(row?.error).toBe('检查中途中断（进程重启或发布）')
  })

  it('rejects non-public IPv6 addresses and aborts in-flight manual checks on shutdown', async () => {
    expect(isPublicIpv6('2606:4700:3030::6815:1001')).toBe(true)
    for (const nonPublic of [
      '::1',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      '2001:db8::1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isPublicIpv6(nonPublic)).toBe(false)
      const res = await call('/settings', 'PUT', {
        enabled: true,
        ipv6_addresses: [nonPublic],
        ipv6_host: null,
      })
      expect(res.status).toBe(400)
    }

    setManualReachabilityDepsForTesting({
      prober: {
        async probe(targets, signal) {
          await new Promise<void>((resolveWait) => {
            if (signal?.aborted) resolveWait()
            else signal?.addEventListener('abort', () => resolveWait(), { once: true })
          })
          return buildResults(targets, () => 0)
        },
      },
      send: async () => {},
    })
    const started = await call('/run', 'POST')
    expect(started.status).toBe(202)
    const { id } = (await started.json()) as { id: string }

    await stopManualReachabilityChecks()
    const [row] = await reader.db
      .select()
      .from(reader.schema.network_reachability_checks)
      .where(eq(reader.schema.network_reachability_checks.id, id))
    expect(row?.status).toBe('failed')
    expect(row?.error).toBe('检查被中止（进程停止）')
  })
})

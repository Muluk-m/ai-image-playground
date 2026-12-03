import { describe, expect, it } from 'bun:test'
import type { ReachabilityTarget } from '@image-playground/shared'
import { createGlobalpingProber } from '../../ops/reachability-probe'

const SITE_A: ReachabilityTarget = {
  kind: 'site',
  id: 'api.muvloom.online',
  host: 'api.muvloom.online',
  path: '/health',
}
const SITE_B: ReachabilityTarget = {
  kind: 'site',
  id: 'muvloom.online',
  host: 'muvloom.online',
  path: '/',
}
const IPV6_A: ReachabilityTarget = {
  kind: 'ipv6',
  id: '2606:4700:3030::6815:1001',
  host: 'api.muvloom.online',
  path: '/health',
}
const IPV6_B: ReachabilityTarget = {
  kind: 'ipv6',
  id: '2606:4700:3030::6815:2001',
  host: 'api.muvloom.online',
  path: '/health',
}

describe('createGlobalpingProber', () => {
  it('reuses probes per target kind (site vs ipv6), polls until finished, and isolates carrier errors', async () => {
    const posts: Array<{ target: string; locations: unknown; host?: string }> = []
    const pollCounts = new Map<string, number>()
    let nextId = 1

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as {
          target: string
          locations: unknown
          measurementOptions: { request: { host?: string } }
        }
        posts.push({
          target: body.target,
          locations: body.locations,
          host: body.measurementOptions.request.host,
        })
        // Simulate unicom failing on SITE_B only
        if (
          body.target === SITE_B.host &&
          typeof body.locations === 'string' &&
          body.locations.startsWith('m_unicom')
        ) {
          return Response.json({ error: { message: 'rate limit' } }, { status: 429 })
        }
        const carrierTag = Array.isArray(body.locations)
          ? (body.locations[0] as { asn: number }).asn === 4134
            ? 'telecom'
            : (body.locations[0] as { asn: number }).asn === 4837
              ? 'unicom'
              : 'mobile'
          : String(body.locations).split('_')[1]
        const id = `m_${carrierTag}_${nextId++}`
        return Response.json({ id, probesCount: 2 })
      }
      const id = url.split('/').pop()!
      const seen = (pollCounts.get(id) ?? 0) + 1
      pollCounts.set(id, seen)
      if (seen === 1) return Response.json({ id, status: 'in-progress', results: [] })
      const isMobile = id.includes('mobile')
      const isIpv6 = Number(id.split('_').pop()) > 6
      return Response.json({
        id,
        status: 'finished',
        results: [
          {
            probe: { city: 'CityA', asn: 9808, network: 'NetA' },
            result:
              isMobile && isIpv6
                ? { status: 'failed', statusCode: null, rawOutput: 'read ECONNRESET\nextra' }
                : {
                    status: 'finished',
                    statusCode: 200,
                    resolvedAddress: '104.21.16.1',
                    timings: { total: 420.6 },
                  },
          },
          {
            probe: { city: 'CityB', asn: 56040, network: 'NetB' },
            result:
              isMobile && isIpv6
                ? { status: 'failed', statusCode: null, rawOutput: 'read ECONNRESET' }
                : {
                    status: 'finished',
                    statusCode: 301,
                    resolvedAddress: '104.21.32.1',
                    timings: { total: 510 },
                  },
          },
        ],
      })
    }) as typeof fetch

    const prober = createGlobalpingProber({ fetchImpl, sleep: async () => {} })
    const results = await prober.probe([SITE_A, SITE_B, IPV6_A, IPV6_B])

    expect(results).toHaveLength(4)
    // SITE_A & IPV6_A initial location filters must include country: 'CN'
    const siteAPosts = posts.filter((post) => post.target === SITE_A.host)
    expect(
      siteAPosts.every(
        (post) =>
          Array.isArray(post.locations) &&
          (post.locations as Array<{ country?: string }>).every((loc) => loc.country === 'CN'),
      ),
    ).toBe(true)
    // SITE_B reused SITE_A's measurement id per carrier
    const siteBPosts = posts.filter((post) => post.target === SITE_B.host)
    expect(siteBPosts.every((post) => typeof post.locations === 'string')).toBe(true)
    // IPV6_A did NOT reuse SITE_A's IPv4 probes — it passed fresh CN location filters and host header
    const ipv6APosts = posts.filter((post) => post.target === IPV6_A.id)
    expect(
      ipv6APosts.every(
        (post) =>
          Array.isArray(post.locations) &&
          (post.locations as Array<{ country?: string }>).every((loc) => loc.country === 'CN'),
      ),
    ).toBe(true)
    expect(ipv6APosts.every((post) => post.host === IPV6_A.host)).toBe(true)
    // IPV6_B reused IPV6_A's measurement id
    const ipv6BPosts = posts.filter((post) => post.target === IPV6_B.id)
    expect(ipv6BPosts.every((post) => typeof post.locations === 'string')).toBe(true)

    // Unicom error on SITE_B is isolated and mapped to a safe standardized label
    const siteBUnicom = results[1]!.carriers.find((c) => c.carrier === 'unicom')!
    expect(siteBUnicom.verdict).toBe('unknown')
    expect(siteBUnicom.error).toBe('探测服务限流 (HTTP 429)')
    expect(results[1]!.carriers.find((c) => c.carrier === 'telecom')?.verdict).toBe('ok')
  })

  it('marks remaining targets as aborted when AbortSignal fires', async () => {
    const controller = new AbortController()
    controller.abort()
    const prober = createGlobalpingProber({
      fetchImpl: (() => {
        throw new Error('should not fetch after abort')
      }) as unknown as typeof fetch,
      sleep: async () => {},
    })
    const results = await prober.probe([SITE_A], controller.signal)
    expect(
      results[0]!.carriers.every((c) => c.verdict === 'unknown' && c.error === '检查已中止'),
    ).toBe(true)
  })

  it('excludes offline probes, sanitizes raw probe errors, and reports unreadable measurement bodies safely', async () => {
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { locations: Array<{ asn: number }> }
        const id = body.locations[0]?.asn === 4134 ? 'm_ok' : 'm_bad_json'
        return Response.json({ id })
      }
      if (String(_input).endsWith('/m_bad_json')) {
        return new Response('not-json', { status: 200 })
      }
      return Response.json({
        id: 'm_ok',
        status: 'finished',
        results: [
          {
            probe: { city: 'OfflineCity', asn: 4134, network: 'CT' },
            result: { status: 'offline', statusCode: null },
          },
          {
            probe: { city: 'Good1', asn: 4134, network: 'CT' },
            result: {
              status: 'finished',
              statusCode: 200,
              resolvedAddress: '104.21.16.1',
              timings: { total: 100 },
            },
          },
          {
            probe: { city: 'Reset1', asn: 4134, network: 'CT' },
            result: {
              status: 'failed',
              statusCode: null,
              rawOutput: 'read ECONNRESET 10.0.0.5:443 internal-detail',
            },
          },
        ],
      })
    }) as typeof fetch

    const prober = createGlobalpingProber({ fetchImpl, sleep: async () => {} })
    const [result] = await prober.probe([SITE_A])
    const telecom = result!.carriers.find((c) => c.carrier === 'telecom')!
    expect(telecom.total).toBe(2)
    expect(telecom.reachable).toBe(1)
    expect(telecom.probes[1]?.error).toBe('连接被重置 (ECONNRESET)')
    expect(telecom.probes[1]?.error).not.toContain('10.0.0.5')
    const unicom = result!.carriers.find((c) => c.carrier === 'unicom')!
    expect(unicom.verdict).toBe('unknown')
    expect(unicom.error).toBe('探测服务返回格式异常')
  })

  it('probes multiple targets per carrier concurrently after probe reuse is established', async () => {
    let activePosts = 0
    let maxConcurrent = 0
    let nextId = 1
    const ipv6Targets: ReachabilityTarget[] = Array.from({ length: 6 }, (_, i) => ({
      kind: 'ipv6',
      id: `2606:4700:3030::6815:${1000 + i}`,
      host: 'api.muvloom.online',
      path: '/health',
    }))
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') {
        activePosts += 1
        maxConcurrent = Math.max(maxConcurrent, activePosts)
        await Bun.sleep(10)
        activePosts -= 1
        return Response.json({ id: `m_${nextId++}` })
      }
      return Response.json({
        id: 'm',
        status: 'finished',
        results: [
          {
            probe: { city: 'A', asn: 4134, network: 'CT' },
            result: {
              status: 'finished',
              statusCode: 200,
              resolvedAddress: '2606:4700::1',
              timings: { total: 50 },
            },
          },
          {
            probe: { city: 'B', asn: 4134, network: 'CT' },
            result: {
              status: 'finished',
              statusCode: 200,
              resolvedAddress: '2606:4700::1',
              timings: { total: 60 },
            },
          },
        ],
      })
    }) as typeof fetch

    const prober = createGlobalpingProber({ fetchImpl, sleep: async () => {} })
    const results = await prober.probe(ipv6Targets)
    expect(results).toHaveLength(6)
    expect(maxConcurrent).toBeGreaterThan(3)
  })
})

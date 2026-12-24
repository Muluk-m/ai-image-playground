import { describe, expect, it } from 'bun:test'
import {
  type CacheLike,
  type Env,
  type ExecutionLike,
  handleRequest,
  normalizeAssetKey,
} from '../../../../deploy/public-assets-worker/src/index'
import { signR2ReadRequest } from '../../../../deploy/public-assets-worker/src/sigv4'

const BASE_ENV: Env = {
  R2_ENDPOINT: 'https://company-account.r2.cloudflarestorage.com',
  R2_BUCKET: 'aip-public-assets',
  R2_REGION: 'auto',
  R2_ACCESS_KEY_ID: 'r2-read-key-id',
  R2_SECRET_ACCESS_KEY: 'r2-read-secret-key',
}

function createMemoryCache(): {
  cache: CacheLike
  puts: Array<{ url: string; status: number }>
} {
  const store = new Map<string, Response>()
  const puts: Array<{ url: string; status: number }> = []
  return {
    puts,
    cache: {
      async match(request: Request) {
        const hit = store.get(request.url)
        return hit ? hit.clone() : undefined
      },
      async put(request: Request, response: Response) {
        store.set(request.url, response.clone())
        puts.push({ url: request.url, status: response.status })
      },
    },
  }
}

function createCtx(): { ctx: ExecutionLike; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = []
  return {
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise)
      },
    },
    async flush() {
      await Promise.all(pending)
    },
  }
}

describe('public-assets-worker', () => {
  it('validates and normalizes image object keys strictly', () => {
    expect(normalizeAssetKey('/inspirations/migrated/cover.jpg')).toBe(
      'inspirations/migrated/cover.jpg',
    )
    expect(normalizeAssetKey('/billing/wechat-qr.PNG')).toBe('billing/wechat-qr.PNG')
    expect(normalizeAssetKey('/inspirations/my%20photo.webp')).toBe('inspirations/my photo.webp')

    for (const bad of [
      '/',
      '//inspirations/cover.jpg',
      '/inspirations//cover.jpg',
      '/../secret.png',
      '/inspirations/%2e%2e/secret.png',
      '/inspirations/a%2fb.png',
      '/inspirations/a\\b.png',
      '/inspirations/script.svg',
      '/inspirations/index.html',
      '/inspirations/config.json',
      '/%E0%A4%A.png',
      `/${'a'.repeat(510)}.png`,
    ]) {
      expect(normalizeAssetKey(bad)).toBeNull()
    }
  })

  it('produces deterministic AWS SigV4 headers with RFC 3986 path encoding', async () => {
    const signed = await signR2ReadRequest({
      method: 'GET',
      endpoint: BASE_ENV.R2_ENDPOINT,
      bucket: BASE_ENV.R2_BUCKET,
      key: "inspirations/cover (1)!'*.jpg",
      credentials: {
        accessKeyId: BASE_ENV.R2_ACCESS_KEY_ID,
        secretAccessKey: BASE_ENV.R2_SECRET_ACCESS_KEY,
        region: 'auto',
      },
      now: new Date('2026-12-24T09:00:00.000Z'),
    })

    expect(signed.url).toBe(
      'https://company-account.r2.cloudflarestorage.com/aip-public-assets/inspirations/cover%20%281%29%21%27%2A.jpg',
    )
    expect(signed.headers['x-amz-date']).toBe('20261224T090000Z')
    expect(signed.headers['x-amz-content-sha256']).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(signed.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=r2-read-key-id\/20261224\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    )
  })

  it('serves /_health without touching R2 and rejects non-GET/HEAD methods', async () => {
    let fetches = 0
    const fetchImpl = (async () => {
      fetches += 1
      return new Response('should not call')
    }) as unknown as typeof fetch

    const { ctx } = createCtx()
    const healthGet = await handleRequest(
      new Request('https://assets.muvloom.online/_health'),
      BASE_ENV,
      ctx,
      { fetchImpl, cache: null },
    )
    expect(healthGet.status).toBe(200)
    expect(await healthGet.json()).toEqual({ ok: true })
    expect(healthGet.headers.get('cache-control')).toBe('no-store')

    const healthHead = await handleRequest(
      new Request('https://assets.muvloom.online/_health', { method: 'HEAD' }),
      BASE_ENV,
      ctx,
      { fetchImpl, cache: null },
    )
    expect(healthHead.status).toBe(200)
    expect(await healthHead.text()).toBe('')

    const post = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/a.png', { method: 'POST' }),
      BASE_ENV,
      ctx,
      { fetchImpl, cache: null },
    )
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
    expect(fetches).toBe(0)
  })

  it('fetches from R2 with SigV4, caches canonically ignoring query params, and supports 304 & HEAD', async () => {
    const seen: Array<{ url: string; method: string; auth: string | null }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: String(input),
        method: init?.method ?? 'GET',
        auth: new Headers(init?.headers).get('authorization'),
      })
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: {
          'content-type': 'image/jpeg',
          etag: '"abc123"',
          'content-length': '4',
        },
      })
    }) as unknown as typeof fetch

    const { cache, puts } = createMemoryCache()
    const { ctx, flush } = createCtx()

    // First request with ?w=320&q=85 populates canonical cache entry without query string.
    const first = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/migrated/cover.jpg?w=320&q=85'),
      BASE_ENV,
      ctx,
      { fetchImpl, cache, now: () => new Date('2026-12-24T09:00:00.000Z') },
    )
    await flush()
    expect(first.status).toBe(200)
    expect(first.headers.get('content-type')).toBe('image/jpeg')
    expect(first.headers.get('cache-control')).toContain('s-maxage=604800')
    expect(first.headers.get('access-control-allow-origin')).toBe('*')
    expect(first.headers.get('x-content-type-options')).toBe('nosniff')
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe(
      'https://company-account.r2.cloudflarestorage.com/aip-public-assets/inspirations/migrated/cover.jpg',
    )
    expect(seen[0]?.auth).toStartWith('AWS4-HMAC-SHA256 ')
    expect(puts).toEqual([
      { url: 'https://assets.muvloom.online/inspirations/migrated/cover.jpg', status: 200 },
    ])

    // Second request with a different query string hits cache without calling R2.
    const second = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/migrated/cover.jpg?t=999'),
      BASE_ENV,
      ctx,
      { fetchImpl, cache },
    )
    expect(second.status).toBe(200)
    expect(seen).toHaveLength(1)

    // HEAD against cached entry returns headers with empty body.
    const headHit = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/migrated/cover.jpg', {
        method: 'HEAD',
      }),
      BASE_ENV,
      ctx,
      { fetchImpl, cache },
    )
    expect(headHit.status).toBe(200)
    expect(await headHit.text()).toBe('')
    expect(seen).toHaveLength(1)

    // Conditional If-None-Match returns 304 without calling R2.
    const notModified = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/migrated/cover.jpg', {
        headers: { 'if-none-match': '"abc123"' },
      }),
      BASE_ENV,
      ctx,
      { fetchImpl, cache },
    )
    expect(notModified.status).toBe(304)
    expect(seen).toHaveLength(1)
  })

  it('never caches 404/5xx and hides upstream R2 error bodies and endpoints', async () => {
    const { cache, puts } = createMemoryCache()
    const { ctx, flush } = createCtx()

    const notFound = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/missing.png'),
      BASE_ENV,
      ctx,
      {
        cache,
        fetchImpl: (async () =>
          new Response('<Error><Code>NoSuchKey</Code><Bucket>aip-public-assets</Bucket></Error>', {
            status: 404,
          })) as unknown as typeof fetch,
      },
    )
    await flush()
    expect(notFound.status).toBe(404)
    expect(notFound.headers.get('cache-control')).toBe('no-store')
    expect(await notFound.text()).toBe('Not Found')
    expect(puts).toHaveLength(0)

    const forbidden = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/denied.png'),
      BASE_ENV,
      ctx,
      {
        cache,
        fetchImpl: (async () =>
          new Response('<Error><Code>AccessDenied</Code></Error>', {
            status: 403,
          })) as unknown as typeof fetch,
      },
    )
    expect(forbidden.status).toBe(502)
    expect(forbidden.headers.get('cache-control')).toBe('no-store')
    expect(await forbidden.text()).toBe('Bad Gateway')

    const unconfigured = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/a.png'),
      { ...BASE_ENV, R2_SECRET_ACCESS_KEY: '' },
      ctx,
      { cache },
    )
    expect(unconfigured.status).toBe(503)
    expect(unconfigured.headers.get('cache-control')).toBe('no-store')

    const badEndpoint = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/a.png'),
      { ...BASE_ENV, R2_ENDPOINT: 'company-account.r2.cloudflarestorage.com' },
      ctx,
      { cache },
    )
    expect(badEndpoint.status).toBe(503)
    expect(badEndpoint.headers.get('cache-control')).toBe('no-store')
  })

  it('rejects unsafe upstream Content-Type like image/svg+xml and swallows cache.put failures', async () => {
    const { ctx, flush } = createCtx()
    const failingCache: CacheLike = {
      async match() {
        return undefined
      },
      async put() {
        throw new Error('cache quota exceeded')
      },
    }

    const response = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/sneaky.png'),
      BASE_ENV,
      ctx,
      {
        cache: failingCache,
        fetchImpl: (async () =>
          new Response('<svg onload="alert(1)"/>', {
            status: 200,
            headers: { 'content-type': 'image/svg+xml; charset=utf-8' },
          })) as unknown as typeof fetch,
      },
    )
    await flush()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('degrades gracefully to R2 origin when cache.match throws', async () => {
    const { ctx, flush } = createCtx()
    let originCalls = 0
    const brokenCache: CacheLike = {
      async match() {
        throw new Error('cache read unavailable')
      },
      async put() {},
    }

    const response = await handleRequest(
      new Request('https://assets.muvloom.online/inspirations/fallback.jpg'),
      BASE_ENV,
      ctx,
      {
        cache: brokenCache,
        fetchImpl: (async () => {
          originCalls += 1
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
            status: 200,
            headers: { 'content-type': 'image/jpeg' },
          })
        }) as unknown as typeof fetch,
      },
    )
    await flush()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/jpeg')
    expect(originCalls).toBe(1)
  })
})

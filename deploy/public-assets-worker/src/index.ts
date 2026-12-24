/**
 * 公开素材边缘只读代理 Worker（挂在 assets.muvloom.online）。
 *
 * 将用户对自有域名的 GET/HEAD 图片请求经 AWS SigV4 签名转发至公司 Cloudflare 账号的 R2 桶，
 * 并在自有域名边缘通过 Cache API 长期缓存（7 天），既满足跨账号「图片存公司 R2、域名用 muvloom.online」，
 * 又彻底消除第三方域名依赖。
 *
 * - GET/HEAD /_health → 200 {"ok":true}（供每日网络可达性巡检使用，不回源 R2）
 * - 仅放行图片后缀白名单，拒绝路径穿越、空段与非 GET/HEAD 方法
 * - 4xx/5xx 一律 no-store，不透出 R2 内部错误细节
 */

import { encodeS3PathSegment, signR2ReadRequest } from './sigv4'

export interface Env {
  R2_ENDPOINT: string
  R2_BUCKET: string
  R2_REGION?: string
  R2_ACCESS_KEY_ID: string
  R2_SECRET_ACCESS_KEY: string
}

export interface ExecutionLike {
  waitUntil(promise: Promise<unknown>): void
}

export interface CacheLike {
  match(request: Request): Promise<Response | undefined>
  put(request: Request, response: Response): Promise<void>
}

export interface WorkerDeps {
  fetchImpl?: typeof fetch
  cache?: CacheLike | null
  now?: () => Date
}

const ALLOWED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'])
const MAX_KEY_LENGTH = 512
const PUBLIC_CACHE_CONTROL = 'public, max-age=86400, s-maxage=604800, immutable'

const CONTENT_TYPE_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
}
const ALLOWED_CONTENT_TYPES = new Set(Object.values(CONTENT_TYPE_BY_EXT))

function extensionOf(key: string): string {
  const dot = key.lastIndexOf('.')
  const slash = key.lastIndexOf('/')
  if (dot <= slash) return ''
  return key.slice(dot).toLowerCase()
}

/**
 * 校验并规范化请求路径为安全的 R2 对象 key；不合法或不在图片后缀白名单内返回 null。
 */
export function normalizeAssetKey(pathname: string): string | null {
  if (!pathname.startsWith('/')) return null
  const rawSegments = pathname.slice(1).split('/')
  if (rawSegments.length === 0) return null
  const decoded: string[] = []
  for (const raw of rawSegments) {
    if (!raw) return null
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return null
    }
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('/') ||
      segment.includes('\\') ||
      /[\u0000-\u001f\u007f]/.test(segment)
    ) {
      return null
    }
    decoded.push(segment)
  }
  const key = decoded.join('/')
  if (key.length > MAX_KEY_LENGTH) return null
  if (!ALLOWED_EXTENSIONS.has(extensionOf(key))) return null
  return key
}

function textResponse(
  status: number,
  body: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  })
}

function buildAssetHeaders(upstream: Response, key: string): Headers {
  const headers = new Headers()
  const fallbackType = CONTENT_TYPE_BY_EXT[extensionOf(key)] ?? 'application/octet-stream'
  const upstreamType = upstream.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  headers.set(
    'content-type',
    upstreamType && ALLOWED_CONTENT_TYPES.has(upstreamType) ? upstreamType : fallbackType,
  )
  for (const name of ['etag', 'last-modified', 'content-length'] as const) {
    const value = upstream.headers.get(name)
    if (value) headers.set(name, value)
  }
  headers.set('cache-control', PUBLIC_CACHE_CONTROL)
  headers.set('x-content-type-options', 'nosniff')
  headers.set('cross-origin-resource-policy', 'cross-origin')
  headers.set('access-control-allow-origin', '*')
  return headers
}

function etagMatches(ifNoneMatch: string | null, etag: string | null): boolean {
  if (!ifNoneMatch || !etag) return false
  const normalize = (value: string) => value.trim().replace(/^W\//, '')
  const target = normalize(etag)
  return ifNoneMatch.split(',').some((candidate) => {
    const trimmed = candidate.trim()
    return trimmed === '*' || normalize(trimmed) === target
  })
}

function defaultCache(): CacheLike | null {
  const storage = (globalThis as { caches?: { default?: CacheLike } }).caches
  return storage?.default ?? null
}

function isValidHttpsEndpoint(value: string | undefined): boolean {
  const trimmed = value?.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

function hasCredentials(env: Env): boolean {
  return Boolean(
    isValidHttpsEndpoint(env.R2_ENDPOINT) &&
      env.R2_BUCKET?.trim() &&
      env.R2_ACCESS_KEY_ID?.trim() &&
      env.R2_SECRET_ACCESS_KEY?.trim(),
  )
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionLike,
  deps: WorkerDeps = {},
): Promise<Response> {
  const method = request.method.toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    return textResponse(405, 'Method Not Allowed', { allow: 'GET, HEAD' })
  }

  const url = new URL(request.url)
  if (url.pathname === '/_health') {
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    }
    return new Response(method === 'HEAD' ? null : JSON.stringify({ ok: true }), {
      status: 200,
      headers,
    })
  }

  const key = normalizeAssetKey(url.pathname)
  if (!key) {
    return textResponse(404, 'Not Found')
  }

  if (!hasCredentials(env)) {
    console.error(JSON.stringify({ event: 'public_assets.config_missing', key }))
    return textResponse(503, 'Service Unavailable')
  }

  // 忽略查询串构造规范缓存键，避免 ?w=320&q=85 或随机参数穿透缓存。
  const encodedPath = key.split('/').map(encodeS3PathSegment).join('/')
  const cacheKey = new Request(`${url.origin}/${encodedPath}`, { method: 'GET' })
  const cache = deps.cache === undefined ? defaultCache() : deps.cache

  if (cache) {
    let cached: Response | undefined
    try {
      cached = await cache.match(cacheKey)
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'public_assets.cache_match_failed',
          key,
          error: error instanceof Error ? error.name : 'unknown',
        }),
      )
    }
    if (cached) {
      if (etagMatches(request.headers.get('if-none-match'), cached.headers.get('etag'))) {
        await cached.body?.cancel().catch(() => {})
        return new Response(null, { status: 304, headers: cached.headers })
      }
      if (method === 'HEAD') {
        await cached.body?.cancel().catch(() => {})
        return new Response(null, { status: cached.status, headers: cached.headers })
      }
      return cached
    }
  }

  let signed: Awaited<ReturnType<typeof signR2ReadRequest>>
  try {
    signed = await signR2ReadRequest({
      method: method as 'GET' | 'HEAD',
      endpoint: env.R2_ENDPOINT.trim(),
      bucket: env.R2_BUCKET.trim(),
      key,
      credentials: {
        accessKeyId: env.R2_ACCESS_KEY_ID.trim(),
        secretAccessKey: env.R2_SECRET_ACCESS_KEY.trim(),
        region: env.R2_REGION?.trim() || 'auto',
      },
      now: deps.now?.(),
    })
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'public_assets.sign_failed',
        key,
        error: error instanceof Error ? error.name : 'unknown',
      }),
    )
    return textResponse(503, 'Service Unavailable')
  }

  const fetchImpl = deps.fetchImpl ?? fetch
  let upstream: Response
  try {
    upstream = await fetchImpl(signed.url, {
      method,
      headers: signed.headers,
    })
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'public_assets.upstream_fetch_failed',
        key,
        error: error instanceof Error ? error.name : 'unknown',
      }),
    )
    return textResponse(502, 'Bad Gateway')
  }

  if (upstream.status === 404) {
    await upstream.body?.cancel().catch(() => {})
    return textResponse(404, 'Not Found')
  }
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {})
    console.error(
      JSON.stringify({
        event: 'public_assets.upstream_error',
        key,
        status: upstream.status,
      }),
    )
    return textResponse(502, 'Bad Gateway')
  }

  const headers = buildAssetHeaders(upstream, key)
  if (etagMatches(request.headers.get('if-none-match'), headers.get('etag'))) {
    // 消费上游 body 避免连接泄漏。
    await upstream.body?.cancel().catch(() => {})
    return new Response(null, { status: 304, headers })
  }

  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers })
  }

  const response = new Response(upstream.body, { status: 200, headers })
  if (cache) {
    ctx.waitUntil(
      cache.put(cacheKey, response.clone()).catch((error) => {
        console.error(
          JSON.stringify({
            event: 'public_assets.cache_put_failed',
            key,
            error: error instanceof Error ? error.name : 'unknown',
          }),
        )
      }),
    )
  }
  return response
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionLike): Promise<Response> {
    return handleRequest(request, env, ctx)
  },
}

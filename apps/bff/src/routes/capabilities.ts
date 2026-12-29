import type { AdminCapabilityManifest, ClientCapabilityManifest } from '@image-playground/shared'
import { Elysia } from 'elysia'
import { config } from '../config'
import { clientPostHogConfig } from '../lib/analytics'
import { capabilityManifest, isCapabilityEnabled } from '../lib/capabilities'
import { clientAddress } from '../lib/http'
import { createWindowLimiter } from '../lib/rate-limit'
import { readLimitedBody } from '../lib/request-body'
import { requireInternalService } from '../lib/user-auth'

/**
 * 是否让客户端写入上传中的图片节点。已开着的旧版页面遇到别的设备的本机 fileId 会报缺图、存不了编辑，
 * 所以先发布能容忍这种节点的新读取端（#1452），旧页面换代后由本开关打开写入。
 */
export const CANVAS_PENDING_MEDIA_WRITES = true

export const capabilitiesRoutes = new Elysia().get(
  '/api/capabilities',
  (): ClientCapabilityManifest & {
    projectDocumentIdentity: true
    /**
     * 画布文档可带还在上传的本机图片节点（无 mediaId 的本机 fileId），客户端据此不再等上传完才同步。
     * 分阶段上线：先发布了能容忍上传中节点的读取端（#1452），旧版页面换代后这里打开写入。
     */
    canvasPendingMedia: boolean
    /** 队列提交支持 `input_media_ids` 与 `exact_input_images` 原字节直通，工作台可安全开启预签名直传。 */
    directSubmitExactMedia: true
  } => {
    const posthog = clientPostHogConfig()
    return {
      ...capabilityManifest(),
      ...(posthog ? { posthog } : {}),
      projectDocumentIdentity: true,
      canvasPendingMedia: CANVAS_PENDING_MEDIA_WRITES,
      directSubmitExactMedia: true,
    }
  },
)

// The SDK posts compressed batches. Never forward cookies, credentials or arbitrary paths.
const relayLimit = createWindowLimiter(60_000, 4096)
async function relayEvents(request: Request, peer: string | null) {
  const target = clientPostHogConfig()
  const origin = request.headers.get('origin')
  if (
    !target ||
    !origin ||
    (config.corsOrigins !== '*' &&
      !config.corsOriginList.includes(origin) &&
      origin !== new URL(request.url).origin)
  )
    return new Response(null, { status: 403 })
  const address = clientAddress(request, peer)
  if (relayLimit.over(address, 120)) return new Response(null, { status: 429 })
  const body = await readLimitedBody(request, 2 * 1024 * 1024)
  if (!body) return new Response(null, { status: 413 })
  if (!body.length) return new Response(null, { status: 400 })
  const source = new URL(request.url)
  const url = new URL(source.pathname.endsWith('/i/v0/e/') ? '/i/v0/e/' : '/e/', target.apiHost)
  for (const key of ['compression', 'ip', '_', 'ver', 'retry_count', 'beacon']) {
    const value = source.searchParams.get(key)
    if (value) url.searchParams.set(key, value)
  }
  const headers = new Headers()
  if (address && address !== 'unknown') headers.set('x-forwarded-for', address)
  for (const key of ['content-type', 'content-encoding']) {
    const value = request.headers.get(key)
    if (value) headers.set(key, value)
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      body,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    await response.body?.cancel()
    return new Response(response.ok ? '1' : null, { status: response.ok ? 200 : response.status })
  } catch {
    return new Response(null, { status: 502 })
  }
}

export const telemetryRoutes = new Elysia()
  // 前端用它判断转发地址有没有被浏览器插件拦掉，路径必须和真正上报的一致。
  .get('/api/telemetry/i/v0/e/', () => new Response(null, { status: 204 }))
  .post(
    '/api/telemetry/i/v0/e/',
    ({ request, server }) => relayEvents(request, server?.requestIP(request)?.address ?? null),
    { parse: 'none' },
  )
  .post(
    '/api/telemetry/e/',
    ({ request, server }) => relayEvents(request, server?.requestIP(request)?.address ?? null),
    { parse: 'none' },
  )

export const internalCapabilitiesRoutes = new Elysia().use(requireInternalService).get(
  '/internal/admin/capabilities',
  (): AdminCapabilityManifest => ({
    accounts_login: isCapabilityEnabled('accounts:login'),
    operator_console: isCapabilityEnabled('operator:console'),
  }),
)

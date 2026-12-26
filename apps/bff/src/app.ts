import { hostname } from 'node:os'
import { extname, join } from 'node:path'
import { cors } from '@elysiajs/cors'
import { trace } from '@opentelemetry/api'
import { Elysia, StatusMap } from 'elysia'
import './bootstrap/agent-runtime'
import './bootstrap/billing'
import './bootstrap/task-execution'
import './bootstrap/task-lifecycle'
import './bootstrap/task-submission'
import { config } from './config'
import {
  apiErrorHandler,
  isApiPath,
  requestErrorCode,
  sanitizeLogErrorCode,
  taggedResponseErrorCode,
} from './lib/api-errors'
import { appConfig, appRelease, appVersion } from './lib/app-version'
import { isCapabilityEnabled } from './lib/capabilities'
import { assertCredentialedCors } from './lib/cors-policy'
import { log } from './lib/logger'
import { assertPrivateBffOverlayPresent, loadPrivateBffOverlay } from './lib/private-overlay'
import { REQUEST_ID_HEADER, TRACE_ID_HEADER } from './lib/request-context'
import { gzipBlob } from './lib/staticCompression'
import { requestAuthUserId } from './lib/user-auth'
import { StageAuthorizationError } from './modules/agent/orchestration'
import { createApiMetrics, isCountedPath } from './ops/api-metrics'
import { accountRoutes } from './routes/account'
import { agentRoutes } from './routes/agent'
import { stageAuthorizationRoutes } from './routes/agent-stage-authorizations'
import { internalAnnouncementRoutes, publicAnnouncementRoutes } from './routes/announcements'
import { userAuthRoutes } from './routes/auth'
import { cancelRoutes } from './routes/cancel'
import { canvasSyncRoutes } from './routes/canvasSync'
import {
  capabilitiesRoutes,
  internalCapabilitiesRoutes,
  telemetryRoutes,
} from './routes/capabilities'
import { channelsRoutes } from './routes/channels'
import { cliAccountRoutes, cliApiRoutes, cliOAuthRoutes } from './routes/cli'
import { clientErrorRoutes } from './routes/client-errors'
import { internalFeedbackRoutes, publicFeedbackRoutes } from './routes/feedback'
import { generationRoutes } from './routes/generations'
import { gptPremiumRoutes } from './routes/gpt-premium'
import { internalInspirationRoutes, publicInspirationRoutes } from './routes/inspirations'
import { internalAgentModelRoutes } from './routes/internal-agent-models'
import { internalAuditRoutes } from './routes/internal-audits'
import { internalDrainRoutes } from './routes/internal-drain'
import { internalGeminiDirectRoutes } from './routes/internal-gemini-direct'
import { internalGptDirectRoutes } from './routes/internal-gpt-direct'
import { internalModelRoutes } from './routes/internal-models'
import { internalOperatorConfigRoutes } from './routes/internal-operator-config'
import { internalOpsRoutes } from './routes/internal-ops'
import { internalTaskReconciliationRoutes } from './routes/internal-task-reconciliation'
import { internalUpstreamSecretRoutes } from './routes/internal-upstream-secrets'
import { internalUserRoutes } from './routes/internal-users'
import { mcpRoutes } from './routes/mcp'
import { mediaRoutes } from './routes/media'
import { oauthRoutes } from './routes/oauth'
import { productionRoutes } from './routes/production'
import { projectRoutes } from './routes/projects'
import { resultRoutes } from './routes/result'
import { statusRoutes } from './routes/status'
import { submitRoutes } from './routes/submit'
import { syncRoutes } from './routes/sync'
import { textGenerationRoutes } from './routes/textGeneration'
import { userEventsRoutes } from './routes/user-events'

assertCredentialedCors(config.corsOrigins, config.operator.capabilities)
const corsOrigin = config.corsOrigins === '*' ? true : config.corsOriginList

const privateBffOverlay = await loadPrivateBffOverlay()
if (isCapabilityEnabled('billing:credits')) {
  assertPrivateBffOverlayPresent(privateBffOverlay, 'billing:credits')
}

const STATIC_DIR = config.staticDir

/**
 * 给静态资源设 cache-control：
 * - hash 资源（vite contenthash 的 assets/*.js / *.css / *.webp 等）→ 1 年 immutable
 *   （文件名变化即 cache miss，安全）
 * - sw.js → no-store（每次 deploy 立刻 unregister）
 * - index.html / manifest.webmanifest → no-cache
 * - inspiration-manifest.json → public 短 max-age + stale-while-revalidate，
 *   让 CF Edge 边缘缓存，第二个用户首屏命中边缘
 * - 其它兜底 no-cache
 */
function cacheControlFor(pathname: string): string {
  if (pathname.startsWith('/assets/')) return 'public, max-age=31536000, immutable'
  if (pathname === '/sw.js') return 'private, no-store, no-cache, must-revalidate, max-age=0'
  if (pathname === '/index.html' || pathname === '/manifest.webmanifest') return 'no-cache'
  if (pathname === '/inspiration-manifest.json')
    return 'public, max-age=300, stale-while-revalidate=86400'
  return 'no-cache'
}

// gzip 候选：基于扩展名而非 content-type 判断（避免误压已压缩的 png/webp）
const COMPRESSIBLE_EXTS = new Set([
  '.html',
  '.js',
  '.css',
  '.json',
  '.svg',
  '.txt',
  '.webmanifest',
  '.map',
])
const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}
const GZIP_MIN_BYTES = 1024

/**
 * 静态文件，或目录下的 `index.html`（使用指南 `/guide/` 是构建期渲染好的独立页面，
 * 与 Pages、nginx 的目录索引行为一致）。都没有时交给 SPA 回退。
 */
async function serveStatic(pathname: string, request: Request): Promise<Response | null> {
  if (!STATIC_DIR) return null
  let file = Bun.file(join(STATIC_DIR, pathname))
  let ext = extname(pathname).toLowerCase()
  if (!(await file.exists())) {
    if (ext) return null
    file = Bun.file(join(STATIC_DIR, pathname, 'index.html'))
    if (!(await file.exists())) return null
    ext = '.html'
  }

  const compressible = COMPRESSIBLE_EXTS.has(ext)
  const acceptEnc = (request.headers.get('accept-encoding') ?? '').toLowerCase()
  const wantsGzip = acceptEnc.includes('gzip')
  const size = file.size

  const baseHeaders: Record<string, string> = {
    'cache-control': cacheControlFor(pathname),
  }
  if (ext in MIME_BY_EXT) baseHeaders['content-type'] = MIME_BY_EXT[ext]!

  if (compressible && wantsGzip && size >= GZIP_MIN_BYTES) {
    return new Response(await gzipBlob(file), {
      headers: {
        ...baseHeaders,
        'content-encoding': 'gzip',
        vary: 'accept-encoding',
      },
    })
  }
  return new Response(file, { headers: baseHeaders })
}

const indexFile = STATIC_DIR ? Bun.file(join(STATIC_DIR, 'workbench.html')) : null
let indexExists: boolean | null = null

async function serveSpaFallback(): Promise<Response | null> {
  if (!indexFile) return null
  indexExists ??= await indexFile.exists()
  if (!indexExists) return null
  return new Response(Bun.file(indexFile.name!), {
    headers: { 'cache-control': 'no-cache' },
  })
}

/** 运维看板的接口统计。按实例累计，由 `index.ts` 每分钟写库一次。 */
export const apiMetrics = createApiMetrics(hostname())
const requestStartedAt = new WeakMap<Request, number>()

function rejectionFields(
  request: Request,
  value: unknown,
  thrown: { error?: unknown; code?: unknown },
): { error?: string; userId?: string } {
  // 只有出错的请求，上下文里才有 error / code。
  const error = responseErrorCode(value) ?? requestErrorCode(request) ?? thrownErrorCode(thrown),
    userId = requestAuthUserId(request)
  return { ...(error ? { error } : {}), ...(userId ? { userId } : {}) }
}

/** 出错的请求上下文里才有 error / code，Elysia 的类型没声明它们。 */
interface AfterResponseContext {
  request: Request
  route: string
  set: { status?: number | string }
  responseValue: unknown
  error?: unknown
  code?: unknown
}

/**
 * 被拒请求的错误码（`{ error: 'stage_authorization_scope' }` 里的那个），只认短的蛇形标识；
 * message、额度等其余字段一律不进访问日志。Response 对象不重读正文，改取构造时挂的标签。
 */
function responseErrorCode(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  if (value instanceof Response) return taggedResponseErrorCode(value)
  const body =
    'response' in value && 'code' in value ? (value as { response: unknown }).response : value
  if (!body || typeof body !== 'object' || !('error' in body)) return undefined
  return sanitizeLogErrorCode((body as { error: unknown }).error)
}

/**
 * 路由作用域 onError 改写出来的响应体不会回到这里，只能从抛出的错误认：阶段授权拒绝用它自己的
 * 错误码，请求体校验失败按各路由统一回的 invalid_request 记。
 */
function thrownErrorCode({ error, code }: { error?: unknown; code?: unknown }): string | undefined {
  if (error instanceof StageAuthorizationError) return sanitizeLogErrorCode(error.code)
  if (code === 'VALIDATION') return 'invalid_request'
  return undefined
}

/**
 * 路由直接返回 Response 时它自己带着状态码，`set.status` 仍是默认的 200；
 * `status(4xx, …)` 返回的对象把状态码放在 `code` 上。三处都看，才不会把错误数成成功。
 */
function responseStatus(value: unknown, status: number | string | undefined): number {
  if (value instanceof Response) return value.status
  if (value && typeof value === 'object' && 'code' in value) {
    const code = (value as { code: unknown }).code
    if (typeof code === 'number' && code >= 100 && code < 600) return code
  }
  if (typeof status === 'number') return status
  if (typeof status === 'string') return StatusMap[status as keyof typeof StatusMap] ?? 200
  return 200
}

export const app = new Elysia()
  .onRequest(({ request }) => {
    requestStartedAt.set(request, performance.now())
  })
  // 服务端 span 在 request-context 里建，那时还不知道路由模板；匹配到路由后补上，按路由聚合耗时。
  .onBeforeHandle({ as: 'global' }, ({ request, route, params }) => {
    const span = trace.getActiveSpan()
    if (!span || !route) return
    span.updateName(`${request.method} ${route}`)
    span.setAttribute('http.route', route)
    // 查状态、取图与 worker 的 task.execute 用同一个 task.id，才算得出出图后用户又等了多久。
    const taskId = route.startsWith('/v1/queue/requests/:id')
      ? (params as { id?: string } | undefined)?.id
      : undefined
    if (taskId) span.setAttribute('task.id', taskId.slice(0, 64))
  })
  // 参数必须解构：Elysia 按用到的字段决定要不要提前解析请求体，整个 context 传进来会让所有路由
  // 都被预先读掉 body（头像上传、自读 JSON 的路由会坏）。
  .onAfterResponse({ as: 'global' }, (({
    request,
    route,
    set,
    responseValue,
    error,
    code,
  }: AfterResponseContext) => {
    const startedAt = requestStartedAt.get(request)
    if (startedAt === undefined) return
    const { pathname } = new URL(request.url)
    if (!isApiPath(pathname) || !isCountedPath(pathname)) return
    const status = responseStatus(responseValue, set.status)
    const durationMs = performance.now() - startedAt
    const rejection = status >= 400 ? rejectionFields(request, responseValue, { error, code }) : {}
    const fields = {
      event: 'http.request',
      route: `${request.method} ${route || '（未匹配的路径）'}`,
      // 只在未匹配时记原始路径：已匹配的用模板，避免把 ID 写进每条访问日志。
      ...(route ? {} : { path: pathname.slice(0, 200) }),
      status,
      durationMs: Math.round(durationMs),
      // 被拒的请求带上错误码和是谁，排查 409 这类问题不用再去翻别的表。
      ...rejection,
    }
    // RFC 8628 设备码轮询在用户批准前按协议回 400 authorization_pending，属正常等待而非异常拒绝。
    const expectedOAuthPoll =
      request.method === 'POST' &&
      route === '/v1/oauth/token' &&
      status === 400 &&
      rejection.error === 'authorization_pending'
    if (status >= 500) log.error(fields, 'API request failed')
    else if (status >= 400 && !expectedOAuthPoll) log.warn(fields, 'API request rejected')
    else log.info(fields, 'API request completed')
    apiMetrics.record({
      at: Date.now(),
      route: `${request.method} ${route || '（未匹配的路径）'}`,
      status: responseStatus(responseValue, set.status),
      durationMs: performance.now() - startedAt,
    })
  }) as (context: object) => void)
  .use(apiErrorHandler())
  .use(
    cors({
      origin: corsOrigin,
      credentials: true,
      exposeHeaders: [REQUEST_ID_HEADER, TRACE_ID_HEADER, 'Retry-After'],
    }),
  )
  // `ok` is what the healthchecks and rollout read; `version` lets the deploy workflow confirm the
  // commit that is serving.
  .get('/health', () => ({
    ok: true,
    version: appVersion(),
    release: appRelease(),
    config: appConfig(),
  }))
  .use(userAuthRoutes)
  .use(accountRoutes)
  .use(oauthRoutes)
  .use(cliOAuthRoutes)
  .use(cliAccountRoutes)
  .use(cliApiRoutes)
  .use(mcpRoutes)
  .use(capabilitiesRoutes)
  .use(telemetryRoutes)
  .use(channelsRoutes)
  .use(submitRoutes)
  .use(statusRoutes)
  .use(gptPremiumRoutes)
  .use(userEventsRoutes)
  .use(resultRoutes)
  .use(cancelRoutes)
  .use(agentRoutes)
  .use(stageAuthorizationRoutes)
  .use(textGenerationRoutes)
  .use(productionRoutes)
  .use(syncRoutes)
  .use(projectRoutes)
  .use(canvasSyncRoutes)
  .use(mediaRoutes)
  .use(publicInspirationRoutes)
  .use(publicAnnouncementRoutes)
  .use(publicFeedbackRoutes)
  .use(clientErrorRoutes)
  .use(generationRoutes)
  .use(internalAgentModelRoutes)
  .use(internalModelRoutes)
  .use(internalUserRoutes)
  .use(internalAuditRoutes)
  .use(internalTaskReconciliationRoutes)
  .use(internalOpsRoutes)
  .use(internalGptDirectRoutes)
  .use(internalGeminiDirectRoutes)
  .use(internalInspirationRoutes)
  .use(internalAnnouncementRoutes)
  .use(internalFeedbackRoutes)
  .use(internalDrainRoutes)
  .use(internalCapabilitiesRoutes)
  .use(internalOperatorConfigRoutes)
  .use(internalUpstreamSecretRoutes)
  .use(privateBffOverlay.routes)
  .onRequest(async ({ request, set }) => {
    const url = new URL(request.url)
    if (isApiPath(url.pathname)) return
    const res = await serveStatic(url.pathname, request)
    if (res) {
      set.headers = {}
      return res
    }
  })
  .onError(async ({ request, set }) => {
    const url = new URL(request.url)
    if (isApiPath(url.pathname)) return
    if (
      /^\/(?:image|explore|assets|tools|projects|pricing|terms|privacy|connect|device|changelog|p\/[^/]+|tools\/[^/]+)\/?$/.test(
        url.pathname,
      )
    ) {
      const res = await serveSpaFallback()
      if (res) {
        set.status = 200
        return res
      }
    }
  })

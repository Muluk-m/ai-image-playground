import { Elysia } from 'elysia'
import { BatchAnalysisLimit } from '../modules/agent/contracts'
import { log } from './logger'

const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/
const responseErrorCodes = new WeakMap<Response, string>()
const requestErrorCodes = new WeakMap<Request, string>()

/**
 * 访问日志只认短的蛇形错误码（如 `authorization_pending`、`invalid_grant`）；
 * message、token 或带动态参数的字符串一律过滤掉，防止敏感内容进日志。
 */
export function sanitizeLogErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && ERROR_CODE.test(value) ? value : undefined
}

/**
 * 路由直接返回 `Response.json(...)` 时，正文在 `onAfterResponse` 已经发出去不再读；
 * 构造响应时把脱敏错误码挂在 WeakMap 上，请求结束随对象回收。
 */
export function tagResponseError<T extends Response>(response: T, code: unknown): T {
  const sanitized = sanitizeLogErrorCode(code)
  if (sanitized) responseErrorCodes.set(response, sanitized)
  return response
}

export function taggedResponseErrorCode(response: Response): string | undefined {
  return responseErrorCodes.get(response)
}

/** 作用域 `onError` 返回的新 Response 不会透传到全局 `onAfterResponse`，按请求记一份错误码。 */
export function rememberRequestError(request: Request, code: unknown): void {
  const sanitized = sanitizeLogErrorCode(code)
  if (sanitized) requestErrorCodes.set(request, sanitized)
}

export function requestErrorCode(request: Request): string | undefined {
  return requestErrorCodes.get(request)
}

export function isApiPath(pathname: string): boolean {
  return (
    pathname.startsWith('/v1/') ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/internal/') ||
    pathname === '/health'
  )
}

interface ApiErrorLogEntry {
  readonly method: string
  readonly path: string
  readonly err: unknown
}

/**
 * 路由里没接住的异常：记下原始错误，只回一个通用 500。Elysia 默认把 `error.message`
 * 原样当响应体，数据库约束名、上游报错都会漏给调用方，而且 pino 里什么也没有。
 * 校验失败、`status()` 显式返回的状态和非 API 路径不经这里。
 */
export function apiErrorHandler(
  record: (entry: ApiErrorLogEntry) => void = (entry) =>
    log.error({ event: 'api.unhandled_error', ...entry }, 'unhandled API error'),
) {
  return new Elysia({ name: 'api-error-handler' }).onError(
    { as: 'global' },
    ({ code, error, request, set }) => {
      if (code !== 'UNKNOWN' && code !== 'INTERNAL_SERVER_ERROR') return
      const { pathname } = new URL(request.url)
      if (!isApiPath(pathname)) return
      if (error instanceof BatchAnalysisLimit) {
        set.status = 422
        rememberRequestError(request, error.details.reason)
        return tagResponseError(
          Response.json(
            { error: error.details.reason, analysisLimit: error.details },
            { status: 422 },
          ),
          error.details.reason,
        )
      }
      record({ method: request.method, path: pathname, err: error })
      rememberRequestError(request, 'internal_error')
      return tagResponseError(
        Response.json({ error: 'internal_error' }, { status: 500 }),
        'internal_error',
      )
    },
  )
}

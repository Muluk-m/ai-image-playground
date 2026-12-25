import type { ServerProductEvent, ServerProductEvents } from '@image-playground/shared'
import { config } from '../config'
import { appVersion } from './app-version'
import { log } from './logger'

const CAPTURE_TIMEOUT_MS = 5_000

/**
 * 上报一条服务端产品事件（事件表见 shared 的 product-events）。没配 PostHog、匿名用户时不发；
 * 不等结果、失败只记日志，绝不影响业务。只在事务提交之后调用，回滚的不算发生过。
 */
export function captureProductEvent<E extends ServerProductEvent>(
  userId: string | null | undefined,
  event: E,
  properties: ServerProductEvents[E],
): void {
  const { apiKey, apiHost, environment } = config.analytics.posthog
  if (!apiKey || !userId) return
  void fetch(`${apiHost}/i/v0/e/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      event,
      distinct_id: userId,
      timestamp: new Date().toISOString(),
      properties: {
        ...properties,
        ...(environment ? { environment } : {}),
        app_release: appVersion().slice(0, 12),
        // 服务端 IP 不是用户位置。
        $geoip_disable: true,
      },
    }),
    signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
  }).then(
    async (response) => {
      await response.body?.cancel()
      if (!response.ok) warn(event, `http_${response.status}`)
    },
    (error: unknown) => warn(event, error instanceof Error ? error.name : 'unknown'),
  )
}

function warn(productEvent: string, reason: string): void {
  log.warn({ event: 'analytics.capture_failed', productEvent, reason }, 'product event not sent')
}

import { accountScope } from './authScope'
import { productAnalyticsEnabled, trackEvent } from './posthog'
import { isTaskCancelled } from './taskError'

type Surface = 'workbench' | 'batch' | 'retry' | 'canvas' | 'node_canvas' | 'video'
export interface GenerationIntent {
  generation_id: string
  surface: Surface
  started: number
  current: () => boolean
}
interface Delivery {
  intent: GenerationIntent
  accepted: number
  fetching?: number
  fetched?: number
  hiddenSince?: number
  hiddenMs?: number
  thumbnail?: { thumbnail_ms: number; thumbnail_worker: boolean }
  delivered?: boolean
  visible?: boolean
  observers?: Map<HTMLElement, () => void>
}

// Only measure this document's submissions. Rehydrated history has no comparable performance clock.
const deliveries = new Map<string, Delivery>()
function forget(taskId: string) {
  const observers = deliveries.get(taskId)?.observers
  if (observers) for (const cleanup of observers.values()) cleanup()
  deliveries.delete(taskId)
}

export function generationIntent(
  surface: Surface,
  model: string,
  variants: number,
  outputs: number,
  references: number,
  hasMask: boolean,
): GenerationIntent | undefined {
  if (!productAnalyticsEnabled()) return
  const intent = {
    generation_id: crypto.randomUUID(),
    surface,
    started: performance.now(),
    current: accountScope(),
  }
  trackEvent({
    event: 'composer_submitted',
    properties: {
      generation_id: intent.generation_id,
      surface,
      model,
      variant_count: variants,
      output_count: outputs,
      input_image_count: references,
      has_mask: hasMask,
    },
  })
  return intent
}

export interface GenerationRequestMetrics {
  readonly uploadMs?: number
  readonly cacheHits?: number
  readonly promoted?: number
}

/** 没受理的原因只报稳定代码，不报错误正文：正文可能带用户内容。 */
function rejectionCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'unknown'
  if (isTaskCancelled(error)) return 'cancelled'
  if (Reflect.get(error, 'insufficientCredits') === true) return 'insufficient_credits'
  if (Reflect.get(error, 'quotaExceeded') === true) return 'daily_quota_exceeded'
  const code = Reflect.get(error, 'submitErrorCode')
  if (typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code)) return code
  if (
    error instanceof TypeError &&
    /failed to fetch|networkerror|load failed|network request failed/i.test(error.message)
  )
    return 'network'
  return 'unknown'
}

export function generationRequest(intent: GenerationIntent | undefined, clientRequestId: string) {
  if (!intent?.current()) return
  const started = performance.now()
  const properties = {
    generation_id: intent.generation_id,
    surface: intent.surface,
    client_request_id: clientRequestId,
  }
  trackEvent({ event: 'generation_requested', properties })
  let settled = false
  return (taskId?: string, metrics?: GenerationRequestMetrics, error?: unknown) => {
    if (settled || !intent.current()) return
    settled = true
    const submit_ms = Math.round(performance.now() - started)
    const uploadProps =
      metrics && (metrics.promoted || metrics.uploadMs !== undefined)
        ? {
            ...(metrics.uploadMs !== undefined ? { upload_ms: metrics.uploadMs } : {}),
            ...(metrics.cacheHits !== undefined ? { upload_cache_hits: metrics.cacheHits } : {}),
            ...(metrics.promoted !== undefined ? { upload_promoted: metrics.promoted } : {}),
          }
        : undefined
    if (!taskId) {
      trackEvent({
        event: 'generation_unacknowledged',
        properties: { ...properties, reason_code: rejectionCode(error), submit_ms, ...uploadProps },
      })
      return
    }
    trackEvent({
      event: 'generation_accepted',
      properties: { ...properties, task_id: taskId, submit_ms, ...uploadProps },
    })
    if (deliveries.size >= 256) forget(deliveries.keys().next().value!)
    deliveries.set(taskId, { intent, accepted: performance.now() })
  }
}

// 从下载结束开始累计，包含卡片尚未挂载的时间。每个文档只注册一个监听器。
function visibilityChanged() {
  const now = performance.now()
  for (const delivery of deliveries.values()) {
    if (delivery.fetched === undefined || delivery.visible) continue
    if (document.visibilityState === 'hidden') {
      delivery.hiddenSince ??= now
    } else if (delivery.hiddenSince !== undefined) {
      delivery.hiddenMs = (delivery.hiddenMs ?? 0) + now - delivery.hiddenSince
      delivery.hiddenSince = undefined
    }
  }
}

function renderTiming(delivery: Delivery, now: number) {
  if (delivery.fetched === undefined) return
  const render_ms = Math.round(now - delivery.fetched)
  const hidden =
    (delivery.hiddenMs ?? 0) + (delivery.hiddenSince === undefined ? 0 : now - delivery.hiddenSince)
  const render_hidden_ms = Math.min(render_ms, Math.round(hidden))
  return { render_ms, render_hidden_ms, render_foreground_ms: render_ms - render_hidden_ms }
}

export function recordThumbnailReady(taskId: string, started: number, worker: boolean) {
  const delivery = deliveries.get(taskId)
  if (!delivery?.intent.current() || delivery.visible) return
  delivery.thumbnail = {
    thumbnail_ms: Math.round(performance.now() - started),
    thumbnail_worker: worker,
  }
}

/** 每批只采首个输出位置的传输分段，张数和字节数仍按整批计。 */
export interface MediaFetchMetrics {
  direct_count: number
  fallback_count: number
  bypass_count?: number
  output_bytes: number
  direct_headers_ms?: number
  direct_first_byte_ms?: number
  direct_ms?: number
  direct_failure?:
    | 'invalid'
    | 'http'
    | 'mime'
    | 'length'
    | 'network'
    | 'stall'
    | 'deadline'
    | 'cooldown'
  direct_status?: number
  proxy_headers_ms?: number
  proxy_first_byte_ms?: number
  proxy_ms?: number
  proxy_attempts?: number
  preview_source?: 'direct' | 'proxy' | 'failed'
  preview_ms?: number
}

export function mediaFetchStarted(taskId: string) {
  const delivery = deliveries.get(taskId)
  if (!delivery?.intent.current()) return
  const start = performance.now()
  delivery.fetching = start
  delivery.fetched = undefined
  delivery.hiddenSince = undefined
  delivery.hiddenMs = undefined
  delivery.thumbnail = undefined
  return (count?: number, metrics?: MediaFetchMetrics) => {
    if (!delivery.intent.current()) return
    const end = performance.now()
    const properties = { task_id: taskId, fetch_ms: Math.round(end - start) }
    if (count === undefined) {
      trackEvent({
        event: 'generation_delivery_failed',
        properties: { ...properties, ...metrics, stage: 'fetch' },
      })
    } else {
      delivery.fetched = end
      if (!delivery.visible && typeof document !== 'undefined') {
        if (document.visibilityState === 'hidden') delivery.hiddenSince = end
        document.addEventListener('visibilitychange', visibilityChanged)
      }
      trackEvent({
        event: 'generation_media_fetched',
        properties: { ...properties, output_count: count, ...metrics },
      })
    }
  }
}

export function recordGenerationDelivery(taskId: string | undefined, failed = false) {
  if (!taskId) return
  const delivery = deliveries.get(taskId)
  if (!delivery?.intent.current() || delivery.delivered) return
  if (failed) {
    trackEvent({
      event: 'generation_delivery_failed',
      properties: { task_id: taskId, stage: 'persist' },
    })
    return
  }
  delivery.delivered = true
  if (delivery.visible) forget(taskId)
  trackEvent({
    event: 'generation_delivered',
    properties: {
      task_id: taskId,
      surface: delivery.intent.surface,
      wait_ms: Math.round(performance.now() - delivery.accepted),
    },
  })
}

/** React detaches the media ref on replacement, virtualization or modal close. */
export function generationResultRef<T extends HTMLImageElement | HTMLVideoElement>(
  taskId: string | undefined,
  surface: 'history' | 'detail' | 'library' | 'node_canvas',
  ref?: { current: T | null },
  preview = false,
) {
  if (!taskId || typeof IntersectionObserver === 'undefined') return ref
  const delivery = deliveries.get(taskId)
  if (!delivery?.intent.current() || delivery.visible) return ref
  return (element: T | null) => {
    if (ref) ref.current = element
    if (!element) return
    const cleanup = observeGenerationResult(taskId, element, surface, delivery, preview)
    return () => {
      cleanup()
      if (ref) ref.current = null
    }
  }
}

function observeGenerationResult(
  taskId: string,
  element: HTMLImageElement | HTMLVideoElement,
  surface: string,
  delivery: Delivery,
  preview: boolean,
) {
  let intersecting = false
  let active = true
  const video = element instanceof HTMLVideoElement
  const readyEvent = video ? 'loadeddata' : 'load'
  const visible = () => {
    if (
      !active ||
      !intersecting ||
      document.visibilityState !== 'visible' ||
      !element.isConnected ||
      delivery.visible ||
      deliveries.get(taskId) !== delivery
    )
      return
    if (video) {
      if (element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        // Request a frame only for a newly submitted, on-screen video. Never autoplay.
        if (element.preload !== 'auto') element.preload = 'auto'
        return
      }
    } else if (!element.complete || !element.naturalWidth) return
    delivery.visible = true
    if (delivery.observers) for (const cleanup of delivery.observers.values()) cleanup()
    delivery.observers = undefined
    if (delivery.delivered || !delivery.intent.current()) forget(taskId)
    if (!delivery.intent.current()) return
    const now = performance.now()
    trackEvent({
      event: 'generation_result_visible',
      properties: {
        task_id: taskId,
        surface,
        duration_ms: Math.round(now - delivery.intent.started),
        ...(preview
          ? { preview: true, before_fetch_complete: delivery.fetched === undefined }
          : {}),
        ...(delivery.fetching !== undefined
          ? { delivery_ms: Math.round(now - delivery.fetching) }
          : {}),
        ...delivery.thumbnail,
        ...renderTiming(delivery, now),
      },
    })
  }
  const observer = new IntersectionObserver(
    (entries) => {
      if (!active || delivery.visible || deliveries.get(taskId) !== delivery) return
      const last = entries[entries.length - 1]
      intersecting = !!last?.isIntersecting && last.intersectionRatio > 0
      if (intersecting) {
        document.addEventListener('visibilitychange', visible)
        visible()
      } else document.removeEventListener('visibilitychange', visible)
    },
    { threshold: 0.01 },
  )
  const observers = (delivery.observers ??= new Map<HTMLElement, () => void>())
  observers.get(element)?.()
  const cleanup = () => {
    if (!active) return
    active = false
    observer.disconnect()
    element.removeEventListener(readyEvent, visible)
    document.removeEventListener('visibilitychange', visible)
    observers.delete(element)
  }
  observers.set(element, cleanup)
  element.addEventListener(readyEvent, visible)
  observer.observe(element)
  return cleanup
}

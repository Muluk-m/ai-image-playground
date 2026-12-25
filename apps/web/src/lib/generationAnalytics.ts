import { accountScope } from './authScope'
import { productAnalyticsEnabled, trackEvent } from './posthog'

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
  return (taskId?: string) => {
    if (settled || !intent.current()) return
    settled = true
    const submit_ms = Math.round(performance.now() - started)
    if (!taskId) {
      trackEvent({ event: 'generation_unacknowledged', properties: { ...properties, submit_ms } })
      return
    }
    trackEvent({
      event: 'generation_accepted',
      properties: { ...properties, task_id: taskId, submit_ms },
    })
    if (deliveries.size >= 256) forget(deliveries.keys().next().value!)
    deliveries.set(taskId, { intent, accepted: performance.now() })
  }
}

export function mediaFetchStarted(taskId: string) {
  const delivery = deliveries.get(taskId)
  if (!delivery?.intent.current()) return
  const start = performance.now()
  delivery.fetching = start
  return (count?: number) => {
    if (!delivery.intent.current()) return
    const end = performance.now()
    const properties = { task_id: taskId, fetch_ms: Math.round(end - start) }
    if (count === undefined) {
      trackEvent({
        event: 'generation_delivery_failed',
        properties: { ...properties, stage: 'fetch' },
      })
    } else {
      delivery.fetched = end
      trackEvent({
        event: 'generation_media_fetched',
        properties: { ...properties, output_count: count },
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

/** A loaded image below the fold or in a background tab is not yet visible. */
export function observeGenerationResult(
  taskId: string | undefined,
  element: HTMLElement,
  surface: 'history' | 'detail' | 'library' | 'node_canvas',
) {
  if (!taskId || typeof IntersectionObserver === 'undefined') return
  const delivery = deliveries.get(taskId)
  if (!delivery?.intent.current() || delivery.visible) return
  const visible = () => {
    if (
      document.visibilityState !== 'visible' ||
      !element.isConnected ||
      delivery.visible ||
      deliveries.get(taskId) !== delivery
    )
      return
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
        ...(delivery.fetching !== undefined
          ? { delivery_ms: Math.round(now - delivery.fetching) }
          : {}),
        ...(delivery.fetched !== undefined
          ? { render_ms: Math.round(now - delivery.fetched) }
          : {}),
      },
    })
  }
  const observer = new IntersectionObserver(
    (entries) => {
      if (delivery.visible || deliveries.get(taskId) !== delivery) return
      const last = entries[entries.length - 1]
      if (last?.isIntersecting && last.intersectionRatio > 0) {
        document.addEventListener('visibilitychange', visible)
        visible()
      } else document.removeEventListener('visibilitychange', visible)
    },
    { threshold: 0.01 },
  )
  const observers = (delivery.observers ??= new Map<HTMLElement, () => void>())
  observers.get(element)?.()
  observers.set(element, () => {
    observer.disconnect()
    document.removeEventListener('visibilitychange', visible)
  })
  observer.observe(element)
}

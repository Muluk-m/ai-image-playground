import type { ProductSurface } from '@image-playground/shared'
import { trackProductEvent } from './posthog'

const MAX_WAITING = 50
const waiting = new Map<string, { surface: ProductSurface; startedAt: number }>()

/** 受理后登记：等这条任务的第一张产物画出来。只记本次打开里发起的，刷新后起点已丢。 */
export function awaitGenerationVisible(
  taskId: string,
  surface: ProductSurface,
  startedAt: number,
): void {
  waiting.set(taskId, { surface, startedAt })
  if (waiting.size > MAX_WAITING) {
    const oldest = waiting.keys().next()
    if (!oldest.done) waiting.delete(oldest.value)
  }
}

/** 产物图片加载完成时调用；一条任务只报一次。页面在后台时用户并没看到，丢弃不报。 */
export function noteGenerationVisible(taskId: string | undefined): void {
  const entry = taskId ? waiting.get(taskId) : undefined
  if (!taskId || !entry) return
  waiting.delete(taskId)
  if (typeof document !== 'undefined' && document.hidden) return
  trackProductEvent('generation_visible', {
    task_id: taskId,
    surface: entry.surface,
    total_ms: Math.round(performance.now() - entry.startedAt),
  })
}

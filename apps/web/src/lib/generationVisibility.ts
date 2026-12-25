import { trackProductEvent } from './posthog'

const MAX_WAITING = 50
/** 交付后留给缩略图加载和绘制的时间。 */
const PAINT_WINDOW_MS = 5_000
const waiting = new Map<string, number>()

/** 工作台受理后登记：等这条任务的第一张产物画出来。只记本次打开里发起的，刷新后起点已丢。 */
export function awaitGenerationVisible(taskId: string, startedAt: number): void {
  waiting.set(taskId, startedAt)
  if (waiting.size > MAX_WAITING) {
    const oldest = waiting.keys().next()
    if (!oldest.done) waiting.delete(oldest.value)
  }
}

/**
 * 这条任务已经收尾：限时内没画出来就作废。卡片当时可能没挂载（虚拟列表、切到了别处），
 * 等用户回来才加载的那次不能算进链路耗时。
 */
export function settleGenerationVisible(taskId: string): void {
  if (waiting.has(taskId)) setTimeout(() => waiting.delete(taskId), PAINT_WINDOW_MS)
}

/**
 * 产物图片加载完成时调用；一条任务只报一次。页面在后台，或图片不在视口里（懒加载会提前取），
 * 说明用户当时没在看：直接丢弃，不等他回来或滚到，那段时间不是链路的耗时。
 */
export function noteGenerationVisible(taskId: string | undefined, image: Element): void {
  const startedAt = taskId ? waiting.get(taskId) : undefined
  if (!taskId || startedAt === undefined) return
  waiting.delete(taskId)
  if (document.hidden || !inViewport(image)) return
  trackProductEvent('generation_visible', {
    task_id: taskId,
    total_ms: Math.round(performance.now() - startedAt),
  })
}

function inViewport(element: Element): boolean {
  const { top, bottom, left, right } = element.getBoundingClientRect()
  return bottom > 0 && right > 0 && top < window.innerHeight && left < window.innerWidth
}

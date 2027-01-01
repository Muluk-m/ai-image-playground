import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { accountScope } from '../../../lib/authScope'
import { trackEvent } from '../../../lib/posthog'

type Action =
  | 'node_click'
  | 'node_drop'
  | 'viewport'
  | 'minimap_show'
  | 'minimap_hide'
  | 'arrange'
  | 'arrange_revert'

/** 从工作区显示画布开始，含文档恢复和懒加载，不含更早的项目目录请求。 */
export function useCanvasOpening(active: boolean) {
  const start = useRef<number | null>(null)
  useLayoutEffect(() => {
    start.current = active && !document.hidden ? performance.now() : null
    const hide = () => {
      if (document.hidden) start.current = null
    }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [active])
  return start
}

/** 以第二次 rAF 近似一次绘制之后的时刻。不同于浏览器按整页计算的 INP。 */
export function useCanvasPerformance(
  active: boolean,
  opening: RefObject<number | null> | undefined,
  nodeCount: number,
  edgeCount: number,
) {
  const [initialized, setInitialized] = useState(false)
  const sample = useRef<((action: Action) => void) | null>(null)
  const size = useRef({ node_count: nodeCount, edge_count: edgeCount })
  useLayoutEffect(() => {
    size.current = { node_count: nodeCount, edge_count: edgeCount }
  }, [nodeCount, edgeCount])
  useEffect(() => {
    if (!active || !initialized || !opening) return
    const current = accountScope()
    const frames = new Set<number>()
    const last = new Map<Action, number>()
    function afterPaint(start: number, action?: Action) {
      const first = requestAnimationFrame(() => {
        frames.delete(first)
        const second = requestAnimationFrame(() => {
          frames.delete(second)
          if (!current() || document.hidden) return
          const properties = { ...size.current, duration_ms: Math.round(performance.now() - start) }
          if (action)
            trackEvent({ event: 'canvas_interaction', properties: { ...properties, action } })
          else {
            trackEvent({ event: 'canvas_ready', properties })
            // 在实际上报处清空，StrictMode 双调用取消首轮 rAF 时仍能留下时间戳。
            if (opening) opening.current = null
          }
        })
        frames.add(second)
      })
      frames.add(first)
    }
    const cancel = () => {
      for (const frame of frames) cancelAnimationFrame(frame)
      frames.clear()
    }
    document.addEventListener('visibilitychange', cancel)
    if (opening.current !== null && !document.hidden) afterPaint(opening.current)
    sample.current = (action) => {
      if (document.hidden) return
      const now = performance.now()
      if (now - (last.get(action) ?? -Infinity) < 5000) return
      last.set(action, now)
      afterPaint(now, action)
    }
    return () => {
      sample.current = null
      document.removeEventListener('visibilitychange', cancel)
      cancel()
    }
  }, [active, initialized, opening])
  return {
    onInit: () => setInitialized(true),
    measure: (action: Action) => sample.current?.(action),
  }
}

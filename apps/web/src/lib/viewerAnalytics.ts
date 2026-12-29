import { accountScope } from './authScope'
import { trackEvent } from './posthog'

type Viewer = 'detail' | 'lightbox'
interface Opening {
  id: string
  start: number
  current: () => boolean
}

// 只量打开到第一张图 load 的时间，和浏览器 INP 分开看。图片和任务标识仅本地配对。
const pending: Partial<Record<Viewer, Opening>> = {}

export function viewerOpened(viewer: Viewer, id: string | null) {
  if (!id) delete pending[viewer]
  else pending[viewer] = { id, start: performance.now(), current: accountScope() }
}

export function viewerImageLoaded(viewer: Viewer, id: string, preview: boolean) {
  const opening = pending[viewer]
  if (!opening || opening.id !== id) return
  delete pending[viewer]
  if (!opening.current() || document.hidden) return
  trackEvent({
    event: 'viewer_image_loaded',
    properties: { viewer, preview, duration_ms: Math.round(performance.now() - opening.start) },
  })
}

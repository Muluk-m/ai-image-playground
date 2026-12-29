import { VIEWER_MODULES_META } from '../boot/constants'

/** 作品进入视口后才预取查看器代码，不执行模块，也不请求原图。 */
export function observeViewerGrid(grid: HTMLElement | null) {
  if (!grid || typeof IntersectionObserver === 'undefined') return
  const modules = document.querySelector<HTMLMetaElement>(`meta[name="${VIEWER_MODULES_META}"]`)
  if (!modules) return
  const connection = (
    navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }
  ).connection
  let idle: number | undefined
  let timer: number | undefined
  function cancel() {
    if (idle !== undefined) window.cancelIdleCallback(idle)
    if (timer !== undefined) window.clearTimeout(timer)
  }
  const preload = () => {
    if (
      !modules.isConnected ||
      document.hidden ||
      !navigator.onLine ||
      connection?.saveData ||
      ['slow-2g', '2g'].includes(connection?.effectiveType ?? '')
    )
      return
    modules.remove()
    for (const path of modules.content.split(' ')) {
      const link = document.createElement('link')
      link.rel = 'modulepreload'
      link.crossOrigin = 'anonymous'
      link.setAttribute('fetchpriority', 'low')
      link.href = path
      link.onerror = () => link.remove()
      document.head.append(link)
    }
    observer.disconnect()
  }
  const observer = new IntersectionObserver(([entry]) => {
    cancel()
    if (!entry?.isIntersecting) return
    if (window.requestIdleCallback) idle = window.requestIdleCallback(preload)
    else timer = window.setTimeout(preload, 200)
  })
  observer.observe(grid)
  return () => {
    observer.disconnect()
    cancel()
  }
}

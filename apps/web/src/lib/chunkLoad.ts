import {
  type ComponentType,
  createElement,
  type LazyExoticComponent,
  lazy,
  useEffect,
  useState,
} from 'react'
import {
  BUILD_META_NAME,
  PRELOAD_RELOAD_STORAGE_KEY,
  PRELOAD_RESOURCE_RECOVERY_STORAGE_KEY,
  RELOAD_QUERY_PARAM,
} from '../boot/constants'
import { reportClientError } from './errorReporting'

/**
 * 只认分片下载失败。Safari 的裸 `Load failed` 也用于普通 fetch，不能触发刷新。
 * 模块本身 404 时 Vite 先派发 `vite:preloadError`，启动守卫已经用掉这次刷新；
 * 首帧后缺 CSS（`Unable to preload CSS`）守卫交给应用处理，就落到这里。
 */
const CHUNK_FAILURE =
  /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|failed to load module script|unable to preload (?:css|js) for/i

export function isChunkFailure(error: unknown): boolean {
  if (error instanceof Error && error.name === 'ChunkLoadError') return true
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return CHUNK_FAILURE.test(message)
}

function replaceWithCacheBust(): void {
  const next = new URL(window.location.href)
  next.searchParams.set(RELOAD_QUERY_PARAM, String(Date.now()))
  window.location.replace(next.href)
}

/** 与启动守卫的 `retry()` 共用预算：同一份 HTML 构建只自动刷新一次，避免循环刷新。 */
export function reloadOnceForChunkFailure(): boolean {
  if (navigator.onLine === false) return false
  try {
    const htmlBuild =
      document.querySelector(`meta[name="${BUILD_META_NAME}"]`)?.getAttribute('content') ?? ''
    const spent = sessionStorage.getItem(PRELOAD_RELOAD_STORAGE_KEY)
    const spentBuild = spent?.includes('|') ? spent.slice(spent.indexOf('|') + 1) : ''
    if (spent !== null && spentBuild === htmlBuild) return false
    sessionStorage.setItem(PRELOAD_RELOAD_STORAGE_KEY, `${Date.now()}|${htmlBuild}`)
  } catch {
    return false
  }
  replaceWithCacheBust()
  return true
}

/** 用户手动点击重试：清空自动刷新与资源恢复预算并带时间戳重拉 HTML，绕过旧缓存或卡死的连接。 */
export function reloadForChunkFailure(): void {
  try {
    sessionStorage.removeItem(PRELOAD_RELOAD_STORAGE_KEY)
    sessionStorage.removeItem(PRELOAD_RESOURCE_RECOVERY_STORAGE_KEY)
  } catch {
    // 隐私模式或禁用 storage 时直接继续刷新。
  }
  replaceWithCacheBust()
}

/**
 * 空闲时预下载稍后才用的分片，点开时不用再等。省流量模式和慢网不下载；失败无妨，点开时会照常再取。
 * 返回取消函数。
 */
export function preloadWhenIdle(load: () => Promise<unknown>, delayMs = 3_000): () => void {
  const network = (
    navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }
  ).connection
  if (network?.saveData || ['slow-2g', '2g'].includes(network?.effectiveType ?? '')) return () => {}
  let idle: number | undefined
  const run = () => void load().catch(() => {})
  const timer = window.setTimeout(() => {
    if (window.requestIdleCallback) idle = window.requestIdleCallback(run)
    else run()
  }, delayMs)
  return () => {
    window.clearTimeout(timer)
    if (idle !== undefined) window.cancelIdleCallback(idle)
  }
}

/**
 * 发版后旧标签请求的分片可能已不存在：上报失败并刷新一次拿新 HTML。
 * 不对原生 `import()` 做硬超时 reject（避免弱网慢加载被判死、或用户切走路由后后台定时器强刷整页）；
 * 慢加载提示、手动无缓存刷新与卡顿上报统一挂在已挂载的 `RouteLoading` 生命周期内。
 */
function loadWithReload<T>(load: () => Promise<T>): Promise<T> {
  return Promise.resolve()
    .then(load)
    .catch((error: unknown) => {
      if (isChunkFailure(error)) {
        reportClientError('error', error, { operation: 'route.chunk', stage: 'failed' })
        if (reloadOnceForChunkFailure()) return new Promise<never>(() => {})
      }
      throw error
    })
}

export function lazyWithReload<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(() => loadWithReload(load))
}

// 首次打开时即使模块已预取，React.lazy 也会挂起，空 fallback 可多停留约 300 ms。
// 查看器由用户按需挂载，模块一到就更新。失败仍交给外层 DialogChunkBoundary。
export function lazyViewer(load: () => Promise<{ default: ComponentType }>) {
  type Result = { default: ComponentType } | { error: unknown }
  let pending: Promise<Result> | undefined
  let loaded: Result | undefined
  return function Viewer() {
    const [result, setResult] = useState(loaded)
    useEffect(() => {
      if (result) return
      pending ??= loadWithReload(load).then(
        (module) => {
          loaded = module
          return module
        },
        (error: unknown) => ({ error }),
      )
      let active = true
      void pending.then((value) => {
        if (active) setResult(value)
      })
      return () => {
        active = false
      }
    }, [result])
    if (!result) return null
    if ('error' in result) throw result.error
    return createElement(result.default)
  }
}

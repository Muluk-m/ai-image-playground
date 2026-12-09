import { type ComponentType, type LazyExoticComponent, lazy } from 'react'
import {
  BUILD_META_NAME,
  PRELOAD_RELOAD_STORAGE_KEY,
  PRELOAD_RESOURCE_RECOVERY_STORAGE_KEY,
  RELOAD_QUERY_PARAM,
} from '../boot/constants'
import { reportClientError } from './errorReporting'

/**
 * 路由分片下载超时上限。弱网或边缘节点半开连接下，浏览器原生 `import()` 可能挂起数十秒甚至更久；
 * 超时后主动转成 ChunkLoadError 触发一次无缓存刷新或落到错误边界，避免一直停在「正在打开页面…」。
 */
export const CHUNK_LOAD_TIMEOUT_MS = 15_000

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

const CHUNK_TIMEOUT_PREFIX = 'Route chunk load timed out after '

function createChunkTimeoutError(timeoutMs: number): Error {
  const error = new Error(`${CHUNK_TIMEOUT_PREFIX}${timeoutMs}ms`)
  error.name = 'ChunkLoadError'
  return error
}

function isChunkTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ChunkLoadError' &&
    error.message.startsWith(CHUNK_TIMEOUT_PREFIX)
  )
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

function withChunkTimeout<T>(load: () => Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve().then(load)
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(createChunkTimeoutError(timeoutMs))
    }, timeoutMs)
    Promise.resolve()
      .then(load)
      .then(
        (value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(value)
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(error)
        },
      )
  })
}

export interface LazyWithReloadOptions {
  timeoutMs?: number
}

/**
 * 发版后旧标签请求的分片可能已不存在，或弱网下动态 import 长时间挂起：
 * 超时/失败时上报客户端日志并尝试自动刷新一次拿新 HTML；已发起刷新时挂起，
 * 不让错误先闪出来；预算用完则把错误交给错误边界。
 */
export function lazyWithReload<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
  options?: LazyWithReloadOptions,
): LazyExoticComponent<T> {
  const timeoutMs = options?.timeoutMs ?? CHUNK_LOAD_TIMEOUT_MS
  return lazy(() =>
    withChunkTimeout(load, timeoutMs).catch((error: unknown) => {
      if (isChunkFailure(error)) {
        reportClientError('error', error, {
          operation: 'route.chunk',
          stage: isChunkTimeoutError(error) ? 'timeout' : 'failed',
        })
        if (reloadOnceForChunkFailure()) return new Promise<never>(() => {})
      }
      throw error
    }),
  )
}

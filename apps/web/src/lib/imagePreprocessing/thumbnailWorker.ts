import type { Thumbnail } from './thumbnail'

let worker: Worker | undefined
let idle: ReturnType<typeof setTimeout> | undefined
let queue = Promise.resolve()
let disabled = false

function stop() {
  clearTimeout(idle)
  worker?.terminate()
  worker = undefined
}

function releaseWhenIdle() {
  idle = setTimeout(stop, 60_000)
}

/** 与首张原图下载重叠加载脚本。失败只关闭本页优化，不影响交付。 */
export function warmThumbnailWorker() {
  if (
    worker ||
    disabled ||
    typeof Worker === 'undefined' ||
    typeof OffscreenCanvas === 'undefined' ||
    typeof createImageBitmap === 'undefined'
  )
    return
  try {
    worker = new Worker(new URL('./thumbnail.worker.ts', import.meta.url), { type: 'module' })
    worker.onerror = () => {
      disabled = true
      stop()
    }
    releaseWhenIdle()
  } catch {
    disabled = true
  }
}

// 大图只同时解码一张。Blob 可共享底层字节，原图 buffer 还要用于哈希和落盘，不能转移。
export function renderThumbnailInWorker(blob: Blob): Promise<Thumbnail | null> {
  const result = queue.then(() => {
    warmThumbnailWorker()
    const active = worker
    if (!active) return null
    clearTimeout(idle)
    return new Promise<Thumbnail | null>((resolve) => {
      const fail = () => {
        if (worker !== active) return
        clearTimeout(timer)
        disabled = true
        stop()
        resolve(null)
      }
      const timer = setTimeout(fail, 10_000)
      active.onerror = fail
      active.onmessageerror = fail
      active.onmessage = ({ data }: MessageEvent<Thumbnail | null>) => {
        if (worker !== active) return
        clearTimeout(timer)
        active.onmessage = active.onmessageerror = active.onerror = null
        releaseWhenIdle()
        resolve(data)
      }
      try {
        active.postMessage(blob)
      } catch {
        fail()
      }
    })
  })
  queue = result.then(() => {})
  return result
}

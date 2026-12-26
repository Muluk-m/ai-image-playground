import { onClientStorageScopeChange } from './authScope'
import { calculateFitSize, loadImage } from './canvasImage'
import { mediaIdentity } from './cloudMedia'
import { getDataUrlDecodedByteSize } from './imageApiShared'

const MAX_EDGE = 2048
const JPEG_QUALITY = 0.85
const PASSTHROUGH_BYTES = 256 * 1024
const MAX_COMPRESSED_CACHE_ENTRIES = 8
const MAX_COMPRESSED_CACHE_BYTES = 16 * 1024 * 1024

interface CompressedCacheEntry {
  readonly output: string
  readonly bytes: number
}

const compressedCache = new Map<string, CompressedCacheEntry>()
const compressedInFlight = new Map<string, Promise<string>>()
let compressedCacheBytes = 0
let compressedCacheGeneration = 0

function evictCompressedCache(): void {
  while (
    compressedCache.size > MAX_COMPRESSED_CACHE_ENTRIES ||
    compressedCacheBytes > MAX_COMPRESSED_CACHE_BYTES
  ) {
    const oldest = compressedCache.keys().next().value
    if (oldest === undefined) break
    const removed = compressedCache.get(oldest)
    compressedCache.delete(oldest)
    if (removed) compressedCacheBytes = Math.max(0, compressedCacheBytes - removed.bytes)
  }
}

export function clearCompressedInputImageCache(): void {
  compressedCacheGeneration += 1
  compressedCache.clear()
  compressedInFlight.clear()
  compressedCacheBytes = 0
}

onClientStorageScopeChange(clearCompressedInputImageCache)

/** 轻量内容指纹：避免在模块级缓存键里强引用完整多 MB base64 字符串。 */
export function fingerprintDataUrl(dataUrl: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  const len = dataUrl.length
  for (let i = 0; i < len; i += 1) {
    const code = dataUrl.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 = Math.imul(h2 ^ code, 0x85ebca6b)
  }
  const head = dataUrl.slice(0, 48)
  const tail = len > 48 ? dataUrl.slice(-32) : ''
  return `${len}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}:${head}:${tail}`
}

/** JPEG 是唯一保证不含 alpha 的容器，其余格式必须扫过像素才敢编码成 JPEG。 */
const OPAQUE_MIME = /^data:image\/jpe?g/i
/** 上游只认这几种；AVIF / HEIC / BMP 之类再小也要重编码，否则送出去就是「不是有效图片」。 */
const UPSTREAM_MIME = /^data:image\/(jpe?g|png|gif|webp)[;,]/i

/** 部分画布来源把 ICO / WebP 标成 PNG；仅看 data URL 头会把小图直接放行。 */
function hasMatchingImageSignature(dataUrl: string): boolean {
  // 文件头只需 24 字节；无上限的量词会在大图上先耗尽正则调用栈，事后 slice 已来不及。
  const match = /^data:image\/(jpe?g|png|gif|webp);base64,([a-z0-9+/]{16,32})/i.exec(dataUrl)
  if (!match) return false
  let header: string
  try {
    header = atob(match[2]!)
  } catch {
    return false
  }
  const mime = match[1]!.toLowerCase()
  if (mime === 'jpeg' || mime === 'jpg') return header.startsWith('\xff\xd8\xff')
  if (mime === 'png') return header.startsWith('\x89PNG\r\n\x1a\n')
  if (mime === 'gif') return header.startsWith('GIF87a') || header.startsWith('GIF89a')
  return header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP'
}

function hasAlphaPixels(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  const { data } = ctx.getImageData(0, 0, width, height)
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) return true
  }
  return false
}

/** 压缩失败一律回退原图，不因此拦掉一次提交。同一原图在会话内复用压缩结果，预热与提交共享。 */
async function compressOne(dataUrl: string): Promise<string> {
  // 按云媒体身份提交的图由服务端压缩。
  if (mediaIdentity(dataUrl)) return dataUrl
  const originalBytes = getDataUrlDecodedByteSize(dataUrl)
  const foreign = !UPSTREAM_MIME.test(dataUrl) || !hasMatchingImageSignature(dataUrl)
  if (originalBytes <= PASSTHROUGH_BYTES && !foreign) return dataUrl

  const key = fingerprintDataUrl(dataUrl)
  const hit = compressedCache.get(key)
  if (hit) {
    compressedCache.delete(key)
    compressedCache.set(key, hit)
    return hit.output
  }
  const pending = compressedInFlight.get(key)
  if (pending) return pending

  const generation = compressedCacheGeneration
  const task = (async () => {
    try {
      const image = await loadImage(dataUrl)
      const { width, height } = calculateFitSize(image.naturalWidth, image.naturalHeight, MAX_EDGE)

      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) return dataUrl
      ctx.drawImage(image, 0, 0, width, height)

      const keepAlpha =
        (foreign || !OPAQUE_MIME.test(dataUrl)) && hasAlphaPixels(ctx, width, height)
      const compressed = keepAlpha
        ? canvas.toDataURL('image/png')
        : canvas.toDataURL('image/jpeg', JPEG_QUALITY)

      const output =
        foreign || getDataUrlDecodedByteSize(compressed) < originalBytes ? compressed : dataUrl
      const outputBytes = output.length
      if (generation === compressedCacheGeneration && outputBytes <= MAX_COMPRESSED_CACHE_BYTES) {
        const previous = compressedCache.get(key)
        if (previous) compressedCacheBytes = Math.max(0, compressedCacheBytes - previous.bytes)
        compressedCache.delete(key)
        compressedCache.set(key, { output, bytes: outputBytes })
        compressedCacheBytes += outputBytes
        evictCompressedCache()
      }
      return output
    } catch {
      return dataUrl
    }
  })()
  compressedInFlight.set(key, task)
  void task.finally(() => {
    if (compressedInFlight.get(key) === task) compressedInFlight.delete(key)
  })
  return task
}

/**
 * 串行：编码本来就是同步的主线程活，并行只会把整幅位图的内存峰值乘上图片张数。
 */
export async function compressInputImageDataUrls(dataUrls: readonly string[]): Promise<string[]> {
  const compressed: string[] = []
  for (const dataUrl of dataUrls) {
    compressed.push(await compressOne(dataUrl))
  }
  return compressed
}

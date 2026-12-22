import type { InspirationItem } from '../types'
import { clampRatio } from './masonry'

const STORAGE_KEY = 'inspiration-image-ratios:v1'

interface MeasuredSize {
  width: number
  height: number
}

const memory = new Map<string, MeasuredSize>()
let storageRead = false
const stored = new Map<string, MeasuredSize>()

function readStorage(): void {
  if (storageRead || typeof localStorage === 'undefined') return
  storageRead = true
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return
    for (const [id, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue
      const width = (value as { w?: unknown }).w
      const height = (value as { h?: unknown }).h
      if (typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0) {
        stored.set(id, { width, height })
      }
    }
  } catch {
    // 容量满或被禁用时按没有缓存处理。
  }
}

function writeStorage(id: string, size: MeasuredSize): void {
  if (typeof localStorage === 'undefined') return
  readStorage()
  stored.set(id, size)
  try {
    const payload: Record<string, { w: number; h: number }> = {}
    for (const [key, value] of stored) payload[key] = { w: value.width, h: value.height }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // 写失败不影响这一次的内存比例。
  }
}

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function sizeFromParams(size: string | undefined): MeasuredSize | null {
  if (!size || size.trim().toLowerCase() === 'auto') return null
  const match = size.trim().match(/^(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)$/i)
  if (!match) return null
  const width = Number(match[1])
  const height = Number(match[2])
  if (!(width > 0) || !(height > 0)) return null
  return { width, height }
}

function manifestSize(item: InspirationItem): MeasuredSize | null {
  const width = positive(item.thumbWidth) ?? positive(item.width)
  const height = positive(item.thumbHeight) ?? positive(item.height)
  if (!width || !height) return null
  return { width, height }
}

/** 实测缓存 → manifest 宽高 → params.size（非 auto）→ 空。 */
export function dimensionsForItem(item: InspirationItem): MeasuredSize | null {
  const remembered = memory.get(item.id)
  if (remembered) return remembered
  readStorage()
  const cached = stored.get(item.id)
  if (cached) {
    memory.set(item.id, cached)
    return cached
  }
  return manifestSize(item) ?? sizeFromParams(item.params.size)
}

/** 卡片用的高/宽，已经夹在允许范围内。 */
export function ratioForItem(item: InspirationItem): number {
  const size = dimensionsForItem(item)
  if (!size) return clampRatio(3 / 4)
  return clampRatio(size.height / size.width)
}

/** 图片 onLoad 后回写。返回布局要用的夹紧比例。 */
export function rememberRatio(id: string, width: number, height: number): number {
  if (!(width > 0) || !(height > 0)) return clampRatio(3 / 4)
  const size = { width, height }
  memory.set(id, size)
  writeStorage(id, size)
  return clampRatio(height / width)
}

const ASPECT_PRESETS: ReadonlyArray<readonly [number, string]> = [
  [1, '1:1'],
  [5 / 4, '5:4'],
  [4 / 3, '4:3'],
  [3 / 2, '3:2'],
  [16 / 10, '16:10'],
  [16 / 9, '16:9'],
  [2, '2:1'],
  [2.35, '2.35:1'],
  [21 / 9, '21:9'],
  [4 / 5, '4:5'],
  [3 / 4, '3:4'],
  [2 / 3, '2:3'],
  [9 / 16, '9:16'],
]

export function aspectLabel(width: number, height: number): string | null {
  if (!(width > 0) || !(height > 0)) return null
  const ratio = width / height
  let best = ASPECT_PRESETS[0]!
  let bestDiff = Number.POSITIVE_INFINITY
  for (const preset of ASPECT_PRESETS) {
    const diff = Math.abs(preset[0] - ratio)
    if (diff < bestDiff) {
      best = preset
      bestDiff = diff
    }
  }
  if (bestDiff / best[0] <= 0.04) return best[1]
  const rounded = Math.round(ratio * 100) / 100
  return `${rounded}:1`
}

export function aspectText(item: InspirationItem): string | null {
  const size = dimensionsForItem(item)
  if (!size) return null
  return aspectLabel(size.width, size.height)
}

const CLOUDFLARE_IMAGE_HOSTS = new Set([
  'cms-r2.deepclick.com',
  'muvloom-inspiration-assets.deepclick.com',
])
const CLOUDFLARE_IMAGE_TRANSFORM = /^\/cdn-cgi\/image\/[^/]+\/(.*)$/

function unwrapCloudflareImagePath(pathname: string): string | null {
  const matched = CLOUDFLARE_IMAGE_TRANSFORM.exec(pathname)
  const path = (matched?.[1] ?? pathname).replace(/^\/+/, '')
  if (!path || path.includes('://') || path.split('/').includes('..')) return null
  return path
}

/** 已验证支持 /cdn-cgi/image 的素材域名强制输出 JPEG，避免原图过大或 format=auto 按 Accept 返回 AVIF/WebP。其他域名保持原地址。 */
export function inspirationImageUrl(url: string, width: number): string {
  if (!Number.isFinite(width) || width <= 0) return url
  try {
    const parsed = new URL(url)
    if (!CLOUDFLARE_IMAGE_HOSTS.has(parsed.hostname)) return url
    const path = unwrapCloudflareImagePath(parsed.pathname)
    if (!path) return url
    return `https://${parsed.hostname}/cdn-cgi/image/width=${Math.round(width)},quality=85,format=jpeg/${path}`
  } catch {
    return url
  }
}

/** 封面失败时直接访问素材地址，不再走 Cloudflare 缩略图变换。 */
export function inspirationCoverOriginalUrl(
  url: string,
  thumbnail: HTMLImageElement,
): string | undefined {
  try {
    const parsed = new URL(url, thumbnail.baseURI)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (parsed.username || parsed.password) return undefined
    if (
      CLOUDFLARE_IMAGE_HOSTS.has(parsed.hostname) &&
      CLOUDFLARE_IMAGE_TRANSFORM.test(parsed.pathname)
    ) {
      const path = unwrapCloudflareImagePath(parsed.pathname)
      if (!path) return undefined
      parsed.pathname = `/${path}`
    }
    // 与浏览器解析后的地址比较。片段不参与请求，签名等查询参数则必须保留。
    if (parsed.href.split('#', 1)[0] === thumbnail.src.split('#', 1)[0]) return undefined
    return parsed.href
  } catch {
    return undefined
  }
}

/** 裂图上报只用 origin+path，去掉 query/hash，避免把签名参数送进错误收集。 */
export function inspirationCoverReportSrc(src: string, baseURI?: string): string {
  try {
    const parsed = new URL(src, baseURI)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '<invalid-url>'
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return '<invalid-url>'
  }
}

export function clearRatioCache(): void {
  memory.clear()
  stored.clear()
  storageRead = false
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // ignore
  }
}

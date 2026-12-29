import { i18next, UserFacingError } from '../i18n'
import type { TaskParams, TaskRecord } from '../types'
import { compressInputImageDataUrls } from './compressInputImage'
import {
  CURRENT_THUMBNAIL_VERSION,
  createDownloadedThumbnail,
  getImage,
  getImageRow,
  getImageThumbnail,
  getStoredFreshImageThumbnail,
  storeDownloadedImage,
  storeImage,
} from './db'
import type { DownloadedImage } from './imageApiShared'
import { bytesToDataUrl } from './imageBytes'
import { compressUploadFiles } from './imageFiles'
import { removeKeyedBackgroundFromDataUrl } from './transparentImage'

// ===== Image cache =====
// 内存缓存，id → dataUrl。只保留少量最近使用图片，避免大量 4K data URL 常驻内存。

const imageCache = new Map<string, string>()
const thumbnailCache = new Map<
  string,
  { dataUrl: string; width?: number; height?: number; thumbnailVersion?: number }
>()
const thumbnailBackfillIds = new Map<string, 'visible' | 'background'>()
const thumbnailBackfillRunningIds = new Set<string>()
const thumbnailSubscribers = new Map<
  string,
  Set<(thumbnail: { dataUrl: string; width?: number; height?: number }) => void>
>()
let thumbnailBackfillScheduled = false
const MAX_IMAGE_CACHE_ENTRIES = 8
const MAX_THUMBNAIL_CACHE_ENTRIES = 80
const MAX_THUMBNAIL_BACKFILL_CONCURRENT = 4

export function deleteCachedImage(id: string): void {
  imageCache.delete(id)
}

export function deleteCachedImageAndThumbnail(id: string): void {
  imageCache.delete(id)
  thumbnailCache.delete(id)
}

export function clearImageCaches(): void {
  imageCache.clear()
  thumbnailCache.clear()
  thumbnailBackfillIds.clear()
}

export function getCachedImage(id: string): string | undefined {
  const dataUrl = imageCache.get(id)
  if (dataUrl) {
    imageCache.delete(id)
    imageCache.set(id, dataUrl)
  }
  return dataUrl
}

export function cacheImage(id: string, dataUrl: string) {
  imageCache.delete(id)
  imageCache.set(id, dataUrl)
  while (imageCache.size > MAX_IMAGE_CACHE_ENTRIES) {
    const oldestKey = imageCache.keys().next().value
    if (oldestKey == null) break
    imageCache.delete(oldestKey)
  }
}

// 预览和落盘共享同一次解码。只用下载对象作弱键，失败的批次不会留下原图或临时记录。
const preparedThumbnails = new WeakMap<
  DownloadedImage,
  ReturnType<typeof createDownloadedThumbnail>
>()

export function prepareGeneratedPreview(image: DownloadedImage) {
  const thumbnail = createDownloadedThumbnail(image)
  preparedThumbnails.set(image, thumbnail)
  return thumbnail
}

interface StoredGeneratedImagesResult {
  outputIds: string[]
  transparentOriginalImageIds?: string[]
}

/** 生成成功路径共用：二进制结果直接落盘，仅透明抠图需要原图字符串。 */
export async function storeGeneratedImages(
  images: readonly (string | DownloadedImage)[],
  task?: Pick<TaskRecord, 'transparentOutput'>,
  current?: () => boolean,
): Promise<StoredGeneratedImagesResult> {
  const outputIds: string[] = []
  const transparentOriginalImageIds: string[] = []

  for (const image of images) {
    if (current && !current()) throw new Error('account_changed')
    if (typeof image !== 'string' && !task?.transparentOutput) {
      const prepared = preparedThumbnails.get(image)
      const id = await storeDownloadedImage(image, prepared)
      const thumbnail = prepared && (await prepared)
      if (current && !current()) throw new Error('account_changed')
      if (thumbnail?.thumbnailDataUrl) {
        cacheThumbnail(id, { ...thumbnail, dataUrl: thumbnail.thumbnailDataUrl })
      }
      outputIds.push(id)
      continue
    }
    const dataUrl = typeof image === 'string' ? image : bytesToDataUrl(image.bytes, image.mime)
    let outputDataUrl = dataUrl

    if (task?.transparentOutput) {
      const originalId = await storeImage(dataUrl, 'generated')
      cacheImage(originalId, dataUrl)
      try {
        outputDataUrl = await removeKeyedBackgroundFromDataUrl(dataUrl)
        transparentOriginalImageIds.push(originalId)
      } catch (err) {
        console.warn('transparent background post-processing failed, kept the raw output', err)
        outputIds.push(originalId)
        transparentOriginalImageIds.push('')
        continue
      }
    }

    const imgId = await storeImage(outputDataUrl, 'generated')
    if (current && !current()) throw new Error('account_changed')
    cacheImage(imgId, outputDataUrl)
    outputIds.push(imgId)
  }

  return {
    outputIds,
    transparentOriginalImageIds: transparentOriginalImageIds.length
      ? transparentOriginalImageIds
      : undefined,
  }
}

export function peekImagePreview(id: string) {
  const thumbnail = thumbnailCache.get(id)
  if (!thumbnail) return null
  return { url: thumbnail.dataUrl, width: thumbnail.width, height: thumbnail.height }
}

function getCachedThumbnail(id: string) {
  const thumbnail = thumbnailCache.get(id)
  if (thumbnail?.thumbnailVersion === CURRENT_THUMBNAIL_VERSION) {
    thumbnailCache.delete(id)
    thumbnailCache.set(id, thumbnail)
    return thumbnail
  }
  if (thumbnail) {
    thumbnailCache.delete(id)
  }
  return undefined
}

export function cacheThumbnail(
  id: string,
  thumbnail: { dataUrl: string; width?: number; height?: number; thumbnailVersion?: number },
) {
  if (thumbnail.thumbnailVersion !== CURRENT_THUMBNAIL_VERSION) return
  thumbnailCache.delete(id)
  thumbnailCache.set(id, thumbnail)
  while (thumbnailCache.size > MAX_THUMBNAIL_CACHE_ENTRIES) {
    const oldestKey = thumbnailCache.keys().next().value
    if (oldestKey == null) break
    thumbnailCache.delete(oldestKey)
  }
}

export async function ensureImageCached(id: string): Promise<string | undefined> {
  const cached = getCachedImage(id)
  if (cached) return cached
  const rec = await getImage(id)
  if (rec) {
    cacheImage(id, rec.dataUrl)
    return rec.dataUrl
  }
  return undefined
}

export async function ensureImageThumbnailCached(
  id: string,
): Promise<{ dataUrl: string; width?: number; height?: number } | undefined> {
  const cached = getCachedThumbnail(id)
  if (cached) return cached

  const rec = await getStoredFreshImageThumbnail(id)
  if (!rec?.thumbnailDataUrl) {
    scheduleThumbnailBackfill([id], 'visible')
    return undefined
  }

  const thumbnail = {
    dataUrl: rec.thumbnailDataUrl,
    width: rec.width,
    height: rec.height,
    thumbnailVersion: rec.thumbnailVersion,
  }
  cacheThumbnail(id, thumbnail)
  return thumbnail
}

export function subscribeImageThumbnail(
  id: string,
  callback: (thumbnail: { dataUrl: string; width?: number; height?: number }) => void,
) {
  let subscribers = thumbnailSubscribers.get(id)
  if (!subscribers) {
    subscribers = new Set()
    thumbnailSubscribers.set(id, subscribers)
  }
  subscribers.add(callback)
  return () => {
    subscribers?.delete(callback)
    if (subscribers?.size === 0) thumbnailSubscribers.delete(id)
  }
}

/** 惰性取回素材图之后：把缩略图补出来，推给正在等它的卡片。 */
export function refreshImageThumbnail(id: string) {
  scheduleThumbnailBackfill([id], 'visible')
}

function notifyImageThumbnail(
  id: string,
  thumbnail: { dataUrl: string; width?: number; height?: number },
) {
  thumbnailSubscribers.get(id)?.forEach((callback) => callback(thumbnail))
}

export function scheduleThumbnailBackfill(
  ids: Iterable<string>,
  priority: 'visible' | 'background' = 'background',
) {
  for (const id of ids) {
    if (getCachedThumbnail(id) || thumbnailBackfillRunningIds.has(id)) continue
    const currentPriority = thumbnailBackfillIds.get(id)
    if (!currentPriority || priority === 'visible') thumbnailBackfillIds.set(id, priority)
  }
  scheduleThumbnailBackfillTick()
}

function scheduleThumbnailBackfillTick() {
  if (thumbnailBackfillScheduled || thumbnailBackfillIds.size === 0) return
  thumbnailBackfillScheduled = true

  const run = () => {
    thumbnailBackfillScheduled = false
    // The tick can outlive its page, so a rejection here has nowhere to go.
    processNextThumbnailBackfill().catch((err) => {
      console.warn('thumbnail backfill scheduling failed', err)
    })
  }

  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(run, { timeout: 2_000 })
  } else {
    globalThis.setTimeout(run, 250)
  }
}

async function processNextThumbnailBackfill() {
  if (thumbnailBackfillRunningIds.size > 0) return

  const ids = await getNextThumbnailBackfillBatch()
  for (const id of ids) startThumbnailBackfill(id)

  if (thumbnailBackfillIds.size > 0) scheduleThumbnailBackfillTick()
}

async function getNextThumbnailBackfillBatch() {
  const candidates = getOrderedThumbnailBackfillIds().slice(0, MAX_THUMBNAIL_BACKFILL_CONCURRENT)
  if (candidates.length === 0) return []

  const sizes = await Promise.all(
    candidates.map(async (id) => {
      const image = await getImageRow(id)
      return { width: image?.width, height: image?.height }
    }),
  )
  const concurrency = getThumbnailConcurrencyForBatch(sizes)
  const selected = candidates.slice(0, concurrency)
  for (const id of selected) thumbnailBackfillIds.delete(id)
  return selected
}

function getOrderedThumbnailBackfillIds() {
  const visible: string[] = []
  const background: string[] = []
  for (const [id, priority] of thumbnailBackfillIds) {
    if (priority === 'visible') visible.push(id)
    else background.push(id)
  }
  return [...visible, ...background]
}

function getThumbnailConcurrencyForBatch(sizes: Array<{ width?: number; height?: number }>) {
  let maxMegapixels = 0
  for (const { width, height } of sizes) {
    if (!width || !height) return 1
    maxMegapixels = Math.max(maxMegapixels, (width * height) / 1_000_000)
  }
  const megapixels = maxMegapixels
  if (megapixels >= 8) return 1
  if (megapixels >= 4) return 2
  if (megapixels >= 2) return 3
  return 4
}

function startThumbnailBackfill(id: string) {
  thumbnailBackfillRunningIds.add(id)

  void (async () => {
    if (getCachedThumbnail(id)) return

    const thumbnail = await getImageThumbnail(id)
    if (thumbnail?.thumbnailDataUrl) {
      cacheThumbnail(id, {
        dataUrl: thumbnail.thumbnailDataUrl,
        width: thumbnail.width,
        height: thumbnail.height,
        thumbnailVersion: thumbnail.thumbnailVersion,
      })
      notifyImageThumbnail(id, {
        dataUrl: thumbnail.thumbnailDataUrl,
        width: thumbnail.width,
        height: thumbnail.height,
      })
    }
  })()
    .catch(() => {
      // Keep thumbnail generation best-effort; cards remain on placeholders if it fails.
    })
    .finally(() => {
      thumbnailBackfillRunningIds.delete(id)
      scheduleThumbnailBackfillTick()
    })
}

function hasActualParams(params: Partial<TaskParams> | undefined): params is Partial<TaskParams> {
  return Boolean(params && Object.keys(params).length > 0)
}

export function mapActualParamsByImage(
  outputIds: string[],
  paramsList: Array<Partial<TaskParams> | undefined> | undefined,
) {
  const mapped = paramsList?.reduce<Record<string, Partial<TaskParams>>>((acc, params, index) => {
    const imgId = outputIds[index]
    if (imgId && hasActualParams(params)) acc[imgId] = params
    return acc
  }, {})
  return mapped && Object.keys(mapped).length > 0 ? mapped : undefined
}

/** `compress` 只给素材开——素材图长期躺在 IndexedDB 里；参考图在提交时由 api.ts 统一压。 */
export async function storeImageFromFile(
  file: File,
  options: { compress?: boolean } = {},
): Promise<{ id: string; dataUrl: string }> {
  const [fitted] = await compressUploadFiles([file])
  const raw = await fileToDataUrl(fitted ?? file)
  const dataUrl = options.compress ? ((await compressInputImageDataUrls([raw]))[0] ?? raw) : raw
  const id = await storeImage(dataUrl, 'upload')
  cacheImage(id, dataUrl)
  return { id, dataUrl }
}

/** 把一张图片存进 image store —— 支持 data/blob/http URL */
export async function storeImageFromUrl(
  src: string,
  fetcher: (input: string) => Promise<Response> = fetch,
): Promise<{ id: string; dataUrl: string }> {
  const res = await fetcher(src)
  const blob = await res.blob()
  if (!blob.type.startsWith('image/'))
    throw new UserFacingError(i18next.t('error.notAnImage', { ns: 'store' }))
  const dataUrl = await blobToDataUrl(blob)
  const id = await storeImage(dataUrl, 'upload')
  cacheImage(id, dataUrl)
  return { id, dataUrl }
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}

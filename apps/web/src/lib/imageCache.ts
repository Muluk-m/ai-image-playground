import { i18next, UserFacingError } from '../i18n'
import type { StoredImageThumbnail, TaskParams, TaskRecord } from '../types'
import { accountScope } from './authScope'
import { compressInputImageDataUrls } from './compressInputImage'
import {
  backfillImageThumbnail,
  CURRENT_THUMBNAIL_VERSION,
  createDownloadedThumbnail,
  getImage,
  getImageRow,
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
const visibleThumbnails = new Set<string>()
const backgroundThumbnails = new Set<string>()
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
  visibleThumbnails.clear()
  backgroundThumbnails.clear()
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
    if (priority === 'visible') {
      backgroundThumbnails.delete(id)
      visibleThumbnails.add(id)
    } else if (!visibleThumbnails.has(id)) {
      backgroundThumbnails.add(id)
    }
  }
  scheduleThumbnailBackfillTick()
}

function scheduleThumbnailBackfillTick() {
  if (thumbnailBackfillScheduled || (!visibleThumbnails.size && !backgroundThumbnails.size)) return
  thumbnailBackfillScheduled = true

  const run = () => {
    void processNextThumbnailBackfill().finally(() => {
      thumbnailBackfillRunningIds.clear()
      thumbnailBackfillScheduled = false
      scheduleThumbnailBackfillTick()
    })
  }

  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(run, { timeout: 2_000 })
  } else {
    globalThis.setTimeout(run, 250)
  }
}

async function processNextThumbnailBackfill() {
  const current = accountScope()
  const running: Promise<void>[] = []
  let limit = MAX_THUMBNAIL_BACKFILL_CONCURRENT
  for (let count = 0; count < MAX_THUMBNAIL_BACKFILL_CONCURRENT; count++) {
    const queue = visibleThumbnails.size ? visibleThumbnails : backgroundThumbnails
    const id = queue.values().next().value
    if (id === undefined || !current()) break
    queue.delete(id)
    if (getCachedThumbnail(id)) continue
    thumbnailBackfillRunningIds.add(id)
    try {
      // 排队期间可能已经补好。逐张读，遇到大图就停，不预读后面几张原图。
      const stored = await getStoredFreshImageThumbnail(id)
      if (!current()) break
      if (stored) {
        publishThumbnail(stored)
        continue
      }
      const image = await getImageRow(id)
      if (!current()) break
      if (!image) continue
      limit = Math.min(limit, thumbnailConcurrency(image))
      if (running.length >= limit) {
        await Promise.all(running)
        if (!current()) break
        running.length = 0
      }
      running.push(
        backfillImageThumbnail(image)
          .then((thumbnail) => {
            if (thumbnail && current()) publishThumbnail(thumbnail)
          })
          .catch(() => {
            // 写入失败时允许下次预览再补。
          }),
      )
    } catch {
      // 单张读取失败不影响同批其他卡片。
      continue
    }
    if (running.length >= limit) break
  }
  await Promise.all(running)
}

function thumbnailConcurrency({ width, height }: { width?: number; height?: number }) {
  if (!width || !height) return 1
  const megapixels = (width * height) / 1_000_000
  if (megapixels >= 8) return 1
  if (megapixels >= 4) return 2
  if (megapixels >= 2) return 3
  return 4
}

function publishThumbnail(thumbnail: StoredImageThumbnail) {
  const { id, thumbnailDataUrl: dataUrl, width, height, thumbnailVersion } = thumbnail
  cacheThumbnail(id, { dataUrl, width, height, thumbnailVersion })
  notifyImageThumbnail(id, { dataUrl, width, height })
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

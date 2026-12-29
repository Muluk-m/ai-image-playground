import { storyboardShotLabel } from '@image-playground/shared'
import type { AssetRecord, LookRecord, Tombstone } from '../features/library/types'
import type { VideoTask } from '../features/video/types'
import { i18next, UserFacingError } from '../i18n'
import type { StoredImage, StoredImageThumbnail, TaskRecord } from '../types'
import { accountScope, scopedStorageName } from './authScope'
import type { DownloadedImage } from './imageApiShared'
import { bytesToDataUrl } from './imageBytes'
import {
  THUMBNAIL_QUALITY,
  THUMBNAIL_VERSION,
  type Thumbnail,
  thumbnailSize,
} from './imagePreprocessing/thumbnail'
import { renderThumbnailInWorker } from './imagePreprocessing/thumbnailWorker'
import type { LegacyProductJob, LegacyStoryboardRecord } from './legacyProductHistory'
import type { PlatformGenerationRow } from './platformGenerations'

/** 匿名 scope 下的 DB 名，其它 scope 由 scopedStorageName 派生。 */
export const BASE_DB_NAME = 'image-playground'
const DB_VERSION = 15
const STORE_TASKS = 'tasks'
const STORE_IMAGES = 'images'
const STORE_THUMBNAILS = 'thumbnails'
export const STORE_ASSETS = 'assets'
export const STORE_TEMPLATES = 'templates'
export const STORE_LOOKS = 'looks'
export const STORE_REMIX_SETS = 'remix_sets'
export const STORE_BGSWAP_JOBS = 'bgswap_jobs'
export const STORE_VIDEO_TASKS = 'video_tasks'
export const STORE_STORYBOARDS = 'storyboards'
export const STORE_MEDIA = 'media'
export const STORE_ATTACHMENT_SOURCES = 'attachment_sources'
export const STORE_ATTACHMENT_METADATA = 'attachment_metadata'
export const STORE_ATTACHMENT_OWNERS = 'attachment_owners'
export const STORE_PLATFORM_GENERATIONS = 'platform_generations'
export const DB_STORE_NAMES = [
  STORE_TASKS,
  STORE_IMAGES,
  STORE_THUMBNAILS,
  STORE_ASSETS,
  STORE_TEMPLATES,
  STORE_REMIX_SETS,
  STORE_BGSWAP_JOBS,
  STORE_VIDEO_TASKS,
  STORE_STORYBOARDS,
  STORE_MEDIA,
  STORE_ATTACHMENT_SOURCES,
  STORE_ATTACHMENT_METADATA,
  STORE_ATTACHMENT_OWNERS,
  STORE_PLATFORM_GENERATIONS,
  STORE_LOOKS,
] as const
export type DbStoreName = (typeof DB_STORE_NAMES)[number]

export const CURRENT_THUMBNAIL_VERSION = THUMBNAIL_VERSION

export function openNamedDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION)
    req.onupgradeneeded = (e) => {
      const request = e.target as IDBOpenDBRequest
      const db = request.result
      for (const storeName of DB_STORE_NAMES) {
        if (!db.objectStoreNames.contains(storeName)) {
          const store = db.createObjectStore(storeName, { keyPath: 'id' })
          // 云媒体缓存按最久未用逐出，得有这条索引才不用把整库读出来排序。
          if (storeName === STORE_MEDIA) store.createIndex('lastUsedAt', 'lastUsedAt')
        }
      }
      if (e.oldVersion < 8 && request.transaction) backfillTemplateUpdatedAt(request.transaction)
      if (e.oldVersion < 11 && request.transaction) upgradeStoryboards(request.transaction)
      if (e.oldVersion < 13 && request.transaction) dropMirroredTasks(request.transaction)
      if (e.oldVersion < 14 && request.transaction) upgradeAssets(request.transaction)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** v8：模板记录新增 updatedAt，旧记录取 createdAt。素材的这一步并进 `upgradeAssets`。 */
function backfillTemplateUpdatedAt(tx: IDBTransaction): void {
  const cursorRequest = tx.objectStore(STORE_TEMPLATES).openCursor()
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result
    if (!cursor) return
    const record = cursor.value as { createdAt?: number; updatedAt?: number }
    if (record.updatedAt === undefined) {
      cursor.update({ ...record, updatedAt: record.createdAt ?? Date.now() })
    }
    cursor.continue()
  }
}

/**
 * 素材记录的历次改形，共用一趟游标：两趟并行游标读的是同一条旧记录，后写的那趟会整条盖掉
 * 前一趟的结果。每一步认形状不认版本号，所以补过的记录会跳过。
 * v8 补 `updatedAt`；v14 把「一张图的名字」迁成「同一主体的一组视角」，旧记录成一张视角。
 */
function upgradeAssets(tx: IDBTransaction): void {
  const cursorRequest = tx.objectStore(STORE_ASSETS).openCursor()
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result
    if (!cursor) return
    let record = cursor.value as {
      createdAt?: number
      updatedAt?: number
      imageId?: string
      views?: unknown
      deletedAt?: number
    }
    let changed = false
    if (record.updatedAt === undefined) {
      record = { ...record, updatedAt: record.createdAt ?? Date.now() }
      changed = true
    }
    // 墓碑只有 id 与时间戳，没有视角可迁；实体记录一律带上 `views`，读路径不必再判它在不在。
    if (record.deletedAt === undefined && record.views === undefined) {
      const { imageId, ...rest } = record
      const views = imageId ? [{ imageId, label: 'none', source: 'upload' }] : []
      record = { ...rest, views }
      changed = true
    }
    if (changed) cursor.update(record)
    cursor.continue()
  }
}

/**
 * v13：平台记录不再当本机任务存。
 *
 * 它们是平台状态的投影，权威在平台，现在由 `platform_generations` 这份可整体替换的缓存承载；
 * 留在 `tasks` 里的旧镜像会变成平台删掉也删不掉的幽灵卡，直接清掉，下一次读列表即重新出现。
 */
function dropMirroredTasks(tx: IDBTransaction): void {
  const cursorRequest = tx.objectStore(STORE_TASKS).openCursor()
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result
    if (!cursor) return
    if ((cursor.value as TaskRecord).remoteOnly) cursor.delete()
    cursor.continue()
  }
}

/** v10 之前的分镜：一镜一条视频，没有时间轴，也没有整条视频的提示词。 */
interface LegacyStoryboard {
  summary: string
  videoPrompt?: string
  shots: { no: number; description: string; camera: string; seconds: number }[]
}

type StoredStoryboard = LegacyStoryboard & {
  referenceImageId?: string | null
  referenceImageIds?: string[]
}

/**
 * 分镜记录的历次改形。它们必须共用一趟游标：两趟并行游标读的是同一条旧记录，
 * 后写的那趟会把前一趟的结果整条盖掉。每一步认形状不认版本号，所以补过的记录会跳过。
 */
function upgradeStoryboards(tx: IDBTransaction): void {
  const cursorRequest = tx.objectStore(STORE_STORYBOARDS).openCursor()
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result
    if (!cursor) return
    let record = cursor.value as StoredStoryboard
    let changed = false
    if (record.videoPrompt === undefined) {
      record = timedStoryboard(record)
      changed = true
    }
    if (record.referenceImageIds === undefined) {
      const { referenceImageId, ...rest } = record
      record = { ...rest, referenceImageIds: referenceImageId ? [referenceImageId] : [] }
      changed = true
    }
    if (changed) cursor.update(record)
    cursor.continue()
  }
}

function timedStoryboard(record: LegacyStoryboard) {
  let startSeconds = 0
  const shots = record.shots.map((shot) => {
    const timed = { ...shot, startSeconds }
    startSeconds += shot.seconds
    return timed
  })
  return {
    ...record,
    totalSeconds: startSeconds,
    videoPrompt: [
      record.summary,
      ...shots.map(
        (shot) => `${storyboardShotLabel(shot.no, shot)}：${shot.description}，${shot.camera}`,
      ),
    ].join('\n'),
    shotImagesRequested: true,
    videoTaskId: null,
    shots,
  }
}

function openDB(): Promise<IDBDatabase> {
  return openNamedDb(scopedStorageName(BASE_DB_NAME))
}

export function dbTransaction<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode)
        const store = tx.objectStore(storeName)
        const req = fn(store)
        let result: T
        req.onsuccess = () => {
          result = req.result
        }
        req.onerror = () => reject(req.error)
        tx.oncomplete = () => resolve(result)
        tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('storage_transaction_aborted'))
      }),
  )
}

// ===== Tasks =====

export function getAllTasks(): Promise<TaskRecord[]> {
  return dbTransaction(STORE_TASKS, 'readonly', (s) => s.getAll())
}

export function putTask(task: TaskRecord): Promise<IDBValidKey> {
  return dbTransaction(STORE_TASKS, 'readwrite', (s) => s.put(task))
}

export function deleteTask(id: string): Promise<undefined> {
  return dbTransaction(STORE_TASKS, 'readwrite', (s) => s.delete(id))
}

export function clearTasks(): Promise<undefined> {
  return dbTransaction(STORE_TASKS, 'readwrite', (s) => s.clear())
}

// ===== 云媒体缓存 =====

/**
 * 平台像素的本机副本。媒体身份是不可变的，所以这里不做失效，只按「最久未用」腾地方；
 * 命中就不必回源——本机生成读 IndexedDB 是瞬时的，云端生成没有理由慢一个数量级。
 *
 * 存字节而不是 `Blob`：结构化克隆跨实现地还原 `Blob` 并不可靠，字节加类型是无歧义的那一份。
 */
export interface CachedMedia {
  /** `<mediaId>:<variant>` */
  id: string
  data: ArrayBuffer
  contentType: string
  bytes: number
  lastUsedAt: number
}

export async function getCachedMedia(id: string): Promise<CachedMedia | undefined> {
  const cached = await dbTransaction<CachedMedia | undefined>(STORE_MEDIA, 'readonly', (s) =>
    s.get(id),
  )
  if (cached)
    // Recency is best effort: WebKit (e.g. WeChat on iOS) may abort this write after the read
    // already succeeded, and the cached bytes are still valid.
    dbTransaction(STORE_MEDIA, 'readwrite', (s) =>
      s.put({ ...cached, lastUsedAt: Date.now() }),
    ).catch(() => {})
  return cached
}

export function putCachedMedia(media: CachedMedia): Promise<IDBValidKey> {
  return dbTransaction(STORE_MEDIA, 'readwrite', (s) => s.put(media))
}

/** 把缓存压到 `budget` 字节以内，先删最久没用过的。返回留下的字节数。 */
export async function pruneCachedMedia(budget: number): Promise<number> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MEDIA, 'readwrite')
    const store = tx.objectStore(STORE_MEDIA)
    const rows: Pick<CachedMedia, 'id' | 'bytes' | 'lastUsedAt'>[] = []
    let total = 0
    // 逐条走游标、只留元数据：`getAll` 会把几百 MB 像素一次读进内存。
    const cursorRequest = store.openCursor()
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result
      if (cursor) {
        const { id, bytes, lastUsedAt } = cursor.value as CachedMedia
        rows.push({ id, bytes, lastUsedAt })
        total += bytes
        cursor.continue()
        return
      }
      rows.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      for (const row of rows) {
        if (total <= budget) break
        store.delete(row.id)
        total -= row.bytes
      }
    }
    tx.oncomplete = () => resolve(total)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

// ===== 平台记录缓存 =====

export function getCachedGenerations(): Promise<PlatformGenerationRow[]> {
  return dbTransaction(STORE_PLATFORM_GENERATIONS, 'readonly', (s) => s.getAll())
}

export function putCachedGeneration(row: PlatformGenerationRow): Promise<IDBValidKey> {
  return dbTransaction(STORE_PLATFORM_GENERATIONS, 'readwrite', (s) => s.put(row))
}

export function deleteCachedGeneration(id: string): Promise<undefined> {
  return dbTransaction(STORE_PLATFORM_GENERATIONS, 'readwrite', (s) => s.delete(id))
}

// ===== Images =====

// IndexedDB 结构化克隆会保留整个底层缓冲区。只持久化有效字节，展示时再构造 Blob。
type ImageRow = StoredImage | (Omit<StoredImage, 'dataUrl'> & DownloadedImage)

export function getImageRow(id: string): Promise<ImageRow | undefined> {
  return dbTransaction(STORE_IMAGES, 'readonly', (s) => s.get(id))
}

function asStoredImage(row: ImageRow): StoredImage {
  if ('dataUrl' in row) return row
  const { bytes, mime, ...metadata } = row
  return { ...metadata, dataUrl: bytesToDataUrl(bytes, mime) }
}

export function imageSourceOf(row: ImageRow): string | Blob {
  return 'dataUrl' in row ? row.dataUrl : new Blob([row.bytes], { type: row.mime })
}

export async function getImage(id: string): Promise<StoredImage | undefined> {
  const row = await getImageRow(id)
  return row && asStoredImage(row)
}

export function getStoredImageThumbnail(id: string): Promise<StoredImageThumbnail | undefined> {
  return dbTransaction(STORE_THUMBNAILS, 'readonly', (s) => s.get(id))
}

export async function getStoredFreshImageThumbnail(
  id: string,
): Promise<StoredImageThumbnail | undefined> {
  const thumbnail = await getStoredImageThumbnail(id)
  return thumbnail?.thumbnailVersion === THUMBNAIL_VERSION ? thumbnail : undefined
}

export function putImageThumbnail(thumbnail: StoredImageThumbnail): Promise<IDBValidKey> {
  return dbTransaction(STORE_THUMBNAILS, 'readwrite', (s) => s.put(thumbnail))
}

export async function getImageThumbnail(id: string): Promise<StoredImageThumbnail | undefined> {
  const existingThumbnail = await getStoredImageThumbnail(id)
  if (existingThumbnail?.thumbnailVersion === THUMBNAIL_VERSION) {
    const image = await getImageRow(id)
    if (
      image &&
      (!image.width || !image.height) &&
      existingThumbnail.width &&
      existingThumbnail.height
    ) {
      await putImage({ ...image, width: existingThumbnail.width, height: existingThumbnail.height })
    }
    return existingThumbnail
  }

  const image = await getImageRow(id)
  return image && backfillImageThumbnail(image)
}

/** 调度器已经为限制解码并发读出了原图，直接用这份快照补图。 */
export async function backfillImageThumbnail(
  image: ImageRow,
): Promise<StoredImageThumbnail | undefined> {
  const current = accountScope()
  const { id } = image
  const legacyImage = image as StoredImage & Partial<StoredImageThumbnail>
  if (legacyImage.thumbnailDataUrl && legacyImage.thumbnailVersion === THUMBNAIL_VERSION) {
    const thumbnail: StoredImageThumbnail = {
      id,
      thumbnailDataUrl: legacyImage.thumbnailDataUrl,
      width: legacyImage.width,
      height: legacyImage.height,
      thumbnailVersion: THUMBNAIL_VERSION,
    }
    await putImageThumbnail(thumbnail)
    return thumbnail
  }

  const metadata = await safeCreateImageThumbnail(imageSourceOf(image))
  if (!metadata.thumbnailDataUrl || !current()) return undefined
  const thumbnail: StoredImageThumbnail = {
    id,
    thumbnailDataUrl: metadata.thumbnailDataUrl,
    width: metadata.width,
    height: metadata.height,
    thumbnailVersion: THUMBNAIL_VERSION,
  }
  await putImageThumbnail(thumbnail)
  if (
    current() &&
    metadata.width &&
    metadata.height &&
    (image.width !== metadata.width || image.height !== metadata.height)
  ) {
    await putImage({ ...image, width: metadata.width, height: metadata.height })
  }
  return thumbnail
}

/** 只问在不在，不把整张图读出来。 */
export function hasImage(id: string): Promise<boolean> {
  return dbTransaction<IDBValidKey | undefined>(STORE_IMAGES, 'readonly', (s) => s.getKey(id)).then(
    Boolean,
  )
}

export async function getAllImages(): Promise<StoredImage[]> {
  const rows = await dbTransaction<ImageRow[]>(STORE_IMAGES, 'readonly', (s) => s.getAll())
  return rows.map(asStoredImage)
}

export function getAllImageIds(): Promise<string[]> {
  return dbTransaction(STORE_IMAGES, 'readonly', (s) => s.getAllKeys()).then((keys) =>
    keys.map(String),
  )
}

/** 图片由各功能的持久化记录共同持有，不能只凭生成历史判成孤立图片。只读元数据，不读图片本体。 */
export async function getReferencedImageIds(tasks: readonly TaskRecord[]): Promise<Set<string>> {
  const [assets, looks, jobs, videos, storyboards] = await Promise.all([
    dbTransaction<Array<AssetRecord | Tombstone>>(STORE_ASSETS, 'readonly', (s) => s.getAll()),
    dbTransaction<Array<LookRecord | Tombstone>>(STORE_LOOKS, 'readonly', (s) => s.getAll()),
    dbTransaction<LegacyProductJob[]>(STORE_BGSWAP_JOBS, 'readonly', (s) => s.getAll()),
    dbTransaction<VideoTask[]>(STORE_VIDEO_TASKS, 'readonly', (s) => s.getAll()),
    dbTransaction<LegacyStoryboardRecord[]>(STORE_STORYBOARDS, 'readonly', (s) => s.getAll()),
  ])
  const ids = new Set<string>()
  const add = (id: string | null | undefined) => {
    if (id) ids.add(id)
  }
  for (const task of tasks) {
    for (const id of task.inputImageIds || []) add(id)
    add(task.maskImageId)
    add(task.maskTargetImageId)
    for (const id of task.outputImages || []) add(id)
    for (const id of task.transparentOriginalImages || []) add(id)
  }
  for (const asset of assets) {
    if ('deletedAt' in asset) continue
    for (const view of asset.views) add(view.imageId)
  }
  for (const look of looks) {
    if ('deletedAt' in look) continue
    for (const imageId of look.referenceImageIds) add(imageId)
    add(look.coverImageId)
  }
  for (const job of jobs) {
    for (const image of job.images) {
      add(image.imageId)
      const matte = image.sourceMatte
      add(matte?.previewImageId)
      if (matte && matte.status !== 'failed') {
        add(matte.alphaImageId)
        add(matte.targetImageId)
      }
      for (const version of image.versions) {
        add(version.maskImageId)
        add(version.maskTargetImageId)
        add(version.mattePreviewImageId)
        if (version.workflow) {
          add(version.workflow.sourceImageId)
          for (const id of version.workflow.inputImageIds) add(id)
        }
      }
    }
  }
  for (const video of videos) {
    add(video.firstFrameImageId)
    add(video.lastFrameImageId)
  }
  for (const storyboard of storyboards) {
    for (const imageId of storyboard.referenceImageIds) add(imageId)
    for (const shot of storyboard.shots) add(shot.imageId)
  }
  return ids
}

export function putImage(image: ImageRow): Promise<IDBValidKey> {
  if ('bytes' in image && image.bytes.byteLength !== image.bytes.buffer.byteLength) {
    image = { ...image, bytes: image.bytes.slice() }
  }
  return dbTransaction(STORE_IMAGES, 'readwrite', (s) => s.put(image))
}

export function deleteImage(id: string): Promise<undefined> {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_IMAGES, STORE_THUMBNAILS], 'readwrite')
        tx.objectStore(STORE_IMAGES).delete(id)
        tx.objectStore(STORE_THUMBNAILS).delete(id)
        tx.oncomplete = () => resolve(undefined)
        tx.onerror = () => reject(tx.error)
      }),
  )
}

export function clearImages(): Promise<undefined> {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_IMAGES, STORE_THUMBNAILS], 'readwrite')
        tx.objectStore(STORE_IMAGES).clear()
        tx.objectStore(STORE_THUMBNAILS).clear()
        tx.oncomplete = () => resolve(undefined)
        tx.onerror = () => reject(tx.error)
      }),
  )
}

// ===== Image hashing & dedup =====

export async function hashDataUrl(dataUrl: string): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    return hashDataUrlFallback(dataUrl)
  }

  return hashBytes(new TextEncoder().encode(dataUrl))
}

async function hashBytes(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function hashDataUrlFallback(dataUrl: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193

  for (let i = 0; i < dataUrl.length; i++) {
    const code = dataUrl.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code
    h2 = Math.imul(h2, 0x27d4eb2d)
  }

  return `fallback-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * 存储图片，若已存在（按 hash 去重）则跳过。
 * 返回 image id。
 */
export async function storeImage(
  dataUrl: string,
  source: NonNullable<StoredImage['source']> = 'upload',
): Promise<string> {
  return persistImage({ dataUrl }, source)
}

export function createDownloadedThumbnail(image: DownloadedImage) {
  return safeCreateImageThumbnail(image)
}

export function storeDownloadedImage(
  image: DownloadedImage,
  thumbnail?: ReturnType<typeof createDownloadedThumbnail>,
): Promise<string> {
  const payload = globalThis.crypto?.subtle
    ? image
    : { dataUrl: bytesToDataUrl(image.bytes, image.mime) }
  return persistImage(payload, 'generated', thumbnail)
}

async function persistImage(
  payload: { dataUrl: string } | DownloadedImage,
  source: NonNullable<StoredImage['source']>,
  prepared?: ReturnType<typeof createDownloadedThumbnail>,
): Promise<string> {
  const current = accountScope()
  const ensureCurrent = () => {
    if (!current()) throw new Error('account_changed')
  }
  const id =
    'dataUrl' in payload ? await hashDataUrl(payload.dataUrl) : await hashBytes(payload.bytes)
  ensureCurrent()
  const existing = await getImageRow(id)
  ensureCurrent()
  if (existing && (await getStoredImageThumbnail(id))?.thumbnailVersion === THUMBNAIL_VERSION) {
    ensureCurrent()
    return id
  }
  ensureCurrent()
  const row: ImageRow = existing ?? { id, ...payload, createdAt: Date.now(), source }
  const thumbnail = await (prepared ?? safeCreateImageThumbnail(imageSourceOf(row)))
  ensureCurrent()
  const { width, height, thumbnailDataUrl } = thumbnail
  if (!existing || (width && height && (existing.width !== width || existing.height !== height))) {
    await putImage({ ...row, width, height })
  }
  if (thumbnailDataUrl) {
    ensureCurrent()
    await putImageThumbnail({
      id,
      thumbnailDataUrl,
      width,
      height,
      thumbnailVersion: THUMBNAIL_VERSION,
    })
  }
  ensureCurrent()
  return id
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new UserFacingError(i18next.t('image.loadFailed', { ns: 'lib' })))
    image.src = dataUrl
  })
}

export async function createImageThumbnail(
  dataUrl: string,
): Promise<Omit<StoredImageThumbnail, 'id'>> {
  const image = await loadImage(dataUrl)
  const width = image.naturalWidth
  const height = image.naturalHeight
  if (width <= 0 || height <= 0)
    throw new UserFacingError(i18next.t('image.invalidSize', { ns: 'lib' }))

  const size = thumbnailSize(width, height)
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new UserFacingError(i18next.t('canvas.unsupported', { ns: 'lib' }))
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)

  return {
    thumbnailDataUrl: canvas.toDataURL('image/webp', THUMBNAIL_QUALITY),
    width,
    height,
    thumbnailVersion: THUMBNAIL_VERSION,
  }
}

async function safeCreateImageThumbnail(
  source: string | Blob | DownloadedImage,
): Promise<Partial<Thumbnail> & { worker?: boolean }> {
  let url: string | undefined
  try {
    if (typeof source === 'string') return await createImageThumbnail(source)
    const blob = source instanceof Blob ? source : new Blob([source.bytes], { type: source.mime })
    const thumbnail = await renderThumbnailInWorker(blob)
    if (thumbnail) return { ...thumbnail, worker: true }
    url = URL.createObjectURL(blob)
    return await createImageThumbnail(url)
  } catch {
    return {}
  } finally {
    if (url) URL.revokeObjectURL(url)
  }
}

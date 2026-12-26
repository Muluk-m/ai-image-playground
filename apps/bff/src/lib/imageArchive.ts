import type {
  PersistedSubmitRequest,
  PersistedVideoRequest,
  PreArchivedInputImage,
  QueueProvider,
  StoredImageRef,
  SubmitRequest,
  VideoRequest,
} from '@image-playground/shared'
import { config } from '../config'
import { MaskedOutputError } from '../modules/agent/contracts'
import { isCapabilityEnabled } from './capabilities'
import { durableMediaStore } from './durableMediaStore'
import { log } from './logger'
import { type ObjectStore, objectStore, readObjectWithinLimit } from './objectStore'
import { isAbortError } from './queueProvider'
import { SafeFetchError } from './safeFetch'
import { sanitizeSvg } from './svg-sanitize'

export type OutputTransform = (bytes: Uint8Array) => Promise<{
  bytes: Uint8Array
  mime: string
  inspection: Record<string, number>
}>

export type HydratedVideoRequest = VideoRequest & { source_video?: string }
export type HydratedSubmitRequest = Omit<SubmitRequest, 'video'> & {
  video?: HydratedVideoRequest
}

const STORAGE_WRITE_ATTEMPTS = 3
const STORAGE_RETRY_DELAYS_MS = [50, 150] as const

export class ObjectStorageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ObjectStorageError'
  }
}

/**
 * 旧匿名任务沿用模型重试策略；云端任务已有归档凭据，只重试下载原结果。
 */
export class SourceImageFetchError extends ObjectStorageError {
  readonly retryable = true

  constructor(detail: string, options?: ErrorOptions) {
    super(`Object storage output archive failed: ${detail}`, options)
    this.name = 'SourceImageFetchError'
  }
}

/** 输入原件转存发生在调用上游之前，重试不会重复生成；只有媒体本身不合格时不重试。 */
export class InputPreservationError extends ObjectStorageError {
  constructor(
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super('Object storage input preservation failed', options)
    this.name = 'InputPreservationError'
  }
}

export function isStoredImageRef(value: unknown): value is StoredImageRef {
  if (!value || typeof value !== 'object') return false
  const ref = value as Partial<StoredImageRef>
  return typeof ref.object === 'string' && ref.object.length > 0 && typeof ref.mime === 'string'
}

/** 同一条任务的几张输入同时读写的上限：省掉逐张往返，又不让一条多图任务占满带宽和内存。 */
const INPUT_IMAGE_CONCURRENCY = 3

/** 按原顺序交回；有一张失败就抛出，但等在途的都收尾，调用方随后的前缀清理才删得干净。 */
async function mapInputImages<T, R>(
  items: readonly T[],
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  const failures: unknown[] = []
  let next = 0
  const lane = async () => {
    while (next < items.length && failures.length === 0) {
      const index = next++
      try {
        results[index] = await work(items[index]!, index)
      } catch (error) {
        failures.push(error)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(INPUT_IMAGE_CONCURRENCY, items.length) }, lane))
  if (failures.length > 0) throw failures[0]
  return results
}

/**
 * 长期存储没有 bucket lifecycle，而输入先于任务行写入：每批输入带一个标记，
 * `purgeAbandonedTaskInputs` 靠它找回提交失败、清理失败或进程中断留下的图片。
 */
export const PENDING_INPUTS_ROOT = 'pending-inputs/'
const pendingInputsKey = (taskId: string) => `${PENDING_INPUTS_ROOT}${taskId}`

/**
 * 提交时把输入原件写进对象存储，请求里换成引用。
 * `durable`：直接写进长期存储，执行器就不必在调模型之前再复制一遍。
 * `preArchivedInputs`：已就绪且通过归属与体积校验的 `durable` 云媒体引用，直接透传不再重复上传。
 */
export async function archiveInputImages(
  taskId: string,
  request: SubmitRequest,
  options: {
    durable?: boolean
    preArchivedInputs?: ReadonlyMap<number, PreArchivedInputImage>
  } = {},
): Promise<PersistedSubmitRequest> {
  const archived = { ...request } as PersistedSubmitRequest
  const inputs = request.input_images ?? []
  const sources = request.mask ? [...inputs, request.mask] : inputs
  if (sources.length === 0) return archived

  const preArchived = options.preArchivedInputs
  const refs = new Array<StoredImageRef>(sources.length)
  const uploads: Array<{ readonly index: number; readonly source: string }> = []
  for (let index = 0; index < sources.length; index += 1) {
    const existing = index < inputs.length ? preArchived?.get(index) : undefined
    if (existing) {
      refs[index] = existing.ref
    } else {
      uploads.push({ index, source: sources[index]! })
    }
  }

  if (uploads.length > 0) {
    if (options.durable) {
      // 归档结果时会按同一上限校验输入；在这里拦下，别等花钱生成完才发现存不了。只看长度，不解码。
      const limit = config.operator.quotas['sync:asset-image-bytes']
      if (uploads.some(({ source }) => dataUrlByteLength(source) > limit))
        throw new TypeError(`input image exceeds ${limit} bytes`)
    }

    const store = options.durable ? durableMediaStore() : objectStore()
    // 标记先落盘再写图：之后无论在哪一步中断，写进去的图都找得回来。
    if (options.durable)
      await writeWithRetry(pendingInputsKey(taskId), new Uint8Array([1]), 'text/plain', store)
    // 解码放在受限的并发里：一单最多十几张，全部解开会同时占住内存。
    const uploadedRefs = await mapInputImages(
      uploads,
      async ({ index, source }): Promise<StoredImageRef> => {
        const { bytes, mime: declared } = decodeDataUrl(source)
        const mime = inputImageMime(bytes, declared)
        const object = `${taskId}/in/${index}`
        await writeWithRetry(object, bytes, mime, store)
        return { object, mime, ...(options.durable ? { store: 'durable' as const } : {}) }
      },
    )
    for (let i = 0; i < uploads.length; i += 1) {
      refs[uploads[i]!.index] = uploadedRefs[i]!
    }
  }
  if (inputs.length) archived.input_images = refs.slice(0, inputs.length)
  if (request.mask) archived.mask = refs[inputs.length]!
  return archived
}

/** 与执行器的 cloudArchive 同一口径：登录用户的输入最终都要进长期存储，提交时一次写到位。 */
export function archiveTaskInputs(
  taskId: string,
  request: SubmitRequest,
  userId: string | null | undefined,
  preArchivedInputs?: ReadonlyMap<number, PreArchivedInputImage>,
): Promise<PersistedSubmitRequest> {
  return archiveInputImages(taskId, request, {
    durable: Boolean(userId && isCapabilityEnabled('accounts:sync')),
    preArchivedInputs,
  })
}

/** 没有任务行引用这个前缀了。删不掉时普通前缀有 bucket lifecycle 兜底，长期存储由标记驱动的定时清理重试。 */
export async function discardArchivedInputs(taskId: string): Promise<void> {
  const prefix = `${taskId}/in/`
  const cleanups = [async () => objectStore().deletePrefix(prefix)]
  if (isCapabilityEnabled('accounts:sync'))
    cleanups.push(async () => {
      const store = durableMediaStore()
      await store.deletePrefix(prefix)
      await store.deleteObject(pendingInputsKey(taskId))
    })
  const results = await Promise.allSettled(cleanups.map((cleanup) => cleanup()))
  for (const result of results)
    if (result.status === 'rejected')
      log.warn(
        { event: 'task.input_discard_failed', taskId, err: String(result.reason) },
        'abandoned task inputs left in object storage',
      )
}

export async function hydrateInputImages(
  request: SubmitRequest | PersistedSubmitRequest,
  options: {
    maxBytes?: number
    /** 每读出一张输入/遮罩原件就交回它的引用和刚生成的 data URL（同一个字符串，不另占内存）；视频源不报。 */
    onObjectRead?: (ref: StoredImageRef, dataUrl: string) => void
  } = {},
): Promise<HydratedSubmitRequest> {
  const {
    preserve_outside_mask: _boundary,
    masked_original_size: _originalSize,
    masked_crop: _crop,
    strict_image_request: _strictImageRequest,
    prompt_shaping: _promptShaping,
    ...upstreamRequest
  } = request as PersistedSubmitRequest
  const hydrated = { ...upstreamRequest } as HydratedSubmitRequest
  const inputs = request.input_images ?? []
  const sources = request.mask ? [...inputs, request.mask] : inputs
  const images = await mapInputImages(sources, async (source) =>
    isStoredImageRef(source)
      ? hydrateObjectRef(source, options.maxBytes, options.onObjectRead)
      : source,
  )
  if (request.input_images) hydrated.input_images = images.slice(0, inputs.length)
  if (request.mask) hydrated.mask = images[inputs.length]!
  const video = request.video as PersistedVideoRequest | undefined
  const source = video?.source_video
  if (video && source) {
    hydrated.video = { ...video, source_video: await hydrateObjectRef(source, options.maxBytes) }
  }
  return hydrated
}

interface ArchiveOptions {
  store?: ObjectStore
  retainOnFailure?: boolean
  maxBytes?: number
  validateBytes?: (bytes: Uint8Array) => Promise<void>
  signal?: AbortSignal
}
type ArchiveContext = ArchiveOptions & { store: ObjectStore }

export async function archiveOutputImages(
  taskId: string,
  provider: QueueProvider,
  payload: unknown,
  transform?: OutputTransform,
  options: ArchiveOptions = {},
): Promise<Record<string, unknown>> {
  if (!payload || typeof payload !== 'object') {
    throw new ObjectStorageError('Object storage archive failed: upstream payload is not an object')
  }

  const context = { ...options, store: options.store ?? objectStore() }
  try {
    if (provider === 'openai-compat') await archiveOpenAIOutput(taskId, payload, transform, context)
    else await archiveGeminiOutput(taskId, payload, transform, context)
    return payload as Record<string, unknown>
  } catch (error) {
    if (!options.retainOnFailure) {
      try {
        await context.store.deletePrefix(`${taskId}/out/`)
      } catch {
        // Legacy unreferenced objects remain covered by lifecycle cleanup.
      }
    }
    if (isAbortError(error)) throw error
    // 必须原样重抛：包一层 ObjectStorageError 会丢掉 SourceImageFetchError 的 retryable。
    if (error instanceof ObjectStorageError || error instanceof MaskedOutputError) throw error
    throw new ObjectStorageError('Object storage output archive failed', { cause: error })
  }
}

export class MaskedOutputArchiveError extends ObjectStorageError {
  constructor(
    message: string,
    readonly candidates: readonly StoredImageRef[],
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

async function archiveOpenAIOutput(
  taskId: string,
  payload: object,
  transform: OutputTransform | undefined,
  context: ArchiveContext,
): Promise<void> {
  const response = payload as {
    data?: Array<Record<string, unknown>>
    output_format?: string
    size?: string
  }
  await archiveOutputs(
    taskId,
    (response.data ?? []).map((item) => ({ item, dataKey: 'b64_json', mimeKey: 'mime' })),
    openAIOutputMime(response.output_format),
    transform,
    context,
  )
  if (transform) {
    response.output_format = 'png'
    const size = response.data?.find((item) => typeof item.size === 'string')?.size
    if (typeof size === 'string') response.size = size
  }
}

async function archiveOutputs(
  taskId: string,
  entries: { item: Record<string, unknown>; dataKey: string; mimeKey: string }[],
  fallbackMime: string,
  transform: OutputTransform | undefined,
  context: ArchiveContext,
) {
  const { store } = context
  const pending: {
    item: Record<string, unknown>
    dataKey: string
    mimeKey: string
    source: StoredImageRef
    index: number
  }[] = []
  const candidates: StoredImageRef[] = []
  let imageIndex = 0
  try {
    for (const { item, dataKey, mimeKey } of entries) {
      const encoded = typeof item[dataKey] === 'string' ? (item[dataKey] as string) : undefined
      const sourceUrl =
        typeof item.url === 'string' && /^https?:\/\//i.test(item.url) ? item.url : undefined
      if (!encoded && !sourceUrl && !item.object) continue
      const index = imageIndex++
      if (!encoded && !sourceUrl) continue
      if (
        encoded &&
        Buffer.byteLength(encoded, 'base64') > (context.maxBytes ?? Number.POSITIVE_INFINITY)
      )
        throw new SourceImageFetchError('source image exceeds size limit')
      const source = encoded
        ? { bytes: Buffer.from(encoded, 'base64'), mime: undefined }
        : await fetchSourceImage(sourceUrl!, context)
      await context.validateBytes?.(source.bytes)
      const declared = typeof item[mimeKey] === 'string' ? (item[mimeKey] as string) : undefined
      let bytes = source.bytes
      let mime = detectMediaMime(bytes) ?? declared ?? source.mime ?? fallbackMime
      if (mime === 'image/svg+xml' || fallbackMime === 'image/svg+xml') {
        bytes = sanitizeSvg(bytes)
        mime = 'image/svg+xml'
      }
      const ref = { object: `${taskId}/${transform ? 'candidate' : 'out'}/${index}`, mime }
      await writeWithRetry(ref.object, bytes, mime, store)
      if (transform) candidates.push(ref)
      else {
        item.object = ref.object
        item[mimeKey] = ref.mime
        if (sourceUrl) item.source_url = sourceUrl
        delete item[dataKey]
        delete item.url
      }
      pending.push({ item, dataKey, mimeKey, source: ref, index })
    }
    // 全部原始候选先落盘；一张无法应用时，其余已生成的候选仍可追查。
    if (!transform) return
    for (const { index, item, dataKey, mimeKey, source } of pending) {
      const output = await transform(await store.read(source.object))
      const key = `${taskId}/out/${index}`
      await writeWithRetry(key, output.bytes, output.mime, store)
      item.object = key
      item[mimeKey] = output.mime
      item.masked_edit = { ...output.inspection, candidate: source }
      item.size = `${output.inspection.width}x${output.inspection.height}`
      item.width = output.inspection.width
      item.height = output.inspection.height
      delete item[dataKey]
      delete item.url
      delete item.source_url
    }
  } catch (error) {
    if (!transform || isAbortError(error)) throw error
    throw new MaskedOutputArchiveError(
      error instanceof Error ? error.message : '局部编辑结果无法应用',
      candidates,
      { cause: error },
    )
  }
}

export async function fetchSourceImage(
  url: string,
  context: Pick<ArchiveOptions, 'maxBytes' | 'signal'>,
): Promise<{ bytes: Uint8Array; mime?: string }> {
  try {
    const signal = context.signal
      ? AbortSignal.any([context.signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000)
    const source = await fetch(url, { signal })
    if (!source.ok) throw new SourceImageFetchError(`source image HTTP ${source.status}`)
    const limit = context.maxBytes ?? Number.POSITIVE_INFINITY
    if (Number(source.headers.get('content-length') ?? 0) > limit) {
      await source.body?.cancel()
      throw new SourceImageFetchError('source image exceeds size limit')
    }
    if (!source.body) throw new SourceImageFetchError('source image body missing')
    const reader = source.body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        length += part.value.length
        if (length > limit) throw new SourceImageFetchError('source image exceeds size limit')
        chunks.push(part.value)
      }
    } finally {
      await reader.cancel()
      reader.releaseLock()
    }
    const bytes = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    return {
      bytes,
      mime: source.headers.get('content-type') ?? undefined,
    }
  } catch (error) {
    // 连接失败与读 body 中断都在这里落网；!ok 已经是目标类型，包第二层会丢 status。
    if (error instanceof SourceImageFetchError) throw error
    throw new SourceImageFetchError('source image fetch failed', { cause: error })
  }
}

async function archiveGeminiOutput(
  taskId: string,
  payload: object,
  transform: OutputTransform | undefined,
  context: ArchiveContext,
): Promise<void> {
  const response = payload as {
    candidates?: Array<{ content?: { parts?: Array<{ inlineData?: Record<string, unknown> }> } }>
  }
  const entries = (response.candidates ?? []).flatMap((candidate) =>
    (candidate.content?.parts ?? []).flatMap((part) =>
      part.inlineData ? [{ item: part.inlineData, dataKey: 'data', mimeKey: 'mimeType' }] : [],
    ),
  )
  await archiveOutputs(taskId, entries, 'image/png', transform, context)
}

async function hydrateObjectRef(
  ref: StoredImageRef,
  maxBytes?: number,
  onRead?: (ref: StoredImageRef, dataUrl: string) => void,
): Promise<string> {
  try {
    const store = ref.store === 'durable' ? durableMediaStore() : objectStore()
    const bytes =
      maxBytes === undefined
        ? await store.read(ref.object)
        : await readObjectWithinLimit(store, ref.object, maxBytes)
    const mime = detectMediaMime(bytes) ?? ref.mime
    const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
    onRead?.(ref, dataUrl)
    return dataUrl
  } catch (error) {
    if (error instanceof SafeFetchError && error.code === 'too_large') throw error
    throw new ObjectStorageError(`Object storage read failed for ${ref.object}`, { cause: error })
  }
}

async function writeWithRetry(
  key: string,
  bytes: Uint8Array,
  mime: string,
  store: ObjectStore = objectStore(),
): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < STORAGE_WRITE_ATTEMPTS; attempt++) {
    try {
      await store.write(key, bytes, mime)
      return
    } catch (error) {
      if (isAbortError(error)) throw error
      lastError = error
      const delay = STORAGE_RETRY_DELAYS_MS[attempt]
      if (delay !== undefined) await Bun.sleep(delay)
    }
  }
  throw new ObjectStorageError(
    `Object storage write failed for ${key} after ${STORAGE_WRITE_ATTEMPTS} attempts`,
    { cause: lastError },
  )
}

/** base64 正文解码后的字节数，不分配缓冲区。 */
function dataUrlByteLength(value: string): number {
  const length = value.length - (value.indexOf(',') + 1)
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return Math.floor((length * 3) / 4) - padding
}

export function decodeDataUrl(value: string): { bytes: Uint8Array; mime: string } {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(value)
  if (!match) {
    throw new TypeError('input image must be a data:<mime>;base64,<data> URL')
  }
  return { bytes: Buffer.from(match[2]!, 'base64'), mime: match[1]! }
}

function inputImageMime(bytes: Uint8Array, declaredMime: string): string {
  const mime = detectMediaMime(bytes)
  if (mime?.startsWith('image/')) return mime
  // Some imported icons carry ICO bytes while their data URL labels them PNG.
  // Reject this known unsupported signature before charging or calling the image model.
  if (
    bytes.length >= 4 &&
    bytes[0] === 0 &&
    bytes[1] === 0 &&
    (bytes[2] === 1 || bytes[2] === 2) &&
    bytes[3] === 0
  ) {
    throw new TypeError('参考图是 ICO 格式，请重新导出为 PNG、JPEG、WebP 或 GIF')
  }
  return declaredMime
}

function openAIOutputMime(format: string | undefined): string {
  if (format === 'jpeg' || format === 'jpg') return 'image/jpeg'
  if (format === 'webp') return 'image/webp'
  if (format === 'gif') return 'image/gif'
  if (format === 'svg') return 'image/svg+xml'
  return 'image/png'
}

export function detectMediaMime(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  // ISO-BMFF: 4 字节 box size 之后是 'ftyp'。mp4 / mov 共用这个头。
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return 'video/mp4'
  }
  const head = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, Math.min(bytes.length, 256)))
    .trimStart()
  if (/^(<\?xml[\s\S]*?)?<svg[\s>]/i.test(head)) return 'image/svg+xml'
  return undefined
}

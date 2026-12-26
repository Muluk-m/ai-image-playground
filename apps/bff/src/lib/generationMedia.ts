import { setTimeout as delay } from 'node:timers/promises'
import type { PersistedSubmitRequest, QueueProvider } from '@image-playground/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { config } from '../config'
import { db, schema } from '../db/client'
import type { GenerationMediaLink } from '../modules/execution'
import { durableMediaStore } from './durableMediaStore'
import { extractMeta, type ImageBytesRef, resolveImageBytesRef } from './extractImages'
import {
  archiveOutputImages,
  decodeDataUrl,
  detectMediaMime,
  fetchSourceImage,
  InputPreservationError,
  MaskedOutputArchiveError,
  ObjectStorageError,
  type OutputTransform,
  SourceImageFetchError,
} from './imageArchive'
import { log } from './logger'
import { type ObjectStore, objectStore } from './objectStore'
import type { BffTransaction } from './private-overlay'
import { lockMediaOwner, MediaError, storeGeneratedImage, storeMedia } from './projectMedia'
import { archiveVideoObjectRef } from './projectVideoMedia'
import { isObject } from './type-guards'
import { UpstreamResultUnknownError } from './upstream'
import { receiptFields } from './upstream/adapters/platform'
import { partialFailureField } from './upstream/partial'

let transfers = 0
const waiting: (() => void)[] = []
async function withMediaTransfer<T>(work: () => Promise<T>): Promise<T> {
  if (transfers >= 2) {
    if (waiting.length >= 20) throw new MediaError(503, 'media_processing_busy')
    await new Promise<void>((resolve) => waiting.push(resolve))
  } else transfers++
  try {
    return await work()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else transfers--
  }
}

function checkMediaSize(size: number) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new MediaError(422, 'media_size_mismatch')
  if (size > config.operator.quotas['sync:asset-image-bytes'])
    throw new MediaError(413, 'media_too_large')
}

async function readMediaBytes(store: ObjectStore, key: string) {
  const source = await store.open(key)
  checkMediaSize(source.size)
  const bytes = new Uint8Array(source.size)
  const reader = source.stream(0, source.size - 1).getReader()
  let offset = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      if (offset + part.value.length > bytes.length)
        throw new MediaError(422, 'media_size_mismatch')
      bytes.set(part.value, offset)
      offset += part.value.length
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
  if (offset !== bytes.length) throw new MediaError(422, 'media_size_mismatch')
  return bytes
}

const KNOWN_MEDIA_MAX_HELD_BYTES = 64 * 1024 * 1024

/**
 * 这次执行手里已有的原件字节，按「哪个存储里的哪个 key」记。
 * 生成结果刚写进 durable、输入刚从存储读出来做上游请求，入库时就不必再从对象存储读一遍——
 * 生产上对象存储每次往返要几百毫秒，读回一张图（HEAD + GET）约 0.8 s。
 * 只记写入/读取成功的那份；找不到（重启后接着跑的恢复路径）照旧从存储读。
 */
export class KnownMediaBytes {
  // 输入记的是送上游那份 data URL（与请求共用同一个字符串），入库时才解码，等上游时不多攥一份原始字节。
  private readonly bytes = new Map<string, Uint8Array | string>()
  // 只有结果的原始字节是额外攥着的（从前写完即放）；总量封顶，超出的那几张照旧回存储读。
  // 常见的一两张结果远不到上限，多图大图任务不至于把 worker 内存吃满。
  private held = 0
  constructor(private readonly maxHeldBytes = KNOWN_MEDIA_MAX_HELD_BYTES) {}
  private static key(store: 'durable' | 'object', key: string) {
    return `${store}:${key}`
  }
  remember(store: 'durable' | 'object', key: string, bytes: Uint8Array | string) {
    this.forget(store, key)
    if (typeof bytes !== 'string') {
      if (this.held + bytes.length > this.maxHeldBytes) return
      this.held += bytes.length
    }
    this.bytes.set(KnownMediaBytes.key(store, key), bytes)
  }
  get(store: 'durable' | 'object', key: string) {
    const value = this.bytes.get(KnownMediaBytes.key(store, key))
    return typeof value === 'string' ? decodeDataUrl(value).bytes : value
  }
  /** 写成功才记下：写的是哪份字节，入库就用哪份。 */
  recording(store: ObjectStore): ObjectStore {
    return new Proxy(store, {
      get: (target, prop) => {
        if (prop === 'write')
          return async (
            key: string,
            bytes: Uint8Array,
            contentType: string,
            signal?: AbortSignal,
          ) => {
            await target.write(key, bytes, contentType, signal)
            this.remember('durable', key, bytes)
          }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  /** 交给 `hydrateInputImages` 的 onObjectRead：只记它按引用从存储读出来的那份原件，与引用一一绑定。 */
  readonly rememberRead = (ref: { object: string; store?: string }, dataUrl: string) => {
    this.remember(ref.store === 'durable' ? 'durable' : 'object', ref.object, dataUrl)
  }
  /** 入库成功就放掉，不让整个任务期间一直攥着所有原件。 */
  forget(store: 'durable' | 'object', key: string) {
    const name = KnownMediaBytes.key(store, key)
    const value = this.bytes.get(name)
    if (value !== undefined && typeof value !== 'string') this.held -= value.length
    this.bytes.delete(name)
  }
}

/** 同一任务的几张图（结果、输入、遮罩）两张两张并行入库，每张的结局按原顺序交回。 */
async function settleWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      try {
        results[index] = { status: 'fulfilled', value: await work(items[index]!) }
      } catch (reason) {
        results[index] = { status: 'rejected', reason }
      }
    }
  }
  // 全部收完才交回：不留还在跑的入库在背后继续写。
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

type StoredRef = { object: string; mime: string; store?: string; media_id?: string }

export type { GenerationMediaLink }

/** Record deterministic destinations before writing bytes; PostgreSQL never stores inline originals. */
export function generationSourceCheckpoint(id: string, provider: QueueProvider, payload: unknown) {
  const meta = extractMeta(provider, payload)
  const refs = meta.images.map((image) => {
    const ref = resolveImageBytesRef(provider, payload, image.index)
    if (!ref) throw new Error('generation_image_missing')
    return {
      ...ref,
      index: image.index,
      ...(image.duration_seconds !== undefined ? { duration_seconds: image.duration_seconds } : {}),
    }
  })
  if (!refs.length) return null
  // 部分出图记下的缺口（upstream/partial.ts）跟着检查点走：归档重试后仍按交付张数结算。
  // 只带校验过的记录：上游 JSON 里同名的顶层字段不能原样混进结算。
  const carried = partialFailureField(payload)
  const receipt = receiptFields(payload)
  if (provider === 'openai-compat')
    return {
      ...meta.actual_params,
      ...carried,
      ...receipt,
      archive_store: 'durable',
      data: refs.map((ref) => ({
        ...(ref.kind === 'url' ? { url: ref.data } : { object: `${id}/out/${ref.index}` }),
        mime: ref.mime,
        ...(ref.duration_seconds !== undefined ? { duration_seconds: ref.duration_seconds } : {}),
      })),
    }
  // Vertex 429 回落记下的实际模型（upstream.ts）要跟着检查点走，归档重试后结果里还看得到。
  const fallback = (payload as { model_fallback?: unknown } | null)?.model_fallback
  return {
    archive_store: 'durable',
    candidates: [
      {
        content: {
          parts: refs.map((ref) => ({
            inlineData: { object: `${id}/out/${ref.index}`, mimeType: ref.mime },
          })),
        },
      },
    ],
    ...(fallback ? { model_fallback: fallback } : {}),
    ...carried,
    ...receipt,
  }
}

/** A successful inline response remains in its worker slot until safely spooled or interrupted. */
export async function spoolGenerationOutputs(
  id: string,
  provider: QueueProvider,
  payload: unknown,
  transform: OutputTransform | undefined,
  signal: AbortSignal,
  known?: KnownMediaBytes,
  options?: { readonly maxBytes?: number },
) {
  const durable = () => (known ? known.recording(durableMediaStore()) : durableMediaStore())
  if (
    payload &&
    typeof payload === 'object' &&
    'archive_store' in payload &&
    payload.archive_store === 'durable'
  ) {
    payload = await withMediaTransfer(async () => {
      const next = structuredClone(payload) as {
        data?: Record<string, unknown>[]
        candidates?: { content?: { parts?: { inlineData?: Record<string, unknown> }[] } }[]
      }
      const entries =
        provider === 'openai-compat'
          ? (next.data ?? [])
          : (next.candidates ?? []).flatMap((candidate) =>
              (candidate.content?.parts ?? []).flatMap((part) =>
                part.inlineData ? [part.inlineData] : [],
              ),
            )
      const store = durable()
      const keys = new Set(await store.listPrefix(`${id}/`))
      for (const [index, item] of entries.entries()) {
        const key = `${id}/out/${index}`
        const candidate = `${id}/candidate/${index}`
        if (!keys.has(key) && transform && keys.has(candidate)) {
          let output: Awaited<ReturnType<OutputTransform>>
          try {
            output = await transform(await readMediaBytes(store, candidate))
          } catch (cause) {
            throw new MaskedOutputArchiveError(
              cause instanceof Error ? cause.message : '局部编辑结果无法应用',
              [{ object: candidate, mime: 'image/png', store: 'durable' }],
              { cause },
            )
          }
          await store.write(key, output.bytes, output.mime)
          keys.add(key)
          item[provider === 'openai-compat' ? 'mime' : 'mimeType'] = output.mime
          item.masked_edit = {
            ...output.inspection,
            candidate: { object: candidate, mime: 'image/png', store: 'durable' },
          }
          item.size = `${output.inspection.width}x${output.inspection.height}`
        }
        if (keys.has(key)) {
          item.object = key
          delete item.url
          delete item[provider === 'openai-compat' ? 'b64_json' : 'data']
        }
      }
      return next
    })
  }
  const deadline = performance.now() + 15 * 60_000
  let attempt = 0
  while (true) {
    signal.throwIfAborted()
    try {
      const archived = await withMediaTransfer(() =>
        archiveOutputImages(id, provider, structuredClone(payload), transform, {
          store: durable(),
          retainOnFailure: true,
          maxBytes: options?.maxBytes ?? config.operator.quotas['sync:asset-image-bytes'],
          signal,
        }),
      )
      return { ...archived, archive_store: 'durable' }
    } catch (error) {
      if (
        !(error instanceof ObjectStorageError) ||
        error instanceof SourceImageFetchError ||
        error instanceof MaskedOutputArchiveError
      )
        throw error
      if (performance.now() >= deadline)
        throw new UpstreamResultUnknownError(
          '图片已生成，但存储持续不可用，无法确认原件已保存；不会自动重新生成',
          { cause: error },
        )
      log.warn(
        { event: 'task.spool_retry', taskId: id, attempt: ++attempt },
        'retaining successful response while object storage recovers',
      )
      await delay(Math.min(30_000, 250 * 2 ** Math.min(attempt - 1, 7)), undefined, { signal })
    }
  }
}

/**
 * 把这次生成的输入原件挪进长期存储，给出换成 durable 引用后的请求。
 * 落库是执行句柄的事（`preserveInputs`）：这一行只有租约还在的执行者写得动。
 */
export async function durableGenerationInputs(
  request: PersistedSubmitRequest,
): Promise<PersistedSubmitRequest> {
  try {
    return await preserveGenerationInputs(request)
  } catch (cause) {
    throw new InputPreservationError(!(cause instanceof MediaError) || cause.status === 503, {
      cause,
    })
  }
}

async function preserveGenerationInputs(request: PersistedSubmitRequest) {
  // 新提交的输入一开始就写在长期存储里；这里只剩旧任务要搬，不为它去排全局的传输名额。
  const refs = [...(request.input_images ?? []), ...(request.mask ? [request.mask] : [])]
  if (refs.every((ref) => ref.store === 'durable')) return request
  return withMediaTransfer(async () => {
    const preserve = async (ref: NonNullable<PersistedSubmitRequest['mask']>) => {
      if (ref.store === 'durable') return ref
      await durableMediaStore().write(
        ref.object,
        await readMediaBytes(objectStore(), ref.object),
        ref.mime,
      )
      return { ...ref, store: 'durable' as const }
    }
    const next = { ...request }
    if (request.input_images) {
      next.input_images = []
      for (const ref of request.input_images) next.input_images.push(await preserve(ref))
    }
    if (request.mask) next.mask = await preserve(request.mask)
    return next
  })
}

/** A successful listing distinguishes missing bytes from a transient storage outage. */
export async function missingGenerationOutputs(
  id: string,
  provider: QueueProvider,
  payload: unknown,
) {
  const keys = new Set(await durableMediaStore().listPrefix(`${id}/out/`))
  return new Set(
    extractMeta(provider, payload)
      .images.filter((image) => {
        const ref = resolveImageBytesRef(provider, payload, image.index)
        return ref?.kind === 'object' && ref.store === 'durable' && !keys.has(ref.data)
      })
      .map((image) => image.index),
  )
}

/** 画布队列图：候选不进作品，提升后的原件仍留在队列里，直到正常过期。 */
export function retainsQueueOutputs(request: { output_retention?: string | null }): boolean {
  return request.output_retention === 'candidate' || request.output_retention === 'canvas'
}

export class CandidateExpiredError extends Error {
  constructor() {
    super('candidate_expired')
    this.name = 'CandidateExpiredError'
  }
}

/**
 * 把画布候选里选中的那一张（以及还能读到的参考图、遮罩）收进容量计费的媒体。
 * 原件已经不在队列里时抛 `CandidateExpiredError`，调用方不得为此写一条没有图的作品。
 */
export async function archiveCandidateSelection(
  userId: string,
  provider: QueueProvider,
  payload: unknown,
  request: PersistedSubmitRequest,
  outputIndex: number,
  createdIds: string[],
): Promise<GenerationMediaLink[]> {
  const output = resolveImageBytesRef(provider, payload, outputIndex)
  if (!output?.mime.startsWith('image/')) throw new CandidateExpiredError()
  return withMediaTransfer(async () => {
    const links: GenerationMediaLink[] = [
      {
        role: 'output',
        position: outputIndex,
        mediaId: (await storeSelectionBytes(userId, await readSelectionBytes(output), createdIds))
          .id,
      },
    ]
    for (const [position, ref] of (request.input_images ?? []).entries()) {
      const link = await archiveOptional(userId, 'input', position, ref, createdIds)
      if (link) links.push(link)
    }
    if (request.mask) {
      const link = await archiveOptional(userId, 'mask', 0, request.mask, createdIds)
      if (link) links.push(link)
    }
    return links
  })
}

async function archiveOptional(
  userId: string,
  role: 'input' | 'mask',
  position: number,
  ref: { object: string; mime: string; store?: string },
  createdIds: string[],
): Promise<GenerationMediaLink | undefined> {
  let bytes: Uint8Array
  try {
    const store = ref.store === 'durable' ? durableMediaStore() : objectStore()
    bytes = await readMediaBytes(store, ref.object)
  } catch (error) {
    if (error instanceof MediaError && error.status === 503) throw error
    return undefined
  }
  const media = await storeSelectionBytes(
    userId,
    { bytes, mime: detectMediaMime(bytes) ?? ref.mime },
    createdIds,
  )
  return { role, position, mediaId: media.id }
}

async function readSelectionBytes(
  ref: ImageBytesRef,
): Promise<{ bytes: Uint8Array; mime: string }> {
  if (ref.kind === 'b64') {
    const bytes = Buffer.from(ref.data, 'base64')
    if (bytes.byteLength === 0) throw new CandidateExpiredError()
    return { bytes, mime: ref.mime }
  }
  if (ref.kind === 'url') {
    try {
      const image = await fetchSourceImage(ref.data, {
        maxBytes: config.operator.quotas['sync:asset-image-bytes'],
      })
      return { bytes: image.bytes, mime: image.mime ?? ref.mime }
    } catch (error) {
      if (
        error instanceof SourceImageFetchError &&
        (error.message.includes('HTTP 404') || error.message.includes('HTTP 410'))
      )
        throw new CandidateExpiredError()
      throw error
    }
  }
  const store = ref.store === 'durable' ? durableMediaStore() : objectStore()
  // 列得出来又没有这张，才是候选过期。列或读失败是存储故障，交给调用方按 5xx 重试。
  const listed = await store.listPrefix(ref.data)
  if (!listed.includes(ref.data)) throw new CandidateExpiredError()
  return { bytes: await readMediaBytes(store, ref.data), mime: ref.mime }
}

async function storeSelectionBytes(
  userId: string,
  image: { bytes: Uint8Array; mime: string },
  createdIds: string[],
) {
  if (image.bytes.byteLength === 0) throw new CandidateExpiredError()
  const mime = detectMediaMime(image.bytes) ?? image.mime
  return storeGeneratedImage(userId, image.bytes, mime, createdIds)
}

export async function archiveGenerationOutputs(
  userId: string,
  provider: QueueProvider,
  payload: unknown,
  request: PersistedSubmitRequest,
  missing: ReadonlySet<number> = new Set(),
  known?: KnownMediaBytes,
) {
  // 候选和已经提升的画布任务都不在这条路径上归档：候选不进作品，提升只收当时选中的那一张。
  if (retainsQueueOutputs(request)) return []
  return withMediaTransfer(async () => {
    const jobs: { role: GenerationMediaLink['role']; position: number; ref: StoredRef }[] = []
    for (const image of extractMeta(provider, payload).images) {
      if (missing.has(image.index)) continue
      const source = resolveImageBytesRef(provider, payload, image.index)
      if (!source || (!source.mime.startsWith('image/') && source.mime !== 'video/mp4'))
        throw new Error('generation_image_missing')
      if (source.kind !== 'object') throw new Error('generation_image_not_archived')
      jobs.push({
        role: 'output',
        position: image.index,
        ref: { object: source.data, mime: source.mime, store: source.store },
      })
    }
    for (const [position, ref] of (request.input_images ?? []).entries())
      jobs.push({ role: 'input', position, ref })
    if (request.mask) jobs.push({ role: 'mask', position: 0, ref: request.mask })
    // 从前一张一张串行：带一张输入图的编辑要多等一整轮确认（生产约 4–5 s）。
    // 两张并行：本实例的确认处理位也是两张起步，不至于把排队挤满。
    const archive = async ({ role, position, ref }: (typeof jobs)[number]) => {
      if (role === 'output' && ref.mime === 'video/mp4') {
        const media = await archiveVideoObjectRef(userId, ref)
        known?.forget(ref.store === 'durable' ? 'durable' : 'object', ref.object)
        return { role, position, mediaId: media.id } satisfies GenerationMediaLink
      }
      if (role === 'input' && ref.media_id) {
        const [existing] = await db
          .select({ id: schema.media_objects.id })
          .from(schema.media_objects)
          .where(
            and(
              eq(schema.media_objects.id, ref.media_id),
              eq(schema.media_objects.user_id, userId),
              eq(schema.media_objects.status, 'ready'),
            ),
          )
          .limit(1)
        if (existing) {
          known?.forget(ref.store === 'durable' ? 'durable' : 'object', ref.object)
          return { role, position, mediaId: existing.id } satisfies GenerationMediaLink
        }
      }
      const store = ref.store === 'durable' ? 'durable' : 'object'
      const remembered = known?.get(store, ref.object)
      if (remembered) checkMediaSize(remembered.length)
      const bytes =
        remembered ??
        (await readMediaBytes(
          store === 'durable' ? durableMediaStore() : objectStore(),
          ref.object,
        ))
      const media = await storeMedia(userId, bytes, detectMediaMime(bytes) ?? ref.mime)
      known?.forget(store, ref.object)
      return { role, position, mediaId: media.id } satisfies GenerationMediaLink
    }
    const settled = await settleWithConcurrency(jobs, 2, archive)
    const quotaRejected = (result: PromiseSettledResult<unknown>) =>
      result.status === 'rejected' &&
      result.reason instanceof MediaError &&
      result.reason.message === 'media_quota_exceeded'
    for (const result of settled)
      if (result.status === 'rejected' && !quotaRejected(result)) throw result.reason
    // 两张同时预留时各按满额预览预算占配额，贴着配额上限时后一张可能被误拒；
    // 同伴发布后预算已收回到实际大小，再串行补一次，真超了这次照样报错。
    const links: GenerationMediaLink[] = []
    for (const [index, result] of settled.entries())
      links.push(result.status === 'fulfilled' ? result.value : await archive(jobs[index]!))
    return links
  })
}

export async function publishGenerationImages(
  tx: BffTransaction,
  userId: string,
  id: string,
  links: readonly GenerationMediaLink[],
) {
  if (!links.length) return
  await lockMediaOwner(tx, userId)
  const ids = [...new Set(links.map((link) => link.mediaId))]
  const owned = await tx
    .select({ id: schema.media_objects.id })
    .from(schema.media_objects)
    .where(
      and(
        eq(schema.media_objects.user_id, userId),
        eq(schema.media_objects.status, 'ready'),
        inArray(schema.media_objects.id, ids),
      ),
    )
  if (owned.length !== ids.length) throw new Error('generation_media_not_ready')
  // Rolling-upgrade safeguard: an in-flight video task submitted before video records
  // entered generation_records may finish on a new worker before publishGenerations
  // (which runs after billing settlement to preserve lock order) creates its parent row.
  const [existingGeneration] = await tx
    .select({ id: schema.generation_records.id })
    .from(schema.generation_records)
    .where(eq(schema.generation_records.id, id))
    .limit(1)
  if (!existingGeneration) {
    await tx.execute(sql`
      INSERT INTO ${schema.generation_records}
        (id, user_id, provider, model, status, archive_status, prompt, created_at, started_at, completed_at, revision)
      SELECT ${schema.tasks.id}, ${schema.tasks.user_id}, ${schema.tasks.provider}, ${schema.tasks.model}, ${schema.tasks.status},
        'none', COALESCE(payload.request_payload ->> 'prompt', ''), ${schema.tasks.submitted_at}, ${schema.tasks.started_at}, ${schema.tasks.completed_at}, 0::bigint
      FROM ${schema.tasks}
      INNER JOIN ${schema.task_payloads} payload ON payload.task_id = ${schema.tasks.id}
      WHERE ${schema.tasks.id} = ${id} AND ${schema.tasks.user_id} = ${userId}
      ON CONFLICT (id) DO NOTHING
    `)
  }
  await tx
    .insert(schema.generation_images)
    .values(
      links.map((link) => ({
        generation_id: id,
        role: link.role,
        position: link.position,
        media_id: link.mediaId,
      })),
    )
    .onConflictDoNothing()
  await tx
    .insert(schema.media_references)
    .values(
      ids.map((mediaId) => ({
        user_id: userId,
        media_id: mediaId,
        owner_kind: 'generation' as const,
        owner_id: id,
        created_at: Date.now(),
      })),
    )
    .onConflictDoNothing()
}

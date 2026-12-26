import type { PreArchivedInputImage } from '@image-playground/shared'
import { and, eq, inArray, isNotNull, like } from 'drizzle-orm'
import sharp from 'sharp'
import { config } from '../config'
import { db, schema } from '../db/client'
import { durableMediaStore } from './durableMediaStore'
import { log } from './logger'
import { ObjectStoreHttpError, objectStore } from './objectStore'

/** 提交里按云媒体身份给的输入图：`aip-media:<media_objects.id>`。 */
export const MEDIA_INPUT_PATTERN = '^aip-media:[0-9a-f-]{36}$'
const MEDIA_INPUT = /^aip-media:([0-9a-f-]{36})$/i
const SHA256_HEX = /^[a-f0-9]{64}$/
/** 附件直传零拷贝要求剩余租约至少覆盖提交窗口，避免落库前被过期附件清理撞上。 */
const ZERO_COPY_ATTACHMENT_LEASE_MARGIN_MS = 5 * 60_000

// 与前端 `compressInputImage` 同一口径：长边 2048，小于 256KB 且上游认得的格式原样放行。
const MAX_EDGE = 2048
const PASSTHROUGH_BYTES = 256 * 1024
const UPSTREAM_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
const LOAD_CONCURRENCY = 3
// 对象存储读一张输入图的单次期限与次数。Bun 的 S3 读取本身没有超时、遇 5xx 也不重试：
// 2026-10-23 test 桶在 R2 内部错误期间，提交请求被挂住 5～8 分钟才返回。两次各 15 秒，最坏约 30 秒给出明确失败。
const READ_ATTEMPTS = 2
const READ_RETRY_DELAY_MS = 200
let readAttemptTimeoutMs = 15_000

/** 测试用：把单次读取期限调短，免得用例真等 15 秒。不传恢复默认值。 */
export function setMediaInputReadTimeoutForTesting(ms?: number) {
  if (ms !== undefined && (!Number.isFinite(ms) || ms < 0 || ms > 60_000))
    throw new Error('media input read timeout must be a finite number in [0, 60000]')
  readAttemptTimeoutMs = ms ?? 15_000
}

export class MediaInputError extends Error {}

function dataUrl(bytes: Uint8Array, contentType: string): string {
  return `data:${contentType};base64,${Buffer.from(bytes).toString('base64')}`
}

async function compressed(bytes: Uint8Array, contentType: string): Promise<string> {
  const upstream = UPSTREAM_TYPES.has(contentType)
  if (upstream && bytes.length <= PASSTHROUGH_BYTES) return dataUrl(bytes, contentType)
  try {
    const image = sharp(bytes, { failOn: 'warning' }).rotate()
    const metadata = await image.metadata()
    const resized = image.resize({
      width: MAX_EDGE,
      height: MAX_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    const alpha = contentType !== 'image/jpeg' && Boolean(metadata.hasAlpha)
    const output = alpha
      ? await resized.png().toBuffer()
      : await resized.jpeg({ quality: 85 }).toBuffer()
    if (!upstream || output.length < bytes.length)
      return dataUrl(output, alpha ? 'image/png' : 'image/jpeg')
  } catch {
    if (!upstream) throw new MediaInputError('输入图片无法解码')
  }
  return dataUrl(bytes, contentType)
}

export interface ResolvedSubmissionMediaInputs {
  /** 传给队列请求的输入图列表：零拷贝项保留 `aip-media:<id>` 占位，其余为 data URL。 */
  readonly inputImages: string[] | undefined
  /** 零拷贝命中的输入下标 → 已落盘的 durable 对象引用与内容 sha256。 */
  readonly preArchived?: ReadonlyMap<number, PreArchivedInputImage>
}

export interface ResolveSubmissionMediaOptions {
  readonly masked: boolean
  /** 仅对这些输入下标保持原字节不二次压缩（工作台预签名直传的本地图），避免影响同请求内既有云媒体。 */
  readonly exactIndices?: ReadonlySet<number>
  /** 请求自己的取消信号：客户端断开后不再替它等对象存储。 */
  readonly signal?: AbortSignal
  /** 仅当 `accounts:sync` 开启（任务输入落 durable store）时允许零拷贝直通。 */
  readonly allowZeroCopy?: boolean
  /** 画布候选任务不写 `generation` 引用，统一禁零拷贝以保任务 30 天期内提升/查看仍可读到输入图。 */
  readonly candidate?: boolean
}

/**
 * 解析提交中的 `aip-media:<id>` 输入图：
 * - 满足零拷贝条件（非遮罩、durable、上游原生格式、真实 sha256、exact 或 <=256KB、非候选临时附件且租约充裕）
 *   的项直接返回 `preArchived` 引用，提交链路不再从对象存储下载也不再复制到 `${taskId}/in/${index}`；
 * - 其余项照旧按并发上限读取并按需压缩为 data URL。
 */
export async function resolveSubmissionMediaInputs(
  userId: string | null,
  inputs: readonly string[] | undefined,
  options: ResolveSubmissionMediaOptions,
): Promise<ResolvedSubmissionMediaInputs> {
  if (!inputs?.some((input) => MEDIA_INPUT.test(input))) {
    return { inputImages: inputs ? [...inputs] : inputs }
  }
  if (!userId) throw new MediaInputError('按媒体引用输入图需要登录')
  const indexedIds = inputs.map((input) => MEDIA_INPUT.exec(input)?.[1]?.toLowerCase() ?? null)
  const ids = [...new Set(indexedIds.filter((id): id is string => id !== null))]
  const rows = await db
    .select({
      id: schema.media_objects.id,
      key: schema.media_objects.object_key,
      storageScope: schema.media_objects.storage_scope,
      contentType: schema.media_objects.content_type,
      bytes: schema.media_objects.bytes,
      sha256: schema.media_objects.sha256,
      attachmentManaged: schema.media_objects.attachment_managed,
      attachmentLeaseUntil: schema.media_objects.attachment_lease_until,
    })
    .from(schema.media_objects)
    .where(
      and(
        inArray(schema.media_objects.id, ids),
        eq(schema.media_objects.user_id, userId),
        eq(schema.media_objects.status, 'ready'),
        isNotNull(schema.media_objects.object_key),
        like(schema.media_objects.content_type, 'image/%'),
      ),
    )
  const found = new Map(rows.map((row) => [row.id.toLowerCase(), row]))
  // 先确权与体积校验，再按固定并发读取：16 张大图同时解码会占满内存，逐张串行又把延迟叠起来。
  for (const id of ids) {
    const row = found.get(id)
    if (!row?.key) throw new MediaInputError('输入图片不存在或无权访问')
    if (row.bytes > config.operator.quotas['sync:asset-image-bytes'])
      throw new MediaInputError('输入图片过大')
  }

  const now = Date.now()
  const preArchived = new Map<number, PreArchivedInputImage>()
  const needExact = new Set<string>()
  const needCompressed = new Set<string>()
  for (let index = 0; index < indexedIds.length; index += 1) {
    const id = indexedIds[index]
    if (!id) continue
    const row = found.get(id)!
    const wantExact = options.masked || Boolean(options.exactIndices?.has(index))
    const passthrough = wantExact || row.bytes <= PASSTHROUGH_BYTES
    const attachmentSafe =
      !row.attachmentManaged ||
      (row.attachmentLeaseUntil !== null &&
        row.attachmentLeaseUntil > now + ZERO_COPY_ATTACHMENT_LEASE_MARGIN_MS)
    const canZeroCopy =
      Boolean(options.allowZeroCopy) &&
      !options.masked &&
      !options.candidate &&
      passthrough &&
      row.storageScope === 'durable' &&
      UPSTREAM_TYPES.has(row.contentType) &&
      SHA256_HEX.test(row.sha256) &&
      attachmentSafe
    if (canZeroCopy) {
      preArchived.set(index, {
        ref: {
          store: 'durable',
          object: row.key!,
          mime: row.contentType,
          media_id: row.id,
        },
        sha256: row.sha256,
      })
      continue
    }
    if (wantExact) needExact.add(id)
    else needCompressed.add(id)
  }

  // 仅读取未命中零拷贝的媒体 ID：全量命中零拷贝时 0 次对象存储往返。
  const toRead = ids.filter((id) => needExact.has(id) || needCompressed.has(id))
  const resolved = new Map<string, string>()
  if (toRead.length > 0) {
    const queue = [...toRead]
    const worker = async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        const row = found.get(id)!
        const bytes = await readInput(id, row.key!, row.storageScope, options.signal)
        if (needExact.has(id)) resolved.set(`${id}:1`, await exact(bytes, row.contentType))
        if (needCompressed.has(id))
          resolved.set(`${id}:0`, await compressed(bytes, row.contentType))
      }
    }
    await Promise.all(Array.from({ length: Math.min(LOAD_CONCURRENCY, queue.length) }, worker))
  }
  const inputImages = inputs.map((input, index) => {
    const id = indexedIds[index]
    if (!id) return input
    if (preArchived.has(index)) return `aip-media:${id}`
    const wantExact = options.masked || Boolean(options.exactIndices?.has(index))
    return resolved.get(`${id}:${wantExact ? 1 : 0}`)!
  })
  return {
    inputImages,
    ...(preArchived.size > 0 ? { preArchived } : {}),
  }
}

/**
 * 把按媒体身份给的输入图在服务端换成 data URL，后面的归档、计价、上游调用一概不变。
 * 字节从对象存储直接读，不再经浏览器下载一遍再整份 base64 传上来。媒体必须属于这个用户、
 * 已就绪且是图片。带遮罩时不缩放：原生遮罩要求与主图同尺寸。
 */
export async function resolveMediaInputs(
  userId: string | null,
  inputs: readonly string[] | undefined,
  options: {
    readonly masked: boolean
    /** 仅对这些输入下标保持原字节不二次压缩（工作台预签名直传的本地图），避免影响同请求内既有云媒体。 */
    readonly exactIndices?: ReadonlySet<number>
    /** 请求自己的取消信号：客户端断开后不再替它等对象存储。 */
    readonly signal?: AbortSignal
  },
): Promise<string[] | undefined> {
  const { inputImages } = await resolveSubmissionMediaInputs(userId, inputs, {
    ...options,
    allowZeroCopy: false,
  })
  return inputImages
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

function storageStatus(error: unknown): number | string | undefined {
  if (error instanceof ObjectStoreHttpError) return error.status
  // 超时/取消的 DOMException 也带数字 code（如 23），那不是对象存储给的状态，记名字。
  if (error instanceof DOMException) return error.name
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' || typeof code === 'number' ? code : undefined
}

// 只对「可能下次就好」的失败重试：卡住超时、对象存储 5xx/429、连接被断开/拒绝。
// DNS、TLS、签名配置、实现错误这类永久故障重试也没用，只会拉长失败请求。
const TRANSIENT_CODES = new Set([
  'InternalError',
  'ServiceUnavailable',
  'SlowDown',
  'RequestTimeout',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ConnectionClosed',
  'ConnectionRefused',
  'ConnectionReset',
])

function transient(status: number | string | undefined, timedOut: boolean): boolean {
  if (timedOut) return true
  if (typeof status === 'number') return status >= 500 || status === 429
  return typeof status === 'string' && TRANSIENT_CODES.has(status)
}

/**
 * 每次尝试都有期限，且跟随请求取消；读不到就把对象键、状态码和原始异常记进日志再抛，
 * 不再只剩一句「读取输入图片失败」。4xx 与客户端已断开不重试。
 */
async function readInput(
  mediaId: string,
  key: string,
  storageScope: 'durable' | 'object',
  requestSignal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const store = storageScope === 'object' ? objectStore() : durableMediaStore()
  for (let attempt = 1; ; attempt++) {
    const timeout = AbortSignal.timeout(readAttemptTimeoutMs)
    const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout
    const started = performance.now()
    try {
      return await abortable(store.read(key, signal), signal)
    } catch (error) {
      const clientGone = Boolean(requestSignal?.aborted)
      const status = storageStatus(error)
      const timedOut = timeout.aborted
      const retry = !clientGone && transient(status, timedOut) && attempt < READ_ATTEMPTS
      log.warn(
        {
          event: 'media_input.read_failed',
          mediaId,
          objectKey: key,
          attempt,
          elapsedMs: Math.round(performance.now() - started),
          timedOut,
          clientGone,
          storageStatus: status,
          willRetry: retry,
          err: error,
        },
        'input image read from object storage failed',
      )
      if (!retry) throw error
      // 退避期间客户端断开，就不再开下一轮读取。
      if (requestSignal)
        await abortable(Bun.sleep(READ_RETRY_DELAY_MS), requestSignal).catch(() => {})
      else await Bun.sleep(READ_RETRY_DELAY_MS)
      if (requestSignal?.aborted) throw error
    }
  }
}

/** 带遮罩：尺寸不能动；上游不认的格式按原尺寸转 PNG（保留 alpha）。 */
async function exact(bytes: Uint8Array, contentType: string): Promise<string> {
  if (UPSTREAM_TYPES.has(contentType)) return dataUrl(bytes, contentType)
  try {
    return dataUrl(await sharp(bytes, { failOn: 'warning' }).png().toBuffer(), 'image/png')
  } catch {
    throw new MediaInputError('输入图片无法解码')
  }
}

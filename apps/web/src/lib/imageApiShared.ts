import type {
  Image26DegradeKind,
  PartialImageFailure,
  StageAuthorizationSubmission,
} from '@image-playground/shared'
import { isContentPolicyRejection, type TaskProgressPhase } from '@image-playground/shared'
import { i18next, UserFacingError } from '../i18n'
import type { AppSettings, TaskParams } from '../types'
import { taskFailure } from './taskError'

export const MIME_MAP: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
}

export const MAX_MASK_EDIT_FILE_BYTES = 50 * 1024 * 1024
export const MAX_IMAGE_INPUT_PAYLOAD_BYTES = 512 * 1024 * 1024

export interface DirectSubmitUploadMetrics {
  readonly uploadMs: number
  readonly cacheHits: number
  readonly promoted: number
}

export interface CallApiOptions {
  stageAuthorization?: StageAuthorizationSubmission
  outputRetention?: 'candidate'
  settings: AppSettings
  prompt: string
  params: TaskParams
  /** 输入图片的 data URL 列表 */
  inputImageDataUrls: string[]
  maskDataUrl?: string
  /** BFF queue 模式 submit 成功后立刻回调，把 request_id 持久化以便刷新后恢复 */
  onQueueSubmitted?: (requestId: string) => void
  /** 提交前参考图直传准备耗时与缓存命中计数，用于观测预热收益。 */
  onUploadMetrics?: (metrics: DirectSubmitUploadMetrics) => void
  /** Durable queue phase reported by the BFF. */
  onQueueStatus?: (phase: TaskProgressPhase) => void
  /**
   * BFF queue 幂等键。callImageApi → queueClient.submit 透传给 BFF；BFF 用它
   * 去重，使「页面提交期间刷新→重提交」不会消耗双份上游配额。
   */
  clientRequestId?: string
}

export interface DownloadedImage {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly mime: string
}

export interface CallApiResult {
  /** 工作台可直接保存下载字节，画布按需读取 images。 */
  downloadedImages?: readonly DownloadedImage[]
  /** base64 data URL 列表 */
  images: string[]
  /** API 返回的实际生效参数 */
  actualParams?: Partial<TaskParams>
  /** 每张图片对应的实际生效参数 */
  actualParamsList?: Array<Partial<TaskParams> | undefined>
  /** 每张图片对应的 API 改写提示词 */
  revisedPrompts?: Array<string | undefined>
  /** API 返回的原始图片 HTTP URL（非 base64 时记录） */
  rawImageUrls?: string[]
  /** 一单多张里有几张没出来；`images` 是交付的那几张 */
  partialFailure?: PartialImageFailure
  /** 直连不可用时的降级类别。 */
  degradeNotice?: Image26DegradeKind
}

export function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value)
}

export function isDataUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('data:')
}

export function normalizeBase64Image(value: string, fallbackMime: string): string {
  return value.startsWith('data:') ? value : `data:${fallbackMime};base64,${value}`
}

function formatMiB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

export function getDataUrlEncodedByteSize(dataUrl: string): number {
  return dataUrl.length
}

export function getDataUrlDecodedByteSize(dataUrl: string): number {
  const commaIndex = dataUrl.indexOf(',')
  if (commaIndex < 0) return dataUrl.length

  const meta = dataUrl.slice(0, commaIndex)
  const payload = dataUrl.slice(commaIndex + 1)
  if (!/;base64/i.test(meta)) return decodeURIComponent(payload).length

  const normalized = payload.replace(/\s/g, '')
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((normalized.length * 3) / 4) - padding)
}

function assertMaxBytes(label: string, bytes: number, maxBytes: number) {
  if (bytes > maxBytes) {
    throw new UserFacingError(
      i18next.t('size.tooLarge', {
        ns: 'lib',
        label,
        size: formatMiB(bytes),
        limit: formatMiB(maxBytes),
      }),
    )
  }
}

export function assertImageInputPayloadSize(bytes: number) {
  assertMaxBytes(
    i18next.t('size.imageInputPayload', { ns: 'lib' }),
    bytes,
    MAX_IMAGE_INPUT_PAYLOAD_BYTES,
  )
}

export function assertMaskEditFileSize(label: string, bytes: number) {
  assertMaxBytes(label, bytes, MAX_MASK_EDIT_FILE_BYTES)
}

/**
 * Uint8Array / ArrayBuffer → data URL。chunked btoa 避免 `String.fromCharCode(...bytes)`
 * 在大图（几 MB+）触发 stack overflow（参数展开数量上限）。
 *
 * 不用 FileReader：vitest 默认 node 环境缺；浏览器侧表现一致。
 */
export function bytesToDataUrl(bytes: Uint8Array | ArrayBuffer, mime: string): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if ('toBase64' in u8 && typeof u8.toBase64 === 'function') {
    return `data:${mime};base64,${u8.toBase64()}`
  }
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < u8.length; i += CHUNK) {
    binary += String.fromCharCode(...u8.subarray(i, i + CHUNK))
  }
  return `data:${mime};base64,${btoa(binary)}`
}

async function blobToDataUrl(blob: Blob, fallbackMime: string): Promise<string> {
  return bytesToDataUrl(await blob.arrayBuffer(), blob.type || fallbackMime)
}

/**
 * 语言可以在运行时切换，而这条提示是 module-level 常量：`export let` 的 live binding 让
 * 已经 import 它的模块（store.ts 用它做 `includes` 判重）在切换后读到的是当前语言那一条。
 */
export let IMAGE_FETCH_CORS_HINT = i18next.t('imageFetch.corsHint', { ns: 'lib' })
i18next.on('languageChanged', () => {
  IMAGE_FETCH_CORS_HINT = i18next.t('imageFetch.corsHint', { ns: 'lib' })
})

async function probeNoCorsReachability(
  url: string,
  timeoutMs = 8000,
): Promise<'opaque' | 'reachable' | 'failed'> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method: 'GET',
      mode: 'no-cors',
      cache: 'no-store',
      signal: controller.signal,
    })
    return response.type === 'opaque' ? 'opaque' : 'reachable'
  } catch {
    return 'failed'
  } finally {
    clearTimeout(timeoutId)
  }
}

export async function fetchImageUrlAsDataUrl(
  url: string,
  fallbackMime: string,
  signal?: AbortSignal,
): Promise<string> {
  if (isDataUrl(url)) return url

  let response: Response
  try {
    response = await fetch(url, {
      cache: 'no-store',
      signal,
    })
  } catch (err) {
    if (err instanceof TypeError) {
      const probe = await probeNoCorsReachability(url)
      if (probe === 'opaque') {
        throw new UserFacingError(
          i18next.t('imageFetch.corsBlocked', { ns: 'lib', hint: IMAGE_FETCH_CORS_HINT }),
        )
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new UserFacingError(
          i18next.t('imageFetch.offline', { ns: 'lib', hint: IMAGE_FETCH_CORS_HINT }),
        )
      }
      throw new UserFacingError(
        i18next.t('imageFetch.failed', { ns: 'lib', hint: IMAGE_FETCH_CORS_HINT }),
      )
    }
    throw err
  }

  if (!response.ok) {
    throw new UserFacingError(
      i18next.t('imageFetch.httpFailed', { ns: 'lib', status: response.status }),
    )
  }

  const blob = await response.blob()
  return blobToDataUrl(blob, fallbackMime)
}

/**
 * 检测 builtin-edge proxy 返回的错误 envelope。
 *
 * 由于 keep-alive streaming 必须提前 send 200 OK status（status 一旦 flush 不能改），
 * proxy 把所有 upstream 错误（含网络失败 / 超时 / non-2xx）封装为：
 *   { error: { message, type, upstream_status? }, _proxyError: true, channelId }
 * 通过 body 通知前端。
 *
 * 调用时机：所有走 `callImageApi` 的 fetch 在 `await response.json()` 之后、
 * 业务字段解析之前。
 */
export function throwIfProxyError(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return
  const record = payload as Record<string, unknown>
  if (record._proxyError !== true) return
  const err = record.error as { message?: string } | undefined
  const msg = err?.message ?? i18next.t('proxy.upstreamFailed', { ns: 'lib' })
  throw taskFailure(
    msg,
    isContentPolicyRejection({ message: msg, payload }) ? 'content_policy' : undefined,
  )
}

/** 上游错误响应体：人话与原样载荷。载荷留给内容安全判定，只读一次 body。 */
async function readApiError(response: Response): Promise<{ message: string; payload: unknown }> {
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    try {
      const text = await response.text()
      return { message: text || `HTTP ${response.status}`, payload: text }
    } catch {
      return { message: `HTTP ${response.status}`, payload: undefined }
    }
  }
  const errJson = payload as {
    error?: { message?: string } | string
    detail?: unknown
    message?: string
  }
  let message = `HTTP ${response.status}`
  if (typeof errJson.error === 'object' && errJson.error?.message) message = errJson.error.message
  else if (typeof errJson.detail === 'string') message = errJson.detail
  else if (Array.isArray(errJson.detail))
    message = errJson.detail
      .map((item: unknown) => (typeof item === 'string' ? item : JSON.stringify(item)))
      .join('\n')
  else if (typeof errJson.error === 'string') message = errJson.error
  else if (errJson.message) message = errJson.message
  return { message, payload }
}

export async function getApiErrorMessage(response: Response): Promise<string> {
  return (await readApiError(response)).message
}

/**
 * 上游非 2xx 时抛的错。浏览器侧没有 worker 给这次失败分类，分类就在这里做——判据与 BFF
 * 侧同一个 `isContentPolicyRejection`，否则同一次拒绝出两种文案。
 */
export async function upstreamHttpError(response: Response): Promise<Error> {
  const { message, payload } = await readApiError(response)
  return taskFailure(
    message,
    isContentPolicyRejection({ status: response.status, message, payload })
      ? 'content_policy'
      : undefined,
  )
}

export function pickActualParams(source: unknown): Partial<TaskParams> {
  if (!source || typeof source !== 'object') return {}
  const record = source as Record<string, unknown>
  const actualParams: Partial<TaskParams> = {}

  if (typeof record.size === 'string') actualParams.size = record.size
  if (
    record.quality === 'auto' ||
    record.quality === 'low' ||
    record.quality === 'medium' ||
    record.quality === 'high'
  ) {
    actualParams.quality = record.quality
  }
  if (
    record.output_format === 'png' ||
    record.output_format === 'jpeg' ||
    record.output_format === 'webp' ||
    record.output_format === 'gif' ||
    record.output_format === 'svg'
  ) {
    actualParams.output_format = record.output_format
  }
  if (typeof record.output_compression === 'number')
    actualParams.output_compression = record.output_compression
  if (record.moderation === 'auto' || record.moderation === 'low')
    actualParams.moderation = record.moderation
  if (typeof record.n === 'number') actualParams.n = record.n

  return actualParams
}

export function mergeActualParams(
  ...sources: Array<Partial<TaskParams> | undefined>
): Partial<TaskParams> | undefined {
  const merged = Object.assign(
    {},
    ...sources.filter((source) => source && Object.keys(source).length),
  )
  return Object.keys(merged).length ? merged : undefined
}

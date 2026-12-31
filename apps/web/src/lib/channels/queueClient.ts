import type { StageAuthorizationSubmission } from '@image-playground/shared'
import {
  type ProjectVideoRef,
  QUEUE_TIMEOUTS,
  type QueueProvider,
  type ResultImageMeta,
  type ResultResponse,
  type StatusResponse,
  type StatusResultMeta,
  type SubmitResponse,
  type TaskErrorType,
  type VideoRequest,
  withGptImage26GifDefaults,
} from '@image-playground/shared'
import { i18next, UserFacingError } from '../../i18n'
import type { TaskParams } from '../../types'
import { normalizeApiTimeout } from '../apiProfiles'
import { authenticatedBffFetch } from '../authClient'
import { accountScope, onClientStorageScopeChange } from '../authScope'
import { getDeviceId } from '../deviceId'
import {
  canUseDirectSubmitUpload,
  DIRECT_SUBMIT_UPLOAD_MIN_BYTES,
  DIRECT_SUBMIT_UPLOAD_TIMEOUT_MS,
  evictDirectSubmitMedia,
  resolveDirectSubmitMedia,
} from '../directSubmitMediaCache'
import { reportClientError } from '../errorReporting'
import { type MediaFetchMetrics, mediaFetchStarted } from '../generationAnalytics'
import { gifFrameSize } from '../image26Format'
import {
  assertImageInputPayloadSize,
  type CallApiOptions,
  type CallApiResult,
  type DirectSubmitUploadMetrics,
  type DownloadedImage,
  getApiErrorMessage,
  getDataUrlEncodedByteSize,
} from '../imageApiShared'
import { bytesToDataUrl } from '../imageBytes'
import { warmThumbnailWorker } from '../imagePreprocessing/thumbnailWorker'
import { bffBaseUrl } from '../runtimeConfig'
import { nearestAspectRatio } from '../size'
import { ImageDeliveryError, taskCancelled, taskFailure } from '../taskError'
import { traceIdOf } from '../traceContext'
import { subscribeUserEvent, subscribeUserEventReconnect } from '../userEvents'
import type { BuiltinEdgeProfile, ProviderKind, PublicChannel } from './types'

/**
 * BFF 400 响应里 `message` 是中文的，直接显示就会把中文漏给英文用户。`error` 码是稳定的，
 * 按码取译文。这里只收会带中文 message 的那几个；其余码（配额、鉴权等）各有自己的分支。
 */
const BFF_SUBMIT_ERROR_KEYS = {
  model_unavailable: 'queue.bffModelUnavailable',
  plan_required: 'queue.bffPlanRequired',
  invalid_request: 'queue.bffInvalidRequest',
  object_storage_error: 'queue.bffStorageUnavailable',
  idempotency_key_conflict: 'queue.bffDuplicateSubmit',
  video_not_supported: 'queue.bffVideoNotSupported',
  video_params_required: 'queue.bffVideoParamsRequired',
  invalid_video_request: 'queue.bffInvalidVideoRequest',
  invalid_video_source: 'queue.bffInvalidVideoSource',
  invalid_input_image: 'queue.bffInvalidInputImage',
  stage_authorization_scope: 'queue.bffStageScope',
  stage_authorization_budget: 'queue.bffStageBudget',
  stage_authorization_inactive: 'queue.bffStageInactive',
  stage_authorization_not_found: 'queue.bffStageInactive',
  stage_authorization_attempt_conflict: 'queue.bffStageAttemptConflict',
} as const

/**
 * 提交被 BFF 拒绝时带上的稳定错误码（`{ error }`）。文案给人看，这个码给调用方分支：
 * 阶段授权按它判断要不要重试、该向智能体报哪个原因。
 */
export function submitErrorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('submitErrorCode' in error)) return undefined
  const code = (error as { submitErrorCode: unknown }).submitErrorCode
  return typeof code === 'string' ? code : undefined
}

const { POLL_BACKOFF_MS, POLL_MAX_MS } = QUEUE_TIMEOUTS
const CONFIRMING_POLL_MS = 1000
/**
 * 单次状态轮询的超时。部分运营商会把到 Cloudflare 的连接 TLS 重置或半死不活，请求既不报错也不返回，
 * 没有超时的话轮询循环就卡死在这一次 await 上，任务早已完成、卡片还在转。
 */
const POLL_REQUEST_TIMEOUT_MS = 10_000
/** 取图的「停滞」超时：响应头和每一块数据都算进展，连续这么久没有进展才放弃本次请求并重试。 */
const IMAGE_FETCH_STALL_TIMEOUT_MS = 60_000
const IMAGE_FETCH_ATTEMPTS = 3
/** 取图时最多按声明的 content-length 预分配这么多；更大的声明不信，按实际读到的增长。 */
const IMAGE_PREALLOCATE_MAX_BYTES = 64 * 1024 * 1024
/** 单张输出图的字节上限：超过按取图失败处理，防止异常响应（含声明偏小的 content-length）把内存撑爆。 */
const IMAGE_MAX_BYTES = 256 * 1024 * 1024
/** 「结果确认中」超过这么久、或整体耗时超过 WATCHDOG_ELAPSED_MS，直接问一次 GET /result 兜底。 */
const WATCHDOG_CONFIRMING_MS = 30_000
const WATCHDOG_ELAPSED_MS = 3 * 60_000
/** 兜底探测的最小间隔：每次只是一个轻量 GET，任务没好时服务端回 425。 */
const WATCHDOG_REPEAT_MS = 30_000
/** 状态轮询连续失败（网络层错误、超时、5xx 等）达到这么多次，就不等时间阈值，立刻启动 /result 兜底并提示重连。 */
const WATCHDOG_FAILING_STREAK = 3
/** 这些 4xx 明确表示任务不存在、没有权限或请求本身有误，重试没有意义；其余状态码（含 408/425/429/5xx）都当短暂错误。 */
const POLL_FATAL_STATUSES = new Set([400, 401, 403, 404, 410])

export { DIRECT_SUBMIT_UPLOAD_MIN_BYTES }

export interface PreparedDirectSubmitInputs {
  readonly inputs: string[]
  /** 仅记录本次经预签名直传替换为 `aip-media:<id>` 的下标；通知 BFF 仅对这些下标透传原字节，不改变同请求内既有云媒体的压缩策略。 */
  readonly exactIndices: number[]
}

/**
 * 登录后且服务端同时开启附件直传与精确透传握手（`directSubmitExactMedia`）时，把较大的
 * `data:image/*` 输入图经预签名 URL 直传对象存储，替换为 `aip-media:<mediaId>`，保留原数组
 * 下标顺序（视频首尾帧下标与提示词图序不变）；优先命中附参考图阶段启动的预热缓存，
 * 任意单张直传失败或超时均静默回退原始 data URL，不影响提交主流程。
 */
export async function prepareDirectSubmitInputs(
  inputs: readonly string[],
  options?: {
    readonly timeoutMs?: number
    readonly onMetrics?: (metrics: DirectSubmitUploadMetrics) => void
  },
): Promise<PreparedDirectSubmitInputs> {
  if (!inputs.length || !canUseDirectSubmitUpload()) {
    return { inputs: [...inputs], exactIndices: [] }
  }
  const started = performance.now()
  const sameAccount = accountScope()
  const timeoutMs = options?.timeoutMs ?? DIRECT_SUBMIT_UPLOAD_TIMEOUT_MS
  const resolved = await Promise.all(
    inputs.map((url) => resolveDirectSubmitMedia(url, { timeoutMs })),
  )
  if (!sameAccount()) throw new Error('media_scope_changed')
  const exactIndices: number[] = []
  let cacheHits = 0
  for (let index = 0; index < resolved.length; index += 1) {
    const item = resolved[index]!
    if (item.promoted) {
      exactIndices.push(index)
      if (item.cacheHit) cacheHits += 1
    }
  }
  options?.onMetrics?.({
    uploadMs: Math.round(performance.now() - started),
    cacheHits,
    promoted: exactIndices.length,
  })
  return {
    inputs: resolved.map((item) => item.url),
    exactIndices,
  }
}

/** 队列产出的字节地址。留在传输层，避免认证启动时提前加载用户 store。 */
export function queueOutputUrl(taskId: string, outputIndex: number): string {
  return `${bffBaseUrl()}/v1/queue/requests/${taskId}/output/${outputIndex}`
}

/** Durable project originals keep working after their queue task expires. */
export function videoOutputUrl(video: ProjectVideoRef): string {
  return video.mediaId
    ? `${bffBaseUrl()}/api/media/${video.mediaId}/content`
    : queueOutputUrl(video.taskId, video.outputIndex)
}

/**
 * Queue 模式：submit → polling → fetch metadata → fetch each image binary。
 *
 * 浏览器 ↔ BFF 全是 < 1s 短请求；BFF 用 localhost 调上游，任务多久都不受
 * 浏览器/Edge 长超时限制。
 */

export async function callQueueChannelApi(
  opts: CallApiOptions,
  profile: BuiltinEdgeProfile,
  channel: PublicChannel,
): Promise<CallApiResult> {
  const provider = toQueueProvider(channel.kind)
  if (!provider) {
    throw new UserFacingError(i18next.t('dispatch.unsupportedModel', { ns: 'lib' }))
  }
  const sameAccount = accountScope()
  let uploadCacheHits = 0
  const prepared = await prepareDirectSubmitInputs(opts.inputImageDataUrls, {
    onMetrics: (metrics) => {
      uploadCacheHits = metrics.cacheHits
      opts.onUploadMetrics?.(metrics)
    },
  })
  assertImageInputPayloadSize(
    prepared.inputs.reduce((sum, url) => sum + getDataUrlEncodedByteSize(url), 0),
  )

  const model = profile.selectedModelId
  const base = bffBaseUrl()
  const codexCli = Boolean(channel.defaults.codexCli)

  let requestId: string
  try {
    requestId = await submit(
      base,
      provider,
      model,
      { ...opts, inputImageDataUrls: prepared.inputs },
      codexCli,
      opts.clientRequestId,
      prepared.exactIndices,
    )
  } catch (error) {
    if (prepared.exactIndices.length > 0 && submitErrorCodeOf(error) === 'invalid_input_image') {
      evictDirectSubmitMedia(opts.inputImageDataUrls)
      // 首次提交等待期间若已切账号，禁止把旧账号的图片与提示词重发到新账号。
      if (!sameAccount()) throw new Error('media_scope_changed')
      // 缓存命中的媒体可能因客户端时钟偏差在服务端提前过期：淘汰缓存后用原始内联字节原样重试一次，
      // 沿用同一个 clientRequestId（上次 400 未建任务，不会双扣费）。
      if (uploadCacheHits > 0) {
        assertImageInputPayloadSize(
          opts.inputImageDataUrls.reduce((sum, url) => sum + getDataUrlEncodedByteSize(url), 0),
        )
        requestId = await submit(base, provider, model, opts, codexCli, opts.clientRequestId, [])
      } else {
        throw error
      }
    } else {
      throw error
    }
  }
  opts.onQueueSubmitted?.(requestId)
  return await pollAndFetch(channel, base, requestId, opts)
}

/**
 * 刷新页面恢复路径：跳过 submit，用持久化的 requestId 直接 poll+fetch。
 */
export async function resumeQueueChannelApi(
  opts: CallApiOptions,
  _profile: BuiltinEdgeProfile,
  channel: PublicChannel,
  requestId: string,
): Promise<CallApiResult> {
  // 校验 kind 合法但 resume 本身只用 channel + requestId — provider/opts/profile
  // 仅为跟 callQueueChannelApi 保持调用签名一致，恢复路径不需要重新构造请求。
  if (!toQueueProvider(channel.kind)) {
    throw new UserFacingError(i18next.t('dispatch.unsupportedModel', { ns: 'lib' }))
  }
  return await pollAndFetch(channel, bffBaseUrl(), requestId, opts)
}

async function pollAndFetch(
  channel: PublicChannel,
  base: string,
  requestId: string,
  opts: CallApiOptions,
): Promise<CallApiResult> {
  // poll 拿到 completed 时 status response 已经内联了 meta（BFF 新协议）；缺失时
  // 才回退到 GET /result。少一次 RTT 是常态路径，fallback 走旧 BFF 版本。
  const current = accountScope()
  const inlined = await poll(base, requestId, opts.onQueueStatus, true)
  if (!current()) throw new DOMException('Account changed', 'AbortError')
  return fetchCompletedImages(
    base,
    requestId,
    normalizeApiTimeout(channel.defaults.timeout),
    opts.onFirstImage,
    inlined,
  )
}

/** 原任务已完成。模型下架、配置变化都不影响按任务号取回结果。 */
export function reloadQueueImages(
  requestId: string,
  onFirstImage?: CallApiOptions['onFirstImage'],
): Promise<CallApiResult> {
  return fetchCompletedImages(bffBaseUrl(), requestId, normalizeApiTimeout(undefined), onFirstImage)
}

async function fetchCompletedImages(
  base: string,
  requestId: string,
  timeoutSeconds: number,
  onFirstImage: CallApiOptions['onFirstImage'],
  inlined?: StatusResultMeta | ResultResponse,
): Promise<CallApiResult> {
  // 工作台直接存二进制。仅在画布等消费者读取 images 时编码一次。
  const finishFetch = mediaFetchStarted(requestId)
  const downloadController = new AbortController()
  const unsubscribe = onClientStorageScopeChange(() => downloadController.abort())
  const timeoutMs = timeoutSeconds * 1000
  const deadline = performance.now() + timeoutMs
  const timer = setTimeout(() => downloadController.abort(), timeoutMs)
  const metrics: MediaFetchMetrics = { direct_count: 0, fallback_count: 0, output_bytes: 0 }
  try {
    const meta =
      inlined ?? (await fetchResultMeta(base, requestId, downloadController.signal, true))
    if (!meta.images) throw new Error('missing_completed_image_list')
    if (meta.images.length === 0) {
      throw new ImageDeliveryError(new Error('empty_completed_result'), 'unavailable')
    }
    if (onFirstImage) warmThumbnailWorker()
    const { signal } = downloadController
    const candidate =
      onFirstImage &&
      meta.images.find(
        (image) =>
          image.preview &&
          image.direct &&
          image.preview.bytes > 0 &&
          image.preview.bytes <= 512 * 1024 &&
          image.preview.bytes < image.direct.bytes,
      )
    const previewController = candidate ? new AbortController() : undefined
    const offer = (image: DownloadedImage) => {
      if (!onFirstImage || signal.aborted) return
      const show = onFirstImage
      onFirstImage = undefined
      previewController?.abort()
      show(image)
    }
    if (candidate?.preview && previewController) {
      signal.throwIfAborted()
      signal.addEventListener('abort', () => previewController.abort(), { once: true })
      const previewSignal = previewController.signal
      const preview = candidate.preview
      const previewTimer = setTimeout(() => {
        void fetchArchivedPreview(base, requestId, candidate.index, preview, previewSignal, metrics)
          .then((image) => {
            if (image && !previewSignal.aborted) offer(image)
          })
          .catch(() => {
            if (!previewSignal.aborted) metrics.preview_source = 'failed'
          })
      }, 1200)
      previewSignal.addEventListener('abort', () => clearTimeout(previewTimer), { once: true })
    }
    const downloadedImages = await Promise.all(
      meta.images.map(async (image, position) => {
        let result: DownloadedImage | undefined
        const timing = position === 0 ? metrics : undefined
        if (image.direct && performance.now() < bypassDirectUntil) {
          metrics.bypass_count = (metrics.bypass_count ?? 0) + 1
          if (timing) timing.direct_failure = 'cooldown'
        } else if (image.direct) {
          // 取元信息也消耗总期限，直连和宽限合计最多使用剩余时间的一半。
          const directBudget = Math.max(0, (deadline - performance.now()) / 2)
          result = await downloadDirectImage(image.direct, image.mime, signal, directBudget, timing)
          if (result) metrics.direct_count++
          else metrics.fallback_count++
          signal.throwIfAborted()
          if (timing) updateDirectHealth(timing.direct_failure)
        }
        if (!result) {
          const started = performance.now()
          try {
            result = await fetchImageBytes(base, requestId, image.index, image.mime, signal, {
              completedResult: true,
              timing,
              started,
            })
          } finally {
            if (timing) timing.proxy_ms = Math.round(performance.now() - started)
          }
        }
        signal.throwIfAborted()
        offer(result)
        metrics.output_bytes += result.bytes.byteLength
        return result
      }),
    )
    signal.throwIfAborted()
    finishFetch?.(downloadedImages.length, metrics)
    let dataUrls: string[] | undefined
    const revisedPrompts = meta.images.map((m) => m.revised_prompt)
    const actualParams = narrowActualParams(meta.actual_params)
    return {
      downloadedImages,
      get images() {
        return (dataUrls ??= downloadedImages.map(({ bytes, mime }) => bytesToDataUrl(bytes, mime)))
      },
      ...(meta.degrade_notice ? { degradeNotice: meta.degrade_notice } : {}),
      revisedPrompts,
      actualParams,
      actualParamsList: meta.images.map(() => actualParams),
      ...(meta.raw_image_urls?.length ? { rawImageUrls: meta.raw_image_urls } : {}),
      ...(meta.partial_failure ? { partialFailure: meta.partial_failure } : {}),
    }
  } catch (cause) {
    downloadController.abort()
    finishFetch?.(undefined, metrics)
    if (cause instanceof ImageDeliveryError) throw cause
    throw new ImageDeliveryError(cause)
  } finally {
    clearTimeout(timer)
    unsubscribe()
  }
}

// 单批只争取一份首图。直连无响应时走独立的小图代理，不占原图重试次数。
async function fetchArchivedPreview(
  base: string,
  requestId: string,
  index: number,
  preview: NonNullable<ResultImageMeta['preview']>,
  signal: AbortSignal,
  metrics: MediaFetchMetrics,
) {
  const started = performance.now()
  const direct = metrics.direct_failure
    ? undefined
    : await downloadDirectImage(preview, 'image/webp', signal, 1200)
  signal.throwIfAborted()
  const image =
    direct ??
    (await withStallTimeout(
      4000,
      signal,
      async (inner, touch) => {
        const response = await authenticatedBffFetch(
          `${base}/v1/queue/requests/${requestId}/preview/${index}`,
          { signal: inner },
        )
        if (
          response.status !== 200 ||
          response.headers.get('content-type')?.split(';')[0] !== 'image/webp'
        ) {
          await response.body?.cancel()
          return
        }
        touch()
        const bytes = await readBodyWithProgress(response, touch, preview.bytes)
        if (bytes.length === preview.bytes) return { bytes, mime: 'image/webp' }
      },
      6000,
    ))
  signal.throwIfAborted()
  metrics.preview_ms = Math.round(performance.now() - started)
  metrics.preview_source = image ? (direct ? 'direct' : 'proxy') : 'failed'
  return image
}
// 同一页面连续两单连不上存储才短暂退避。单张过期、类型不符不影响后续任务。
let directFailures = 0
let bypassDirectUntil = 0
onClientStorageScopeChange(() => {
  directFailures = 0
  bypassDirectUntil = 0
})

function updateDirectHealth(failure: MediaFetchMetrics['direct_failure']) {
  if (failure !== 'network' && failure !== 'stall' && failure !== 'deadline') {
    directFailures = 0
    if (!failure) bypassDirectUntil = 0
    return
  }
  if (++directFailures >= 2) {
    bypassDirectUntil = performance.now() + 45_000
    directFailures = 0
  }
}

/** 签名只用于本次匿名 GET。直连没有进展时尽早交还原取图路径，整个过程共用下载期限。 */
async function downloadDirectImage(
  { url, bytes }: NonNullable<ResultImageMeta['direct']>,
  mime: string,
  signal: AbortSignal,
  budgetMs: number,
  timing?: MediaFetchMetrics,
): Promise<DownloadedImage | undefined> {
  const started = performance.now()
  let received = 0
  const fail = (reason: NonNullable<MediaFetchMetrics['direct_failure']>) => {
    if (timing) timing.direct_failure = reason
    return undefined
  }
  if (
    !url.startsWith('https://') ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    bytes > IMAGE_MAX_BYTES
  )
    return fail('invalid')
  try {
    return await withStallTimeout(
      4000,
      signal,
      async (inner, touch) => {
        const res = await fetch(url, {
          signal: inner,
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
          cache: 'no-store',
        })
        inner.throwIfAborted()
        if (timing) {
          timing.direct_headers_ms = Math.round(performance.now() - started)
          timing.direct_status = res.status
        }
        if (res.status !== 200 || res.headers.get('content-type')?.split(';')[0]?.trim() !== mime) {
          await res.body?.cancel()
          return fail(res.status !== 200 ? 'http' : 'mime')
        }
        touch()
        const data = await readBodyWithProgress(
          res,
          (length) => {
            inner.throwIfAborted()
            if (!received && timing)
              timing.direct_first_byte_ms = Math.round(performance.now() - started)
            received = length
            touch()
          },
          bytes,
        )
        inner.throwIfAborted()
        return data.byteLength === bytes ? { bytes: data, mime } : fail('length')
      },
      Math.min(12_000, budgetMs),
      () => (received >= bytes / 2 ? Math.min(12_000, started + budgetMs - performance.now()) : 0),
    )
  } catch (error) {
    // 网络异常可能包含签名，埋点只使用固定枚举。
    signal.throwIfAborted()
    if (error instanceof RequestTimeoutError) return fail(error.deadline ? 'deadline' : 'stall')
    return fail(error instanceof UserFacingError ? 'length' : 'network')
  } finally {
    if (timing) timing.direct_ms = Math.round(performance.now() - started)
  }
}

/** 把 channel.kind 归一化到 BFF queue 协议的 provider 维度。 */
export function toQueueProvider(kind: ProviderKind): QueueProvider | null {
  if (kind === 'openai-compat' || kind === 'openai-queue') return 'openai-compat'
  if (kind === 'gemini' || kind === 'gemini-queue') return 'gemini'
  return null
}

async function submit(
  base: string,
  provider: QueueProvider,
  model: string,
  opts: CallApiOptions,
  codexCli: boolean,
  clientRequestId: string | undefined,
  exactInputIndices: readonly number[] = [],
): Promise<string> {
  // 防改写只传意图，由 BFF 在选定网关后添加；codex CLI 模式仍不传 quality。
  const body: Record<string, unknown> = {
    prompt: opts.prompt,
    device_id: getDeviceId(),
  }
  if (opts.params.size && opts.params.size !== 'auto') body.size = opts.params.size
  if (!codexCli && opts.params.quality && opts.params.quality !== 'auto')
    body.quality = opts.params.quality

  // 协议族决定上游 body 里哪些字段要带。改这里要同时看参数卡片，避免界面有开关、请求里没有。
  if (provider === 'openai-compat') {
    body.no_rewrite = opts.params.no_rewrite
    body.output_format = opts.params.output_format
    body.moderation = opts.params.moderation
    if (
      (opts.params.output_format === 'jpeg' || opts.params.output_format === 'webp') &&
      opts.params.output_compression != null
    ) {
      body.output_compression = opts.params.output_compression
    }
    if (opts.params.output_format === 'gif') {
      // 帧尺寸和标准画质以动图自己的参数为准，自定义宽高失焦不能把 816 写回来。
      // 设置卡把没点过的帧数显示成 6 帧、200ms；这里发出同一组数，省略不再被服务端当成非法帧数。
      const gif = withGptImage26GifDefaults({
        size: gifFrameSize(opts.params.size),
        frame_count: opts.params.frame_count,
        frame_duration_ms: opts.params.frame_duration_ms,
        output_format: 'gif',
      })
      body.size = gif.size
      body.quality = 'medium'
      body.frame_count = gif.frame_count
      body.frame_duration_ms = gif.frame_duration_ms
      body.n = 1
    }
    if (opts.params.output_format === 'svg') {
      body.quality = 'medium'
      body.n = 1
    }
  } else if (provider === 'gemini') {
    const aspectRatio = opts.params.gemini_aspect_ratio ?? nearestAspectRatio(opts.params.size)
    if (aspectRatio) body.aspect_ratio = aspectRatio
    if (opts.params.gemini_image_size) body.image_size = opts.params.gemini_image_size
    if (opts.params.gemini_thinking_level) body.thinking_level = opts.params.gemini_thinking_level
  }
  if (
    opts.params.output_format !== 'gif' &&
    opts.params.output_format !== 'svg' &&
    opts.params.n &&
    opts.params.n > 1
  )
    body.n = opts.params.n
  if (opts.inputImageDataUrls.length) body.input_images = opts.inputImageDataUrls
  if (exactInputIndices.length) body.exact_input_indices = exactInputIndices
  if (opts.outputRetention) body.output_retention = opts.outputRetention
  if (opts.stageAuthorization) body.stage_authorization = opts.stageAuthorization
  if (opts.maskDataUrl) body.mask = opts.maskDataUrl
  if (clientRequestId) body.client_request_id = clientRequestId

  return await postSubmit(base, provider, model, body)
}

/** 提交请求遇到断网时自动重试的次数（不含第一次）。重试沿用同一个请求体，也就沿用同一个幂等键。 */
const SUBMIT_NETWORK_RETRIES = 2
const SUBMIT_RETRY_DELAYS_MS = [0, 200] as const

function isRetryableSubmitNetworkError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    /failed to fetch|networkerror|load failed|network request failed/i.test(error.message)
  )
}

async function postSubmitFetch(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await authenticatedBffFetch(url, init)
    } catch (error) {
      if (!isRetryableSubmitNetworkError(error) || attempt >= SUBMIT_NETWORK_RETRIES) throw error
      const delay = SUBMIT_RETRY_DELAYS_MS[Math.min(attempt, SUBMIT_RETRY_DELAYS_MS.length - 1)]!
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

/** submit 的 POST 与错误归一化。视频提交与图片提交共用，402 / 429 语义必须一致。 */
async function postSubmit(
  base: string,
  provider: QueueProvider,
  model: string,
  body: Record<string, unknown>,
): Promise<string> {
  const url = `${base}/v1/queue/${provider}/${encodeURIComponent(model)}/submit`
  const res = await postSubmitFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 402) {
    const json = (await res.json().catch(() => null)) as {
      error?: string
      required?: number
      available?: number
    } | null
    if (json?.error === 'insufficient_credits') {
      const err = new UserFacingError(
        i18next.t('queue.insufficientCredits', { ns: 'lib' }),
      ) as Error & {
        insufficientCredits: true
        required?: number
        available?: number
      }
      err.insufficientCredits = true
      if (typeof json.required === 'number') err.required = json.required
      if (typeof json.available === 'number') err.available = json.available
      throw err
    }
  }
  if (!res.ok) {
    // BFF 的 400 里 message 是中文的（`该模型不支持视频生成` 之类），它会直接显示给用户。
    // 前端按稳定的 error 码取译文，认不出来的码才退回服务端原文。克隆一份读，
    // 别把下面 429 分支和 getApiErrorMessage 要用的 body 吃掉。
    const coded = res.clone()
    if (res.status === 429) {
      const json = (await res.json().catch(() => null)) as {
        error?: string
        reset_at?: string
        quota?: number
      } | null
      if (json?.error === 'daily_quota_exceeded') {
        const exhausted =
          typeof json.quota === 'number' && Number.isSafeInteger(json.quota) && json.quota >= 0
            ? i18next.t('queue.dailyQuotaUsed', { ns: 'lib', quota: json.quota })
            : i18next.t('queue.dailyQuotaExhausted', { ns: 'lib' })
        const err = new UserFacingError(
          i18next.t('queue.quotaResetHint', { ns: 'lib', exhausted }),
        ) as Error & {
          quotaExceeded: boolean
          resetAt?: string
        }
        err.quotaExceeded = true
        if (json.reset_at) err.resetAt = json.reset_at
        throw err
      }
    }
    const rejection = (await coded.json().catch(() => null)) as {
      error?: string
      request_id?: unknown
    } | null
    const code = rejection?.error
    // 几秒内同样内容的重复提交，服务端不另建任务，回的是已受理那条的 id：照常轮询它，
    // 结果照常出来，也不会再扣一次。
    if (
      res.status === 409 &&
      code === 'duplicate_submission' &&
      typeof rejection?.request_id === 'string' &&
      rejection.request_id
    ) {
      return rejection.request_id
    }
    // `as const` 不能省：退化成 `string` 就过不了 t() 的字面量 key 检查，
    // 拼错的 key 也就不会在 typecheck 红了。
    const localized =
      code && code in BFF_SUBMIT_ERROR_KEYS
        ? BFF_SUBMIT_ERROR_KEYS[code as keyof typeof BFF_SUBMIT_ERROR_KEYS]
        : undefined
    const reason = localized ? i18next.t(localized, { ns: 'lib' }) : await getApiErrorMessage(res)
    const err = new UserFacingError(
      i18next.t('queue.submitFailed', { ns: 'lib', reason }),
    ) as Error & {
      submitErrorCode?: string
      taskErrorType?: TaskErrorType
    }
    if (code) err.submitErrorCode = code
    // 提交被拒时任务还没建成，轮询路径上的 error.type 不会出现。分类跟着这次错误走，
    // 详情里的 errorType 才不会一直是 null。
    if (code === 'invalid_request' || code === 'model_unavailable') err.taskErrorType = code
    throw err
  }
  const json = (await res.json()) as SubmitResponse
  if (!json.request_id)
    throw new UserFacingError(i18next.t('queue.submitMissingRequestId', { ns: 'lib' }))
  return json.request_id
}

export interface VideoSubmitInput {
  stageAuthorization?: StageAuthorizationSubmission
  channel: PublicChannel
  model: string
  prompt: string
  video: VideoRequest
  /** 首帧在 index 0、尾帧在 index 1；video 里的下标指向这个数组。 */
  inputImageDataUrls: string[]
  clientRequestId: string
}

export async function submitVideoRequest(input: VideoSubmitInput): Promise<string> {
  const provider = toQueueProvider(input.channel.kind)
  if (!provider) {
    throw new UserFacingError(
      i18next.t('queue.unsupportedKindVideo', { ns: 'lib', kind: input.channel.kind }),
    )
  }
  const sameAccount = accountScope()
  let uploadCacheHits = 0
  const prepared = await prepareDirectSubmitInputs(input.inputImageDataUrls, {
    onMetrics: (metrics) => {
      uploadCacheHits = metrics.cacheHits
    },
  })
  assertImageInputPayloadSize(
    prepared.inputs.reduce((sum, url) => sum + getDataUrlEncodedByteSize(url), 0),
  )
  const buildBody = (inputs: readonly string[], exactIndices: readonly number[]) => {
    const body: Record<string, unknown> = {
      prompt: input.prompt,
      device_id: getDeviceId(),
      video: input.video,
      client_request_id: input.clientRequestId,
    }
    if (inputs.length) body.input_images = inputs
    if (exactIndices.length) body.exact_input_indices = exactIndices
    if (input.stageAuthorization) body.stage_authorization = input.stageAuthorization
    return body
  }
  try {
    return await postSubmit(
      bffBaseUrl(),
      provider,
      input.model,
      buildBody(prepared.inputs, prepared.exactIndices),
    )
  } catch (error) {
    if (prepared.exactIndices.length > 0 && submitErrorCodeOf(error) === 'invalid_input_image') {
      evictDirectSubmitMedia(input.inputImageDataUrls)
      if (!sameAccount()) throw new Error('media_scope_changed')
      if (uploadCacheHits > 0) {
        assertImageInputPayloadSize(
          input.inputImageDataUrls.reduce((sum, url) => sum + getDataUrlEncodedByteSize(url), 0),
        )
        return await postSubmit(
          bffBaseUrl(),
          provider,
          input.model,
          buildBody(input.inputImageDataUrls, []),
        )
      }
    }
    throw error
  }
}

/**
 * 只等到 completed 并交出输出元信息。视频字节不落 IndexedDB —— 播放由 <video>
 * 直接打 BFF 输出端点，这里拉一遍只会把 mp4 读进内存又丢掉。
 */
export async function awaitQueueOutputs(
  requestId: string,
  onStatus?: CallApiOptions['onQueueStatus'],
): Promise<ResultImageMeta[]> {
  const base = bffBaseUrl()
  const inlined = await poll(base, requestId, onStatus)
  const meta = inlined ?? (await fetchResultMeta(base, requestId))
  if (!meta.images?.length) {
    throw new UserFacingError(i18next.t('queue.noOutput', { ns: 'lib' }))
  }
  return meta.images
}

type PollOutcome =
  | { kind: 'done'; result: StatusResultMeta | undefined }
  | { kind: 'failed'; message: string; errorType?: TaskErrorType }
  | { kind: 'cancelled' }
  | { kind: 'pending'; phase?: StatusResponse['phase'] }
  /** 请求超时，或页面回到前台/恢复联网时被主动中止：照常立即重试。 */
  | { kind: 'timeout'; woken: boolean }
  /** 短暂错误（网络层失败、被拦截、离线、5xx、425 等）：只退避重试，不让卡片失败 */
  | { kind: 'transient'; error: unknown }
  /** 确定性错误（400/401/403/404/410），立即放弃 */
  | { kind: 'fatal'; message: string }

class RequestTimeoutError extends Error {
  override name = 'TimeoutError'
  constructor(
    message: string,
    readonly deadline = false,
  ) {
    super(message)
  }
}

function errorNameOf(error: unknown): string | undefined {
  const name = error !== null && typeof error === 'object' ? Reflect.get(error, 'name') : undefined
  return typeof name === 'string' ? name : undefined
}

function isAbortError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && Reflect.get(error, 'name') === 'AbortError'
}

/**
 * 给一次请求套停滞超时：`ms` 内没有 `touch()` 就中止并抛 TimeoutError。同时与 `run` 竞争，
 * 所以即使底层 fetch 不响应 signal（半死连接）也能及时返回，`outer` 中止时抛 AbortError。
 */
async function withStallTimeout<T>(
  ms: number,
  outer: AbortSignal | undefined,
  run: (signal: AbortSignal, touch: () => void) => Promise<T>,
  budgetMs?: number,
  progressGrace?: () => number,
): Promise<T> {
  if (outer?.aborted) throw new DOMException('Aborted', 'AbortError')
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let fail: ((error: unknown) => void) | undefined
  const guard = new Promise<never>((_resolve, reject) => {
    fail = reject
  })
  const expire = (limit: number, absolute = false) => {
    const error = new RequestTimeoutError(`request timed out after ${limit}ms`, absolute)
    controller.abort(error)
    fail?.(error)
  }
  let deadline: ReturnType<typeof setTimeout> | undefined
  if (budgetMs !== undefined) {
    deadline = setTimeout(() => {
      const extra = progressGrace?.() ?? 0
      if (extra > 0) deadline = setTimeout(expire, extra, budgetMs + extra, true)
      else expire(budgetMs, true)
    }, budgetMs)
  }
  const arm = () => {
    if (controller.signal.aborted) return
    clearTimeout(timer)
    timer = setTimeout(expire, ms, ms)
  }
  const onOuterAbort = () => {
    const error = new DOMException('Aborted', 'AbortError')
    controller.abort(error)
    fail?.(error)
  }
  outer?.addEventListener('abort', onOuterAbort, { once: true })
  arm()
  const work = run(controller.signal, arm)
  // race 落败后 work 可能晚些 reject，别变成未处理的 rejection。
  work.catch(() => undefined)
  try {
    return await Promise.race([work, guard])
  } finally {
    clearTimeout(timer)
    clearTimeout(deadline)
    outer?.removeEventListener('abort', onOuterAbort)
  }
}

type QueueStallStage =
  | 'poll-timeout'
  | 'poll-failing'
  | 'watchdog-result'
  | 'poll-exhausted'
  | 'image-timeout'
  | 'image-exhausted'

/**
 * 单次超时自动重试或兜底成功属于可自愈遥测，只落 BFF client_errors 与服务端日志；
 * 只有轮询或取图重试真正耗尽、用户侧失败时才同步进 PostHog Error Tracking。
 */
const POSTHOG_QUEUE_STALL_STAGES = new Set<QueueStallStage>(['poll-exhausted', 'image-exhausted'])

/**
 * 兜底上报：超时/兜底命中说明某条链路有问题，让运营后台看得到。reportClientError 自带去重
 * （同一页面同一 stage 最多 3 条）与总量上限，这里不再额外加节流。
 */
function reportQueueStall(
  stage: QueueStallStage,
  requestId: string,
  detail: Record<string, unknown>,
): void {
  try {
    reportClientError(
      'error',
      new Error(`queue ${stage}`),
      {
        operation: 'queue.stall',
        stage,
        taskId: requestId,
        online: typeof navigator === 'undefined' ? undefined : navigator.onLine,
        ...detail,
      },
      { posthog: POSTHOG_QUEUE_STALL_STAGES.has(stage) },
    )
  } catch {
    // 上报本身不能影响生成流程。
  }
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

/**
 * 轮询的「叫醒」：页面回到前台、网络恢复时，立刻结束当前等待，并中止卡了一阵的在途请求，
 * 马上重新问一次——后台标签页的定时器会被节流，睡眠中的连接也常在这时已经断了。
 * 请求在后台发起或中途切入后台时一并记下，避免后台节流/挂起造成的超时误报为故障。
 * 服务端推来这条任务的终态（或事件流断线重连，可能漏推）时同样叫醒；推不到就按退避轮询。
 */
function createPollWake(requestId: string) {
  let wakeSleep: (() => void) | undefined
  let inflight:
    | { controller: AbortController; startedAt: number; backgrounded: boolean }
    | undefined
  let pending = false
  const wake = () => {
    pending = true
    wakeSleep?.()
    // 刚发出的请求不必中止；已经挂了一阵的才换一条新连接重来。
    if (inflight && Date.now() - inflight.startedAt >= 2000) inflight.controller.abort()
  }
  const onVisibility = () => {
    if (isDocumentHidden()) {
      if (inflight) inflight.backgrounded = true
      return
    }
    if (document.visibilityState === 'visible') wake()
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  if (typeof window !== 'undefined') window.addEventListener('online', wake)
  const unsubscribeSettled = subscribeUserEvent('task_settled', (event) => {
    if (event.taskId === requestId) wake()
  })
  const unsubscribeReconnect = subscribeUserEventReconnect(wake)
  return {
    sleep(ms: number): Promise<void> {
      if (pending) {
        pending = false
        return Promise.resolve()
      }
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer)
          wakeSleep = undefined
          pending = false
          resolve()
        }
        const timer = setTimeout(done, ms)
        wakeSleep = done
      })
    },
    beginRequest() {
      const controller = new AbortController()
      const current = { controller, startedAt: Date.now(), backgrounded: isDocumentHidden() }
      inflight = current
      return current
    },
    endRequest(): void {
      inflight = undefined
    },
    dispose(): void {
      unsubscribeSettled()
      unsubscribeReconnect()
      if (typeof document !== 'undefined')
        document.removeEventListener('visibilitychange', onVisibility)
      if (typeof window !== 'undefined') window.removeEventListener('online', wake)
    },
  }
}

type PollWake = ReturnType<typeof createPollWake>

/** 每次状态查询和兜底探测各用一个 ID。放在查询参数里，避免给跨域 GET 增加预检。 */
class PollRequest {
  private readonly id = crypto.randomUUID()
  private readonly startedAt = performance.now()
  private headersAt?: number
  private response?: Response

  constructor(private readonly directImages = false) {}

  async fetch(url: string, signal: AbortSignal, touch: () => void): Promise<Response> {
    const direct = this.directImages ? '&direct=1' : ''
    const res = await authenticatedBffFetch(`${url}?pollRequestId=${this.id}${direct}`, { signal })
    signal.throwIfAborted()
    this.headersAt = performance.now()
    this.response = res
    touch()
    return res
  }

  diagnostics(attempt: number, outcome?: PollOutcome) {
    const now = performance.now()
    const timeout = outcome?.kind === 'timeout'
    const error = outcome?.kind === 'transient' ? outcome.error : undefined
    let failureKind: 'timeout' | 'http' | 'decode' | 'network' | undefined
    if (timeout) failureKind = 'timeout'
    else if (outcome?.kind === 'transient') {
      if (this.response && !this.response.ok) failureKind = 'http'
      else failureKind = error instanceof SyntaxError ? 'decode' : 'network'
    }
    return {
      pollRequestId: this.id,
      attempt,
      headersMs: Math.round((this.headersAt ?? now) - this.startedAt),
      bodyMs: this.headersAt === undefined ? undefined : Math.round(now - this.headersAt),
      visibility: typeof document === 'undefined' ? undefined : document.visibilityState,
      httpStatus: this.response?.status,
      traceId: this.response && traceIdOf(this.response),
      failureKind,
      errorName: timeout ? 'TimeoutError' : errorNameOf(error),
    }
  }
}

async function classifyPollResponse(
  url: string,
  request: PollRequest,
  wake: PollWake,
): Promise<PollOutcome> {
  const current = wake.beginRequest()
  try {
    return await withStallTimeout(
      POLL_REQUEST_TIMEOUT_MS,
      current.controller.signal,
      async (signal, touch) => {
        let res: Response
        try {
          res = await request.fetch(url, signal, touch)
        } catch (err) {
          if (signal.aborted) throw err
          return { kind: 'transient', error: err } satisfies PollOutcome
        }
        if (!res.ok) {
          if (!POLL_FATAL_STATUSES.has(res.status))
            return { kind: 'transient', error: new Error(`BFF status ${res.status}`) } as const
          return { kind: 'fatal', message: await getApiErrorMessage(res) } as const
        }
        const json = (await res.json()) as StatusResponse
        if (json.status === 'completed') return { kind: 'done', result: json.result } as const
        if (json.status === 'failed')
          return {
            kind: 'failed',
            message: json.error?.message ?? i18next.t('queue.taskFailed', { ns: 'lib' }),
            // 分类跟着失败一起带走：界面按它出文案，服务端那句英文只留给「复制完整错误」。
            ...(json.error?.type ? { errorType: json.error.type } : {}),
          } as const
        if (json.status === 'cancelled') return { kind: 'cancelled' } as const
        return { kind: 'pending', phase: json.phase } as const
      },
    )
  } catch (err) {
    if (err instanceof RequestTimeoutError) {
      return { kind: 'timeout', woken: current.backgrounded || isDocumentHidden() }
    }
    if (isAbortError(err)) return { kind: 'timeout', woken: true }
    return { kind: 'transient', error: err }
  } finally {
    wake.endRequest()
  }
}

/**
 * 兜底探测：直接问一次 GET /result。完成就交出结果；失败/取消按终态抛出；
 * 没好（425）、网络错误、超时一律当没拿到，交还给主轮询继续。
 */
async function probeResultMeta(
  base: string,
  requestId: string,
  request: PollRequest,
): Promise<ResultResponse | undefined> {
  let json: ResultResponse
  try {
    json = await withStallTimeout(POLL_REQUEST_TIMEOUT_MS, undefined, async (signal, touch) => {
      const res = await request.fetch(`${base}/v1/queue/requests/${requestId}`, signal, touch)
      if (!res.ok) throw new Error(`BFF result ${res.status}`)
      return (await res.json()) as ResultResponse
    })
  } catch {
    return undefined
  }
  if (json.status === 'completed') return json
  if (json.status === 'failed') {
    throw taskFailure(
      json.error?.message ?? i18next.t('queue.taskFailed', { ns: 'lib' }),
      json.error?.type,
    )
  }
  if (json.status === 'cancelled') throw taskCancelled(i18next.t('queue.cancelled', { ns: 'lib' }))
  return undefined
}

/**
 * 返回 completed 时附带的 result meta（新 BFF 内联），缺失则回 undefined 让调用方
 * 回退 GET /result。
 */
async function poll(
  base: string,
  requestId: string,
  onStatus?: CallApiOptions['onQueueStatus'],
  directImages = false,
): Promise<StatusResultMeta | ResultResponse | undefined> {
  const url = `${base}/v1/queue/requests/${requestId}/status`
  const startedAt = Date.now()
  const deadline = startedAt + POLL_MAX_MS
  let failingStreak = 0
  let lastTransientError: unknown = null

  let phase: StatusResponse['phase'] | undefined
  let confirmingSince: number | undefined
  let lastProbeAt = 0
  let reconnectingShown = false
  let lastPollDiagnostics: ReturnType<PollRequest['diagnostics']> | undefined
  const wake = createPollWake(requestId)
  try {
    for (let attempt = 0; Date.now() < deadline; attempt++) {
      const backoff = POLL_BACKOFF_MS[Math.min(attempt, POLL_BACKOFF_MS.length - 1)]!
      // 「结果确认中」只剩入库几秒：退避已涨到 5 s 的话，图早好了还要干等一轮，这一段按 1 s 看。
      await wake.sleep(phase === 'confirming' ? Math.min(backoff, CONFIRMING_POLL_MS) : backoff)
      const request = new PollRequest(directImages)
      const outcome = await classifyPollResponse(url, request, wake)
      lastPollDiagnostics = request.diagnostics(attempt + 1, outcome)

      switch (outcome.kind) {
        case 'done':
          return outcome.result
        case 'failed':
          throw taskFailure(outcome.message, outcome.errorType)
        case 'cancelled':
          throw taskCancelled(i18next.t('queue.cancelled', { ns: 'lib' }))
        case 'fatal':
          throw Object.assign(new UserFacingError(i18next.t('queue.statusFailed', { ns: 'lib' })), {
            cause: outcome.message,
          })
        case 'timeout':
          // 超时算短暂错误：一直连不上时轮询不放弃，直到 POLL_MAX_MS。主动叫醒中止的不算失败。
          if (!outcome.woken) {
            failingStreak++
            reportQueueStall('poll-timeout', requestId, {
              ...request.diagnostics(attempt + 1, outcome),
              phase,
              elapsedMs: Date.now() - startedAt,
            })
          }
          break
        case 'transient':
          // 网络层失败（被拦截、断网、5xx、425）：只退避重试，绝不因此判任务失败——任务在服务端
          // 可能早就完成了。真正的终态只认服务端明确给的 failed/cancelled 或确定性 4xx。
          // 1 s 只给拿到「确认中」之后的那一下；连不上时照常退避，别把重启/断网的容忍时长压没了。
          phase = undefined
          failingStreak++
          lastTransientError = outcome.error
          break
        case 'pending':
          if (outcome.phase === 'confirming') confirmingSince ??= Date.now()
          else confirmingSince = undefined
          phase = outcome.phase
          if (outcome.phase) onStatus?.(outcome.phase)
          failingStreak = 0
          reconnectingShown = false
          lastTransientError = null
          break
      }

      // 状态轮询接连失败：卡片给个非终态的「重新连接中」，并记一条上报；同一段连续失败只提示一次。
      if (failingStreak >= WATCHDOG_FAILING_STREAK && !reconnectingShown) {
        reconnectingShown = true
        onStatus?.('reconnecting')
        reportQueueStall('poll-failing', requestId, {
          phase,
          elapsedMs: Date.now() - startedAt,
          streak: failingStreak,
          ...request.diagnostics(attempt + 1, outcome),
        })
      }

      // 兜底：状态轮询接连失败、确认中卡太久、或整体远超正常耗时，别只等 /status，直接问 /result。
      const now = Date.now()
      const stalled =
        failingStreak >= WATCHDOG_FAILING_STREAK ||
        (confirmingSince !== undefined && now - confirmingSince >= WATCHDOG_CONFIRMING_MS) ||
        now - startedAt >= WATCHDOG_ELAPSED_MS
      if (stalled && now - lastProbeAt >= WATCHDOG_REPEAT_MS) {
        lastProbeAt = now
        const probe = new PollRequest(directImages)
        const meta = await probeResultMeta(base, requestId, probe)
        if (meta) {
          reportQueueStall('watchdog-result', requestId, {
            ...probe.diagnostics(attempt + 1),
            phase,
            elapsedMs: Date.now() - startedAt,
          })
          return meta
        }
      }
    }
  } finally {
    wake.dispose()
  }

  reportQueueStall('poll-exhausted', requestId, {
    ...(lastPollDiagnostics ?? {}),
    phase,
    elapsedMs: Date.now() - startedAt,
    streak: failingStreak,
  })
  throw Object.assign(new UserFacingError(i18next.t('queue.pollTimeout', { ns: 'lib' })), {
    cause: lastTransientError ?? undefined,
  })
}

/** Route's definitive absence, not a proxy 404 or the image route's temporary not_ready. */
async function isMissingQueueResult(res: Response, code: 'task_not_found' | 'image_not_found') {
  if (res.status === 410) return true
  if (res.status !== 404) return false
  const body: unknown = await res.json().catch(() => null)
  return typeof body === 'object' && body !== null && 'error' in body && body.error === code
}

async function fetchResultMeta(
  base: string,
  requestId: string,
  signal?: AbortSignal,
  completedImageResult = false,
): Promise<ResultResponse> {
  const direct = completedImageResult ? '?direct=1' : ''
  const url = `${base}/v1/queue/requests/${requestId}${direct}`
  const res = await authenticatedBffFetch(url, { signal })
  if (!res.ok) {
    if (completedImageResult && (await isMissingQueueResult(res, 'task_not_found'))) {
      throw new ImageDeliveryError(new Error('missing_result_meta'), 'unavailable')
    }
    throw new UserFacingError(i18next.t('queue.resultMetaFailed', { ns: 'lib' }))
  }
  const json = (await res.json()) as ResultResponse
  if (json.status === 'failed') {
    throw taskFailure(
      json.error?.message ?? i18next.t('queue.taskFailed', { ns: 'lib' }),
      json.error?.type,
    )
  }
  if (json.status !== 'completed') {
    throw new UserFacingError(i18next.t('queue.notCompleted', { ns: 'lib', status: json.status }))
  }
  return json
}

async function readBodyWithProgress(
  res: Response,
  touch: (length: number) => void,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new UserFacingError(i18next.t('queue.imageFetchFailed', { ns: 'lib' }))
  if (!res.body) {
    const whole = await res.arrayBuffer()
    if (whole.byteLength > maxBytes) throw tooLarge()
    if (whole.byteLength) touch(whole.byteLength)
    return new Uint8Array(whole)
  }
  const reader = res.body.getReader()
  // 一块可增长的缓冲，避免「先攒所有分片、再整份复制」造成峰值 2 倍内存。有明确长度且未压缩时
  // 一次分配到位，读完不再复制。
  const declared = Number(res.headers.get('content-length'))
  if (declared > maxBytes) {
    await reader.cancel().catch(() => undefined)
    throw tooLarge()
  }
  // 声明长度只在合理范围内才用来预分配：异常大的值不能在读正文前就触发巨额分配，
  // 超出时退回从小缓冲按实际读到的数据增长。
  const sized =
    !res.headers.get('content-encoding') &&
    Number.isSafeInteger(declared) &&
    declared > 0 &&
    declared <= IMAGE_PREALLOCATE_MAX_BYTES
  let bytes = new Uint8Array(sized ? declared : Math.min(maxBytes, 1024 * 1024))
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (length + value.byteLength > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw tooLarge()
    }
    if (value.byteLength) touch(length + value.byteLength)
    if (length + value.byteLength > bytes.byteLength) {
      const grown = new Uint8Array(Math.max(bytes.byteLength * 2, length + value.byteLength))
      grown.set(bytes.subarray(0, length))
      bytes = grown
    }
    bytes.set(value, length)
    length += value.byteLength
  }
  // 返回有效视图。编码和摘要可以直接消费；写入 IndexedDB 前再裁掉多余容量。
  return length === bytes.byteLength ? bytes : bytes.subarray(0, length)
}

/**
 * 取一张输出图。单次请求按「停滞」计超时（60 s 内响应头和数据都没有进展才算），超时或网络错误
 * 重试，最多 IMAGE_FETCH_ATTEMPTS 次；服务端明确回错（4xx/5xx）不重试，直接报错。
 * `signal` 是调用方的整体上限，中止后立即停止。
 */
export async function fetchImageDataUrl(
  ...args: Parameters<typeof fetchImageBytes>
): Promise<string> {
  const { bytes, mime } = await fetchImageBytes(...args)
  return bytesToDataUrl(bytes, mime)
}

async function fetchImageBytes(
  base: string,
  requestId: string,
  index: number,
  fallbackMime: string,
  signal?: AbortSignal,
  options?: {
    readonly stallTimeoutMs?: number
    readonly attempts?: number
    readonly maxBytes?: number
    readonly completedResult?: true
    readonly timing?: MediaFetchMetrics
    readonly started?: number
  },
): Promise<DownloadedImage> {
  const url = `${base}/v1/queue/requests/${requestId}/image/${index}`
  const stallTimeoutMs = options?.stallTimeoutMs ?? IMAGE_FETCH_STALL_TIMEOUT_MS
  const attempts = options?.attempts ?? IMAGE_FETCH_ATTEMPTS
  const maxBytes = options?.maxBytes ?? IMAGE_MAX_BYTES
  for (let attempt = 1; ; attempt++) {
    let httpStatus: number | undefined
    let responseTraceId: string | undefined
    let oversized = false
    try {
      const timing = options?.timing
      if (timing) timing.proxy_attempts = attempt
      const started = options?.started ?? performance.now()
      // 仅在生成结果首轮回退时缩短无进展等待。后续重试仍给弱网留足时间。
      const idle = options?.completedResult && attempt === 1 ? 12_000 : stallTimeoutMs
      const fetched = await withStallTimeout(idle, signal, async (inner, touch) => {
        const res = await authenticatedBffFetch(url, { signal: inner })
        inner.throwIfAborted()
        if (timing) timing.proxy_headers_ms ??= Math.round(performance.now() - started)
        httpStatus = res.status
        responseTraceId = traceIdOf(res)
        touch()
        if (!res.ok) {
          if (options?.completedResult && (await isMissingQueueResult(res, 'image_not_found'))) {
            throw new ImageDeliveryError(new Error('missing_result_image'), 'unavailable')
          }
          return { ok: false } as const
        }
        const mime = res.headers.get('content-type') ?? fallbackMime
        try {
          return {
            ok: true,
            mime,
            bytes: await readBodyWithProgress(
              res,
              () => {
                if (timing && !inner.aborted)
                  timing.proxy_first_byte_ms ??= Math.round(performance.now() - started)
                touch()
              },
              maxBytes,
            ),
          } as const
        } catch (readErr) {
          if (readErr instanceof UserFacingError) oversized = true
          throw readErr
        }
      })
      if (!fetched.ok) {
        throw new UserFacingError(i18next.t('queue.imageFetchFailed', { ns: 'lib' }))
      }
      return { bytes: fetched.bytes, mime: fetched.mime }
    } catch (error) {
      if (signal?.aborted) throw error
      const nonRetryable = error instanceof UserFacingError
      if (nonRetryable || attempt >= attempts) {
        let failureKind: 'timeout' | 'http' | 'oversize' | 'network' = 'network'
        if (error instanceof RequestTimeoutError) failureKind = 'timeout'
        else if (oversized) failureKind = 'oversize'
        else if (httpStatus !== undefined && httpStatus >= 400) failureKind = 'http'
        const ownTraceId =
          responseTraceId ??
          (error !== null &&
          typeof error === 'object' &&
          typeof Reflect.get(error, 'traceId') === 'string'
            ? (Reflect.get(error, 'traceId') as string)
            : undefined)
        reportQueueStall('image-exhausted', requestId, {
          attempt,
          index,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(ownTraceId ? { traceId: ownTraceId } : {}),
          failureKind,
          errorName: error instanceof RequestTimeoutError ? 'TimeoutError' : errorNameOf(error),
        })
        throw error
      }
      if (error instanceof RequestTimeoutError)
        reportQueueStall('image-timeout', requestId, { attempt, index })
      await sleepUnlessAborted(500 * attempt, signal)
    }
  }
}

const QUALITY_LITERALS: Record<TaskParams['quality'], true> = {
  auto: true,
  low: true,
  medium: true,
  high: true,
}
const OUTPUT_FORMAT_LITERALS: Record<TaskParams['output_format'], true> = {
  png: true,
  jpeg: true,
  webp: true,
  gif: true,
  svg: true,
}

/**
 * 只保留查表命中的字面量。`=== true` 不能省：查表用的 key 来自上游 JSON，
 * 'constructor' 这类原型链上的键会返回真值。
 */
function pickLiteral<T extends string>(value: unknown, literals: Record<T, true>): T | undefined {
  if (typeof value !== 'string') return undefined
  return literals[value as T] === true ? (value as T) : undefined
}

/** BFF 用 string 透传实际参数；只保留 TaskParams 对应 union 接受的值。 */
function narrowActualParams(
  p: { size?: string; quality?: string; output_format?: string } | undefined,
): Partial<TaskParams> | undefined {
  if (!p) return undefined
  const out: Partial<TaskParams> = {}
  if (typeof p.size === 'string') out.size = p.size
  const quality = pickLiteral(p.quality, QUALITY_LITERALS)
  if (quality) out.quality = quality
  const outputFormat = pickLiteral(p.output_format, OUTPUT_FORMAT_LITERALS)
  if (outputFormat) out.output_format = outputFormat
  return Object.keys(out).length ? out : undefined
}

/** 退避等待可被调用方的 signal 立即打断，取消/超时后不再多等、也不再多发一轮请求。 */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms)
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    if (signal.aborted) done()
    else signal.addEventListener('abort', done, { once: true })
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

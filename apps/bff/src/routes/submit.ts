import type { PersistedVideoRequest, StoredImageRef, VideoRequest } from '@image-playground/shared'
import {
  GPT_IMAGE_26_GIF_DURATION_MAX_MS,
  GPT_IMAGE_26_GIF_DURATION_MIN_MS,
  GPT_IMAGE_26_GIF_DURATION_STEP_MS,
  GPT_IMAGE_26_GIF_FRAME_MAX,
  GPT_IMAGE_26_GIF_FRAME_MIN,
  QUEUE_MAX_INPUT_IMAGES,
  QUEUE_PROMPT_MAX_CHARS,
  stageAuthorizedVideoDuration,
  videoModelSupportOf,
  videoPromptRejection,
  videoRequestRejection,
} from '@image-playground/shared'
import { trace } from '@opentelemetry/api'
import { Elysia, t } from 'elysia'
import { isCapabilityEnabled } from '../lib/capabilities'
import { isModelDisabled, resolveModelMedia } from '../lib/channels'
import { resolveImageBytesRef } from '../lib/extractImages'
import {
  deviceIdSchema,
  safeDecodeURIComponent,
  validationFieldNames,
  validationMessage,
} from '../lib/http'
import { log } from '../lib/logger'
import {
  MEDIA_INPUT_PATTERN,
  MediaInputError,
  type ResolvedSubmissionMediaInputs,
  resolveSubmissionMediaInputs,
} from '../lib/mediaInputs'
import { asQueueProvider } from '../lib/queueProvider'
import { submissionRefusalResponse } from '../lib/submissionRefusal'
import { requireUser } from '../lib/user-auth'
import { StageAuthorizationError } from '../modules/agent/orchestration'
import {
  createQueueTask,
  findAccessibleTaskSourceVideo,
  findTaskByIdempotencyKey,
} from '../modules/execution'

/** 与归档时的解码口径一致：base64 编码的 data URL。 */
const DATA_URL_PATTERN = '^data:[^;,]+;base64,'
/** 预签名直传已落盘的云媒体 UUID（等价于 `input_images` 里的 `aip-media:<id>`）。 */
const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

const submitBodySchema = t.Object({
  prompt: t.String({ minLength: 1, maxLength: QUEUE_PROMPT_MAX_CHARS }),
  no_rewrite: t.Optional(t.Boolean()),
  output_retention: t.Optional(t.Literal('candidate')),
  stage_authorization: t.Optional(
    t.Object({
      authorizationId: t.String({ minLength: 1, maxLength: 128 }),
      nodeId: t.String({ minLength: 1, maxLength: 128 }),
      attemptId: t.String({ minLength: 1, maxLength: 128 }),
      executionToken: t.String({ minLength: 1, maxLength: 128 }),
    }),
  ),
  size: t.Optional(t.String()),
  quality: t.Optional(t.String()),
  output_format: t.Optional(t.String()),
  frame_count: t.Optional(
    t.Number({
      minimum: GPT_IMAGE_26_GIF_FRAME_MIN,
      maximum: GPT_IMAGE_26_GIF_FRAME_MAX,
      multipleOf: 1,
    }),
  ),
  frame_duration_ms: t.Optional(
    t.Number({
      minimum: GPT_IMAGE_26_GIF_DURATION_MIN_MS,
      maximum: GPT_IMAGE_26_GIF_DURATION_MAX_MS,
      multipleOf: GPT_IMAGE_26_GIF_DURATION_STEP_MS,
    }),
  ),
  output_compression: t.Optional(t.Number({ minimum: 0, maximum: 100 })),
  moderation: t.Optional(t.String()),
  aspect_ratio: t.Optional(t.String()),
  image_size: t.Optional(t.String()),
  thinking_level: t.Optional(t.String()),
  n: t.Optional(t.Number({ minimum: 1, maximum: 16, multipleOf: 1 })),
  // 单张不按前端的 10MB 卡：画布上的大图拿去再编辑时本来就可能超过它。MIME 不限 image/*：
  // 空类型的 Blob 会编成 octet-stream，真实格式由归档时嗅探字节决定。
  // 已在云媒体里的图按身份给（`aip-media:<id>`），服务端自己读字节，浏览器不必下载再上传一遍。
  input_images: t.Optional(
    t.Array(t.String({ pattern: `${DATA_URL_PATTERN}|${MEDIA_INPUT_PATTERN}` }), {
      maxItems: QUEUE_MAX_INPUT_IMAGES,
    }),
  ),
  /** 预签名直传到对象存储后的媒体 ID 列表；追加在 `input_images` 之后并共用 `QUEUE_MAX_INPUT_IMAGES` 上限。 */
  input_media_ids: t.Optional(
    t.Array(t.String({ pattern: UUID_PATTERN }), {
      maxItems: QUEUE_MAX_INPUT_IMAGES,
    }),
  ),
  /** 仅标记本次由客户端预处理后预签名直传的输入图下标；这些下标跳过服务端二次压缩，避免影响同请求内既有云媒体并保持幂等哈希一致。 */
  exact_input_indices: t.Optional(
    t.Array(t.Number({ minimum: 0, maximum: QUEUE_MAX_INPUT_IMAGES - 1, multipleOf: 1 }), {
      maxItems: QUEUE_MAX_INPUT_IMAGES,
    }),
  ),
  mask: t.Optional(t.String({ pattern: DATA_URL_PATTERN })),
  /** 档位合法性由 shared 的 videoRequestRejection 兜底，这里只做形状白名单。 */
  video: t.Optional(
    t.Object({
      duration_seconds: t.Number(),
      aspect_ratio: t.String(),
      resolution: t.String(),
      first_frame_index: t.Optional(t.Number({ minimum: 0 })),
      last_frame_index: t.Optional(t.Number({ minimum: 0 })),
      reference_image_indices: t.Optional(t.Array(t.Number({ minimum: 0 }), { maxItems: 16 })),
      keyframes: t.Optional(
        t.Array(
          t.Object({
            image_index: t.Number({ minimum: 0 }),
            timestamp_seconds: t.Number({ exclusiveMinimum: 0 }),
          }),
          { maxItems: 4 },
        ),
      ),
      voices: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 32 }), { maxItems: 3 })),
      mode: t.Optional(t.String()),
      source_task_id: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
      source_output_index: t.Optional(t.Number({ minimum: 0 })),
    }),
  ),
  // 不收 `extra`：它最后展开进上游请求体，能盖掉计费依据的 `n` 与 `model`。浏览器从不发它，
  // schema 之外的字段 Elysia 会直接剥掉。
  /**
   * 幂等键：前端在 submitTask 时为每个任务生成 UUID。同一 ID 二次 submit
   * 直接返回原 request_id，避免页面刷新窗口期重复消耗上游配额。
   */
  client_request_id: t.Optional(t.String({ minLength: 8, maxLength: 64 })),
  /**
   * 浏览器持久化的设备 ID。BFF 用于按设备每日配额计数。前端 submitTask 时
   * 统一带；缺失或太短返回 400。
   */
  device_id: deviceIdSchema(),
})

/** 只落引用，字节留在源任务的 object storage 里，worker 取的时候才读。 */
async function resolveSourceVideo(
  video: VideoRequest,
  userId: string | null,
): Promise<{ ref: StoredImageRef } | { reason: string }> {
  const task = await findAccessibleTaskSourceVideo(video.source_task_id ?? '', userId)
  if (!task) return { reason: '源视频不存在或不属于你' }
  if (task.status !== 'completed') return { reason: '源视频还没生成完成' }

  const provider = asQueueProvider(task.provider)
  const ref = provider
    ? resolveImageBytesRef(provider, task.result_payload, video.source_output_index ?? 0)
    : null
  // 归档跑在 completed 之前，所以完成任务的输出一定已经落到对象存储。
  if (!ref || ref.kind !== 'object' || !ref.mime.startsWith('video/'))
    return { reason: '源任务的这一条输出不是视频' }
  return { ref: { object: ref.data, mime: ref.mime, ...(ref.store ? { store: ref.store } : {}) } }
}

export const submitRoutes = new Elysia()
  .use(requireUser)
  // Elysia 默认对 body schema 校验失败返 422；规范要求 400，统一在路由作用域拦截。
  .onError({ as: 'scoped' }, ({ code, error, set, request }) => {
    if (error instanceof StageAuthorizationError) {
      set.status = error.status
      return { error: error.code }
    }
    if (code === 'VALIDATION') {
      const fields = validationFieldNames(error)
      const segment = new URL(request.url).pathname.split('/').at(-2)
      const model = segment ? safeDecodeURIComponent(segment) : undefined
      log.warn(
        {
          event: 'queue.submit_rejected',
          error: 'invalid_request',
          fields,
          ...(model ? { model } : {}),
        },
        'queue submit rejected',
      )
      set.status = 400
      return {
        error: 'invalid_request',
        message: validationMessage(error),
        ...(fields.length ? { fields } : {}),
      }
    }
  })
  .post(
    '/v1/queue/:provider/:model/submit',
    async ({ params, body, status, authUser, request }) => {
      const { provider, model } = params
      const queueProvider = asQueueProvider(provider)
      if (!queueProvider) {
        return status(400, { error: `unsupported provider: ${provider}` })
      }
      // 运营下线的模型（channels.json `disabled`）不收新任务：它不在 channel 里，放过去会
      // 落进通用网关兜底，拼出一条打不到原上游的请求。
      if (isModelDisabled(model)) {
        return status(400, { error: 'model_unavailable', message: '该模型已下线，请换一个模型' })
      }

      const totalInputImages =
        (body.input_images?.length ?? 0) + (body.input_media_ids?.length ?? 0)
      if (totalInputImages > QUEUE_MAX_INPUT_IMAGES) {
        return status(400, {
          error: 'invalid_request',
          message: `输入图片不能超过 ${QUEUE_MAX_INPUT_IMAGES} 张`,
          fields: ['input_images', 'input_media_ids'],
        })
      }

      let video = body.video as VideoRequest | undefined
      // 带阶段授权时，时长先收成提案快照用的那一档，再做模型校验。
      // 不带授权的 1.9 秒仍然是非法档位，原样拒绝。
      if (video && body.stage_authorization) {
        video = {
          ...video,
          duration_seconds: stageAuthorizedVideoDuration(
            video.duration_seconds,
            videoModelSupportOf(model),
            video.resolution,
          ),
        }
      }
      const media = resolveModelMedia(model)
      if (video && media !== 'video') {
        return status(400, { error: 'video_not_supported', message: '该模型不支持视频生成' })
      }
      if (!video && media === 'video') {
        return status(400, { error: 'video_params_required', message: '视频任务缺少视频参数' })
      }
      let persistedVideo: PersistedVideoRequest | undefined
      if (video) {
        // 带上驳回 code：界面按它查译文，message 只是中文回执。
        const rejected =
          videoRequestRejection(model, video, totalInputImages) ??
          videoPromptRejection(model, body.prompt)
        if (rejected)
          return status(400, {
            error: 'invalid_video_request',
            code: rejected.code,
            message: rejected.reason,
          })
        // 客户端塞进来的 source_video 不能变成任意对象读取，只认下面校验出来的那个。
        const { source_video: _clientSupplied, ...wireVideo } = video as PersistedVideoRequest
        persistedVideo = wireVideo
        if (video.mode && video.mode !== 'generate') {
          const source = await resolveSourceVideo(video, authUser?.id ?? null)
          if ('reason' in source)
            return status(400, { error: 'invalid_video_source', message: source.reason })
          persistedVideo.source_video = source.ref
        }
      }

      // 幂等命中（client_request_id 已存在）走优先返回，避免重复扣配额。
      if (body.client_request_id && !authUser) {
        const existing = await findTaskByIdempotencyKey(body.client_request_id, null)
        if (existing) {
          return { request_id: existing.id, status: 'queued', submitted_at: existing.submitted_at }
        }
      }

      const {
        video: _rawVideo,
        stage_authorization: stageAuthorization,
        input_media_ids: inputMediaIds,
        exact_input_indices: exactInputIndices,
        ...rest
      } = body
      if (exactInputIndices?.some((index) => index >= totalInputImages)) {
        return status(400, {
          error: 'invalid_request',
          message: '输入图精确透传下标超出输入图数量范围',
        })
      }
      const combinedRawInputs =
        rest.input_images?.length || inputMediaIds?.length
          ? [
              ...(rest.input_images ?? []),
              ...(inputMediaIds ?? []).map((id) => `aip-media:${id.toLowerCase()}`),
            ]
          : rest.input_images
      let resolvedMedia: ResolvedSubmissionMediaInputs
      try {
        resolvedMedia = await resolveSubmissionMediaInputs(
          authUser?.id ?? null,
          combinedRawInputs,
          {
            masked: Boolean(rest.mask),
            exactIndices: exactInputIndices?.length ? new Set(exactInputIndices) : undefined,
            signal: request.signal,
            allowZeroCopy: isCapabilityEnabled('accounts:sync'),
            candidate: rest.output_retention === 'candidate',
          },
        )
      } catch (error) {
        if (error instanceof MediaInputError)
          return status(400, { error: 'invalid_input_image', message: error.message })
        return status(503, { error: 'object_storage_error', message: '读取输入图片失败' })
      }
      const { inputImages, preArchived } = resolvedMedia
      if (preArchived?.size) {
        trace.getActiveSpan()?.setAttribute('submission.zero_copy_inputs', preArchived.size)
      }
      // 登录用户没带命令 id 时由服务端补一个：近期重复检测靠命令回执，不带 id 的连点也要挡得住。
      const commandRequest =
        authUser && !rest.client_request_id
          ? { ...rest, client_request_id: crypto.randomUUID() }
          : rest
      const outcome = await createQueueTask({
        entry: stageAuthorization ? 'stage' : 'web-direct',
        provider: queueProvider,
        model,
        request: inputImages ? { ...commandRequest, input_images: inputImages } : commandRequest,
        ...(preArchived?.size ? { preArchivedInputs: preArchived } : {}),
        ...(persistedVideo ? { video: persistedVideo } : {}),
        ...(media === 'image' ? { promptShaping: { originalPrompt: commandRequest.prompt } } : {}),
        userId: authUser?.id ?? null,
        ...(stageAuthorization ? { stageAuthorization } : {}),
        dedupeRepeats: true,
      })

      if (outcome.kind === 'idempotency_conflict') {
        if (body.client_request_id && !authUser) {
          const existing = await findTaskByIdempotencyKey(body.client_request_id, null)
          if (existing) {
            return {
              request_id: existing.id,
              status: 'queued',
              submitted_at: existing.submitted_at,
            }
          }
        }
      }
      if (outcome.kind !== 'created') return submissionRefusalResponse(outcome, { model })

      trace.getActiveSpan()?.setAttribute('task.id', outcome.taskId)
      return {
        request_id: outcome.taskId,
        status: 'queued',
        submitted_at: outcome.submittedAt,
      }
    },
    {
      params: t.Object({
        provider: t.String(),
        model: t.String(),
      }),
      body: submitBodySchema,
    },
  )

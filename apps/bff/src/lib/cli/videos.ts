import { createHash } from 'node:crypto'
import {
  clampVideoPreset,
  QUEUE_MAX_INPUT_IMAGES,
  type QueueProvider,
  VIDEO_DEFAULT_ASPECT_RATIO,
  VIDEO_DEFAULT_DURATION,
  VIDEO_DEFAULT_RESOLUTION,
  VIDEO_MODEL_SUPPORT,
  type VideoAspectRatio,
  type VideoModelSupport,
  type VideoRequest,
  type VideoResolution,
  videoPromptRejection,
  videoRateMultiplier,
  videoRequestRejection,
  videoSupportForCapabilities,
} from '@image-playground/shared'
import { db } from '../../db/client'
import { type BffTransaction, loadMeteringPort, type MeteringPort } from '../billing-ports'
import { canonicalJson } from '../canonicalJson'
import { isCapabilityEnabled } from '../capabilities'
import { getDiscoveredChannels, resolveQueueModel } from '../channels'
import { meteringDecisionOrDenied } from '../metering-decision'
import {
  modelUnavailable,
  refreshInactiveModels,
  withoutInactiveModels,
} from '../model-availability'
import { CliRequestError } from './envelope'
import type { CliQuote } from './images'

export interface CliVideoModel {
  readonly id: string
  readonly label: string
  readonly provider: QueueProvider
  readonly support: VideoModelSupport
}

export interface CliVideoRequestBody {
  readonly prompt: string
  readonly model?: string
  readonly duration_seconds?: number
  readonly aspect_ratio?: string
  readonly resolution?: string
  readonly first_frame_media_id?: string
  readonly last_frame_media_id?: string
  readonly reference_media_ids?: readonly string[]
  readonly max_credits?: number
}

export interface NormalizedVideoRequest {
  readonly prompt: string
  readonly model: string
  readonly duration_seconds: number
  readonly aspect_ratio: VideoAspectRatio
  readonly resolution: VideoResolution
  readonly first_frame_media_id?: string
  readonly last_frame_media_id?: string
  readonly reference_media_ids: readonly string[]
}

export interface PreparedVideoRequest {
  readonly normalized: NormalizedVideoRequest
  readonly requestHash: string
  readonly adjustments: readonly []
  readonly model: CliVideoModel
  readonly video: VideoRequest
  readonly inputMediaIds: readonly string[]
}

export interface CliVideoPreview {
  readonly quote: CliQuote | null
  readonly meteringDeniedReason: string | null
}

function ownVideoSupport(modelId: string): VideoModelSupport | undefined {
  return Object.prototype.hasOwnProperty.call(VIDEO_MODEL_SUPPORT, modelId)
    ? VIDEO_MODEL_SUPPORT[modelId]
    : undefined
}

/**
 * 与网站视频选择器同一份清单与顺序：仅在 `generation:video` 启用时暴露，
 * 去掉运营下架模型并套用渠道级 capabilities 收窄。
 */
export async function availableVideoModels(): Promise<CliVideoModel[]> {
  if (!isCapabilityEnabled('generation:video')) return []
  const channels = withoutInactiveModels(getDiscoveredChannels(), await refreshInactiveModels())
  const seen = new Set<string>()
  const result: CliVideoModel[] = []
  for (const channel of channels) {
    for (const model of channel.models) {
      if (model.media !== 'video' || seen.has(model.id)) continue
      const baseSupport = ownVideoSupport(model.id)
      const resolved = baseSupport ? resolveQueueModel('video', model.id) : undefined
      if (!baseSupport || !resolved) continue
      seen.add(model.id)
      result.push({
        id: model.id,
        label: model.label || baseSupport.label,
        provider: resolved.provider,
        support: videoSupportForCapabilities(baseSupport, model.capabilities),
      })
    }
  }
  return result
}

async function resolveVideoMeteringDecision(
  tx: BffTransaction,
  hooks: MeteringPort,
  userId: string,
  model: string,
  quantity: number,
  unitMultiplier: number,
) {
  if (!hooks.meteringDecision) return undefined
  return meteringDecisionOrDenied(
    await hooks.meteringDecision({
      tx,
      userId,
      model,
      kind: 'video',
      quantity,
      unitMultiplier,
    }),
    hooks.consumeUnmeteredQuota,
  )
}

/** 供 `/v1/capabilities` 合并的视频能力字段；关闭或无模型时返回空列表，保持旧 CLI 兼容。 */
export async function videoCapabilities(userId: string) {
  const models = await availableVideoModels()
  if (!models.length) {
    return { default_video_model: null, video_models: [] }
  }
  const hooks = await loadMeteringPort()
  const billingOn = isCapabilityEnabled('billing:credits')
  const items = await db.transaction(async (tx) => {
    const out = []
    for (const [index, model] of models.entries()) {
      const defaults = clampVideoPreset(model.support, {
        duration: VIDEO_DEFAULT_DURATION,
        aspectRatio: VIDEO_DEFAULT_ASPECT_RATIO,
        resolution: VIDEO_DEFAULT_RESOLUTION,
      })
      let creditsPerSecond: Record<string, number> | null = null
      let price: CliQuote | null = null
      if (billingOn && hooks.quoteTask) {
        const decision = await resolveVideoMeteringDecision(tx, hooks, userId, model.id, 1, 1)
        if (!decision || decision.kind === 'metered') {
          const perSecond: Record<string, number> = {}
          for (const res of model.support.resolutions) {
            const quoted = await hooks.quoteTask({
              tx,
              userId,
              model: model.id,
              quantity: 1,
              unitMultiplier: videoRateMultiplier(model.id, res),
            })
            if (quoted) perSecond[res] = quoted.estimatedCredits
          }
          if (Object.keys(perSecond).length > 0) creditsPerSecond = perSecond
          const defaultQuoted = await hooks.quoteTask({
            tx,
            userId,
            model: model.id,
            quantity: defaults.duration,
            unitMultiplier: videoRateMultiplier(model.id, defaults.resolution),
          })
          if (defaultQuoted) price = { estimated_credits: defaultQuoted.estimatedCredits }
        }
      }
      out.push({
        id: model.id,
        label: model.label,
        default: index === 0,
        durations: [...model.support.durations],
        ...(model.support.durationsByResolution
          ? { durations_by_resolution: model.support.durationsByResolution }
          : {}),
        aspect_ratios: [...model.support.aspectRatios],
        resolutions: [...model.support.resolutions],
        default_duration_seconds: defaults.duration,
        default_aspect_ratio: defaults.aspectRatio,
        default_resolution: defaults.resolution,
        first_frame: model.support.firstFrame,
        last_frame: model.support.lastFrame,
        max_reference_images: model.support.referenceImages?.max ?? 0,
        ...(model.support.referenceImages
          ? {
              reference_max_resolution: model.support.referenceImages.maxResolution,
              reference_with_frames: model.support.referenceImages.withFrames,
            }
          : {}),
        ...(model.support.promptMaxChars ? { prompt_max_chars: model.support.promptMaxChars } : {}),
        typical_duration_seconds: model.support.typicalSeconds,
        credits_per_second: creditsPerSecond,
        price,
      })
    }
    return out
  })
  return {
    default_video_model: models[0]!.id,
    video_models: items,
  }
}

/** 纯参数规整与校验：与网站 `videoRequestRejection` / `videoPromptRejection` 共用同一套规则。 */
export function normalizeVideoRequest(
  body: CliVideoRequestBody,
  models: readonly CliVideoModel[],
): PreparedVideoRequest {
  const prompt = body.prompt.trim()
  if (!prompt) throw new CliRequestError('INVALID_REQUEST', { message: 'prompt is required' })
  if (!models.length)
    throw new CliRequestError('MODEL_UNAVAILABLE', {
      message: 'No video generation model is available right now',
    })
  const model =
    body.model !== undefined
      ? (() => {
          const wanted = body.model.trim()
          if (!wanted) return undefined
          return models.find(
            (one) => one.id === wanted || one.label.toLowerCase() === wanted.toLowerCase(),
          )
        })()
      : models[0]
  if (!model)
    throw new CliRequestError('INVALID_REQUEST', {
      message: 'video model is not available',
      details: { available: models.map((one) => one.id) },
    })
  const askedResolution = body.resolution?.trim().toLowerCase() as VideoResolution | undefined
  const resolutionForDefaults =
    askedResolution !== undefined && model.support.resolutions.includes(askedResolution)
      ? askedResolution
      : VIDEO_DEFAULT_RESOLUTION
  const defaults = clampVideoPreset(model.support, {
    duration: VIDEO_DEFAULT_DURATION,
    aspectRatio: VIDEO_DEFAULT_ASPECT_RATIO,
    resolution: resolutionForDefaults,
  })
  const durationSeconds = body.duration_seconds ?? defaults.duration
  const aspectRatio = (body.aspect_ratio?.trim() ?? defaults.aspectRatio) as VideoAspectRatio
  const resolution = (askedResolution ?? defaults.resolution) as VideoResolution

  const firstFrame = body.first_frame_media_id
  const lastFrame = body.last_frame_media_id
  const references = [...new Set(body.reference_media_ids ?? [])]
  if (references.length > 0 && !model.support.referenceImages) {
    throw new CliRequestError('INVALID_REQUEST', {
      message: `${model.support.label} does not accept reference images`,
      details: { code: 'referencesUnsupported' },
    })
  }

  const inputMediaIds: string[] = []
  let firstFrameIndex: number | undefined
  let lastFrameIndex: number | undefined
  const referenceIndices: number[] = []
  if (firstFrame) {
    firstFrameIndex = inputMediaIds.length
    inputMediaIds.push(firstFrame)
  }
  if (lastFrame) {
    lastFrameIndex = inputMediaIds.length
    inputMediaIds.push(lastFrame)
  }
  for (const ref of references) {
    referenceIndices.push(inputMediaIds.length)
    inputMediaIds.push(ref)
  }
  if (inputMediaIds.length > QUEUE_MAX_INPUT_IMAGES) {
    throw new CliRequestError('INVALID_REQUEST', {
      message: `too many input images (max ${QUEUE_MAX_INPUT_IMAGES})`,
      details: { max: QUEUE_MAX_INPUT_IMAGES },
    })
  }

  const video: VideoRequest = {
    duration_seconds: durationSeconds,
    aspect_ratio: aspectRatio,
    resolution,
    ...(firstFrameIndex !== undefined ? { first_frame_index: firstFrameIndex } : {}),
    ...(lastFrameIndex !== undefined ? { last_frame_index: lastFrameIndex } : {}),
    ...(referenceIndices.length > 0 ? { reference_image_indices: referenceIndices } : {}),
  }

  const rejected =
    videoRequestRejection(model.id, video, inputMediaIds.length) ??
    videoPromptRejection(model.id, prompt)
  if (rejected) {
    throw new CliRequestError('INVALID_REQUEST', {
      message: rejected.reason,
      details: { code: rejected.code },
    })
  }

  const normalized: NormalizedVideoRequest = {
    prompt,
    model: model.id,
    duration_seconds: durationSeconds,
    aspect_ratio: aspectRatio,
    resolution,
    ...(firstFrame ? { first_frame_media_id: firstFrame } : {}),
    ...(lastFrame ? { last_frame_media_id: lastFrame } : {}),
    reference_media_ids: references,
  }
  return {
    normalized,
    requestHash: createHash('sha256').update(canonicalJson(normalized)).digest('hex'),
    adjustments: [],
    model,
    video,
    inputMediaIds,
  }
}

/** 预检：在只读事务里检查模型可用性、计量资格并报价，不建任务、不预扣。 */
export async function previewVideoRequest(
  userId: string,
  prepared: PreparedVideoRequest,
): Promise<CliVideoPreview> {
  const hooks = await loadMeteringPort()
  const quantity = prepared.video.duration_seconds
  const unitMultiplier = videoRateMultiplier(prepared.model.id, prepared.video.resolution)
  return db.transaction(async (tx) => {
    if (await modelUnavailable(tx, prepared.model.id)) {
      throw new CliRequestError('MODEL_UNAVAILABLE')
    }
    const decision = await resolveVideoMeteringDecision(
      tx,
      hooks,
      userId,
      prepared.model.id,
      quantity,
      unitMultiplier,
    )
    if (decision?.kind === 'denied') {
      return { meteringDeniedReason: decision.reason, quote: null }
    }
    if (!isCapabilityEnabled('billing:credits') || (decision && decision.kind !== 'metered')) {
      return { meteringDeniedReason: null, quote: null }
    }
    const quoted = await hooks.quoteTask?.({
      tx,
      userId,
      model: prepared.model.id,
      quantity,
      unitMultiplier,
    })
    if (!quoted) throw new CliRequestError('MODEL_UNAVAILABLE')
    return {
      meteringDeniedReason: null,
      quote: { estimated_credits: quoted.estimatedCredits },
    }
  })
}

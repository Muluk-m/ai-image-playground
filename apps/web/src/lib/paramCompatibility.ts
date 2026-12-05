import { isGptImage26Model, nearestImageSize } from '@image-playground/shared'
import { findCatalogModel } from '@image-playground/shared/model-catalog'
import {
  type AppSettings,
  DEFAULT_PARAMS,
  GEMINI_THINKING_LEVELS,
  type GeminiImageSize,
  type GeminiThinkingLevel,
  type TaskParams,
} from '../types'
import { clientProfileToApiProfile, getActiveApiProfile } from './apiProfiles'
import { getModelCapabilities, getModelImageSizes } from './channels/profileSelectors'
import { getPublicChannels } from './channels/publicChannels'
import type { ClientProfile } from './channels/types'
import { gifFrameSize } from './image26Format'
import { normalizeImageSize } from './size'

export const MAX_OPENAI_OUTPUT_IMAGES = 10

export function getOutputImageLimitForSettings(_settings: AppSettings) {
  return MAX_OPENAI_OUTPUT_IMAGES
}

export interface ParamCapabilities {
  quality: boolean
  size: boolean
  transparentOutput: boolean
  compression: boolean
  /**
   * 分辨率（gemini_image_size）。
   * 比例不在此列：走 gemini 协议时它顶的是尺寸控件的位置，任何模型都得有一个。
   */
  geminiImageTuning: boolean
  /** 分辨率面板列的档位：渠道给模型声明了 `imageSizes` 就只有这几档。 */
  geminiImageSizes: readonly GeminiImageSize[]
  /** 模型目录声明支持的思考深度档位（如 minimal / high）；为空时不展示思考深度控件。 */
  geminiThinkingLevels: readonly GeminiThinkingLevel[]
}

function getModelThinkingLevels(
  profile: ClientProfile,
  provider: string,
  model: string,
): readonly GeminiThinkingLevel[] {
  // 后端仅对 vertex-images（vertex-generate-content）线路默认补 minimal 并实测过 thinkingConfig；
  // 通用 Gemini 网关不展示该开关，避免界面默认值与实际请求不一致。
  if (provider !== 'gemini' || profile.channelId !== 'vertex-images') return []
  const declared = findCatalogModel(model)?.image?.thinking?.levels
  if (!declared?.length) return []
  return GEMINI_THINKING_LEVELS.filter((level) => declared.includes(level))
}

/**
 * 是不是 Gemini 系的图像模型。同一个 gemini 协议下也能填 imagen 这类别的模型，
 * 那些模型认不得分辨率——显示了却不生效，比没有这个开关更糟。
 */
function isGeminiSeriesModel(model: string): boolean {
  return model.trim().toLowerCase().startsWith('gemini')
}

/**
 * 「这个 profile 下哪些参数可用」的唯一权威：UI chip 显隐（ParamControls / InputBar）
 * 与下面的 normalize 共用同一判定，不再各自推导。
 */
export function getParamCapabilities(
  profile: ClientProfile,
  outputFormat: TaskParams['output_format'],
): ParamCapabilities {
  const view = clientProfileToApiProfile(profile)
  const modelCaps = getModelCapabilities(profile, getPublicChannels())
  return {
    quality: !view.codexCli && (!modelCaps || modelCaps.has('quality')),
    size: !modelCaps || modelCaps.has('size'),
    transparentOutput: view.provider !== 'gemini' && outputFormat === 'png',
    compression: outputFormat === 'jpeg' || outputFormat === 'webp',
    geminiImageTuning: view.provider === 'gemini' && isGeminiSeriesModel(view.model),
    geminiImageSizes: getModelImageSizes(profile, getPublicChannels()),
    geminiThinkingLevels: getModelThinkingLevels(profile, view.provider, view.model),
  }
}

export function normalizeParamsForSettings(
  params: TaskParams,
  settings: AppSettings,
  _options: { hasInputImages?: boolean } = {},
): TaskParams {
  const activeProfile = getActiveApiProfile(settings)
  const model = clientProfileToApiProfile(activeProfile).model
  const gif = isGptImage26Model(model) && params.output_format === 'gif'
  const outputImageLimit = getOutputImageLimitForSettings(settings)
  const nextParams: TaskParams = {
    ...params,
    moderation: DEFAULT_PARAMS.moderation,
    // GIF 帧尺寸低于静态图的最小像素数，两者共用校正会和 ImageSettings 反复写回。
    size: gif ? gifFrameSize(params.size) : normalizeImageSize(params.size) || DEFAULT_PARAMS.size,
    n: Math.min(outputImageLimit, Math.max(1, params.n || DEFAULT_PARAMS.n)),
  }

  const caps = getParamCapabilities(activeProfile, nextParams.output_format)
  if (
    !isGptImage26Model(model) &&
    (nextParams.output_format === 'gif' || nextParams.output_format === 'svg')
  ) {
    nextParams.output_format = 'png'
    nextParams.frame_count = undefined
    nextParams.frame_duration_ms = undefined
  }
  // 切到不认这一档的模型（如从 2.1 的 2K 切到 Lite、本地存着旧的 512）：换成最近一档，
  // 面板、摘要和提交看到的是同一个值，和 BFF 兜底的换法一致。
  if (nextParams.gemini_image_size) {
    nextParams.gemini_image_size = nearestImageSize(
      nextParams.gemini_image_size,
      caps.geminiImageSizes,
    )
  }
  // 仅保留当前模型目录支持的思考深度档位；切到不支持的模型时清掉旧值。
  if (
    nextParams.gemini_thinking_level &&
    !caps.geminiThinkingLevels.includes(nextParams.gemini_thinking_level)
  ) {
    nextParams.gemini_thinking_level = undefined
  }
  if (!caps.compression) {
    nextParams.output_compression = DEFAULT_PARAMS.output_compression
  }
  if (!caps.transparentOutput) {
    // Gemini profile 不展示透明输出开关、非 png 格式同理；切换 profile / 格式残留的
    // transparent_output 必须重置，否则会静默注入绿幕 prompt 且用户无法关闭。
    // no_rewrite 不用重置：guard 在 callImageApi 分发层已按 provider 排除 gemini，
    // 保留值可以让用户切回 OpenAI 系 profile 时不丢失显式选择。
    nextParams.transparent_output = DEFAULT_PARAMS.transparent_output
  }

  return nextParams
}

export function getChangedParams(current: TaskParams, next: TaskParams): Partial<TaskParams> {
  const patch: Partial<TaskParams> = {}
  for (const key of Object.keys(next) as Array<keyof TaskParams>) {
    if (current[key] !== next[key]) {
      ;(patch as Record<keyof TaskParams, TaskParams[keyof TaskParams]>)[key] = next[key]
    }
  }
  return patch
}

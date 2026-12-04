import { isGptDirectModel, wirePrompt } from '@image-playground/shared'
import type { HydratedSubmitRequest } from '../../imageArchive'

/** 本次直连调用在 auto/未指定画质时是否按高画质执行。 */
export function allowsGptDefaultHighQuality(params: {
  readonly gptMember?: boolean
  readonly gptDefaultHighQuality?: boolean
}): boolean {
  return params.gptDefaultHighQuality ?? params.gptMember === true
}

/**
 * 2.5 直连实际发给 OpenAI 的画质：
 * - 显式选了 low / medium / high 原样保留；
 * - 未指定或 auto 时，会员直出/CLI 默认发 high（#1836 起同价），避免从 sub2api 切直连后画质下滑；
 *   非会员与 ceiling 入口（智能体/批量/阶段授权/灵感套用）仍发 medium。
 * - 2.6（非 GPT_DIRECT_MODELS）有独立按画质计价契约，原样透传。
 */
export function resolvedGptDirectQuality(
  model: string,
  quality: string | undefined,
  defaultHigh = false,
): string | undefined {
  if (!isGptDirectModel(model) || (quality && quality !== 'auto')) return quality
  return defaultHigh ? 'high' : 'medium'
}

/** 每次实际选路后从原始请求适配，换路时不沿用上一条路加过的机器指令。 */
export function adaptGptRequest(
  route: 'direct' | 'sub2api',
  model: string,
  request: HydratedSubmitRequest,
  options?: { readonly member?: boolean },
): HydratedSubmitRequest {
  const prompt = wirePrompt({
    prompt: request.prompt,
    route,
    facts: {
      provider: 'openai-compat',
      model,
      ...(request.size ? { size: request.size } : {}),
      no_rewrite: request.no_rewrite,
      ratio_via_prompt: isGptDirectModel(model),
    },
  })
  if (route === 'direct') {
    const quality = resolvedGptDirectQuality(model, request.quality, options?.member === true)
    return { ...request, prompt, ...(quality ? { quality } : {}) }
  }
  return { ...request, prompt }
}

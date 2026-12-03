import {
  isGptDirectModel,
  isGptImage26Model,
  isGptSub2apiDeliverable,
} from '@image-playground/shared'
import { config } from '../../config'
import { log } from '../logger'
import { runtimeSecret } from '../upstream-secret-cache'
import { resolvedGptDirectQuality } from './adapters/gpt-request'
import { ImagePlanRequiredError } from './errors'
import { estimateDirectCostMicroUsd } from './gpt-budget'
import {
  gptDirectEnabledKeyCount,
  gptDirectSwitchOn,
  gptImage26Enabled,
} from './gpt-direct-availability'
import { type DirectKey, gptImage26KeysReady } from './gpt-key-config'
import { selectDirectKey } from './gpt-keys'
import { gptSchedulerBuckets, tryAcquireSchedulerSlots } from './scheduler'

/**
 * GPT Image 的两条通道：OpenAI 直连与 sub2api。
 *
 * - 会员，以及 2K / 4K / 高画质（sub2api 兑现不了），默认直连。直连满了（每分钟张数、在途数、
 *   429 冷却）、每把 key 都超了自己的月预算、或都停用了，立刻走 sub2api，不排队。
 *   多把 key 之间的切换不算这条换路。
 * - 非会员的 1K、非高画质默认 sub2api；sub2api 只是忙照常排队，熔断了才借直连
 *   （同样受直连额度与预算约束）。
 * - 一条路发出请求后超时或明确不可用，换另一条路重试一次（见 upstream.ts 的 callUpstream）。
 */
export type GptRoute = 'direct' | 'sub2api'

/** OpenAI 直连密钥：后台记录优先于进程启动时读到的 OPENAI_API_KEY。 */
export function gptDirectApiKey(): string {
  return runtimeSecret('OPENAI_API_KEY', config.gptDirect.apiKey)
}

/** 渠道声明、会员门禁与选路共用同一份启用密钥判断；预算与冷却由选路时再检查。 */

export function gptDirectConfigured(model: string): boolean {
  return isGptDirectModel(model) && gptDirectEnabledKeyCount() > 0
}

/**
 * 2.6 直连此刻能不能接单。产品开关、直连开关、启用且没被停用的 key 都要有。
 * 预算用尽不算在这里，选路时再查。开关关掉等同没有 key，不能去记直连花费。
 */
export function gptImage26Configured(): boolean {
  return gptImage26Enabled() && gptDirectSwitchOn() && gptImage26KeysReady()
}

/**
 * 这一单直连现在用哪一把 key。开关关掉、没有启用 key、预算用尽或 key 被停用都是 null。
 * 返回的就是随后直连要发的那一把，避免探测通过后仍打到一把已经超预算的 key。
 */
export async function gptImage26DirectKey(
  model: string,
  request: { size?: string; quality?: string; n?: number },
): Promise<DirectKey | null> {
  if (!isGptImage26Model(model) || !gptImage26Configured()) return null
  const images = Math.max(1, request.n ?? 1)
  return selectDirectKey({
    estimateMicroUsd: estimateDirectCostMicroUsd(request.size, request.quality, images),
  })
}

/** sub2api 请求体里的模型名。默认与产品 id 相同，只从配置读，不在调用点再写一遍。 */
export function gptImage26Sub2apiModel(model: string): string {
  if (!isGptImage26Model(model)) return model
  return config.gptImage26.sub2apiModels[model]
}

// ---- sub2api 熔断：本进程内计数，每个环境各管各的 ----

let consecutiveFailures = 0
let openUntil = 0
let now = (): number => Date.now()

export function _resetSub2apiBreakerForTesting(clock?: () => number): void {
  consecutiveFailures = 0
  openUntil = 0
  now = clock ?? (() => Date.now())
}

/** 熔断中：连续失败到阈值后的冷却期内。冷却过后放行，下一次结果决定是否再熔断。 */
export function sub2apiBreakerOpen(): boolean {
  return openUntil > now()
}

/** 只记服务端问题（5xx、429、超时、连接中断）；用户参数错之类的 4xx 不算。 */
export function recordSub2apiOutcome(ok: boolean): void {
  if (ok) {
    consecutiveFailures = 0
    return
  }
  consecutiveFailures += 1
  if (consecutiveFailures >= config.gptDirect.sub2apiBreakerFailures) {
    openUntil = now() + config.gptDirect.sub2apiBreakerCooldownMs
    consecutiveFailures = 0
    log.warn(
      { event: 'gpt.sub2api_breaker_open', untilMs: config.gptDirect.sub2apiBreakerCooldownMs },
      'sub2api breaker open; borrowing OpenAI direct',
    )
  }
}

/**
 * 直连此刻能不能接这一单：至少有一把 key 没停用、没在冷却、本月预算还装得下，并且额度桶拿得到。
 * 只是探一下——拿到的名额立即退回，真正发请求时再按条占（窗口很短，探到与真发之间被别人抢走就排一小会儿）。
 */
export async function directAvailableNow(
  model: string,
  request: { size?: string; quality?: string; n?: number },
  defaultHighQuality = false,
): Promise<boolean> {
  if (!gptDirectConfigured(model)) return false
  const images = Math.max(1, request.n ?? 1)
  const quality = resolvedGptDirectQuality(model, request.quality, defaultHighQuality)
  const key = await selectDirectKey({
    estimateMicroUsd: estimateDirectCostMicroUsd(request.size, quality, images),
  })
  if (!key) return false
  const lease = await tryAcquireSchedulerSlots(gptSchedulerBuckets(model, 'direct'), images)
  if (!lease) return false
  await lease.release({ refund: true })
  return true
}

/**
 * 这一单先走哪条路。2K、4K 与高画质不是 sub2api 能兑现的，一律直连优先；
 * 直连不可用时回落 sub2api（CLI 的严格请求除外：兑现不了就拒绝，不降级）。
 */
export async function firstGptRoute(input: {
  model: string
  member: boolean
  defaultHighQuality?: boolean
  request: { size?: string; quality?: string; n?: number }
  strictImageRequest?: boolean
}): Promise<GptRoute> {
  const highDefault = input.defaultHighQuality ?? input.member
  if (input.strictImageRequest && !isGptSub2apiDeliverable(input.request)) {
    if (!(await directAvailableNow(input.model, input.request, highDefault)))
      throw new ImagePlanRequiredError()
    return 'direct'
  }
  const member = input.member || !isGptSub2apiDeliverable(input.request)
  if (!member && !sub2apiBreakerOpen()) return 'sub2api'
  return (await directAvailableNow(input.model, input.request, highDefault)) ? 'direct' : 'sub2api'
}

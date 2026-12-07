import { findCatalogModel } from '@image-playground/shared/model-catalog'
import { trace } from '@opentelemetry/api'
import type { HydratedSubmitRequest } from '../imageArchive'
import { log } from '../logger'
import { buildGeminiBody } from './gemini'
import { clientError } from './shared'

/*
 * Vertex AI（Agent Platform）直连 Gemini 图像模型的兼容性收口。请求体与网关 Gemini 是同一份
 * generateContent（`buildGeminiBody`），这里只处理上游实测会 400 的参数组合，别把它扩成字段翻译。
 *
 * 2026-10-22 在 global 端点实测：
 * - gemini-3.1-flash-lite-image 只出 1K，带 imageSize 2K / 512 一律 400 invalid argument；
 * - gemini-nano-banana-2.1 与 gemini-3-pro-image 认 1K / 2K（及 4K），512 一律 400；
 * - 三者都认 thinkingLevel minimal / high。
 * 每个模型认哪几档写在 channels.json 的 `imageSizes`（4K 倍率已定义，渠道仍不开放）。
 */

/**
 * 请求没指定思考级别时用最低一档（`minimal`）：缩短出图耗时并降低上游推理 token 消耗，
 * 避免高思考档在 Vertex 拥堵时段把单次生图拉到 2–3 分钟（#1928 原先默认 `high`）。
 * 只对目录里声明了 `minimal` 的模型补，且只用在 Vertex 线路；显式给的值（智能体计划、
 * extra.generationConfig）照旧以调用方为准。429 回落换模型时按回落模型再求一次。
 */
export function withDefaultThinking<T extends { thinking_level?: string }>(
  request: T,
  model: string,
): T {
  if (request.thinking_level) return request
  const levels = findCatalogModel(model)?.image?.thinking?.levels
  return levels?.includes('minimal') ? { ...request, thinking_level: 'minimal' } : request
}

/** Gemini 3 系图像模型单次最多 14 张参考图（官方上限）；超出时上游 400，提交前就拦下并说清楚。 */
export const VERTEX_MAX_INPUT_IMAGES = 14

/**
 * 构造发往 Vertex 的 generateContent 请求体，并在发出前收口实测会 400 的组合。
 *
 * 分辨率看的是 `buildGeminiBody` 产出的最终 `generationConfig.imageConfig.imageSize`，而不是扁平的
 * `image_size`：`extra.generationConfig` 会整段压过扁平参数推导的配置，只有最终值才是上游真正
 * 收到的。模型不认的档位（共享档位里的 512、Lite 的 2K、面板没开放的 4K、旧任务重试带的值）换成
 * 渠道声明里最近的一档（`nearestImageSize`），不让整单失败。计费仍按任务里记下的原请求档
 * （`imageRateMultiplier`），不按这里换成的上游档，也不按回图像素。显式给了却不是对象的
 * imageConfig 仍当无效配置拒绝。
 */
export function buildVertexBody(
  request: HydratedSubmitRequest,
  imageSizes: readonly string[] | undefined,
): Record<string, unknown> {
  if ((request.input_images?.length ?? 0) > VERTEX_MAX_INPUT_IMAGES)
    throw clientError(`该模型最多接受 ${VERTEX_MAX_INPUT_IMAGES} 张参考图，请减少参考图后重试`)
  const body = buildGeminiBody(request, imageSizes)
  const generationConfig = body.generationConfig as Record<string, unknown>
  // 实测 candidateCount=2 一律 400：多张由调用方拆成单张请求发（见 upstream.ts 的 fan-out），
  // extra 里带进来的 candidateCount 只能是 1。
  const candidateCount = generationConfig.candidateCount
  if (candidateCount !== undefined && candidateCount !== 1)
    throw clientError('该模型每次请求只出一张图，多张请用「张数」设置')
  return body
}

/**
 * 单条 generateContent 遇到 429 时在请求内的退避（毫秒）。用完还是 429，这一张改用回落模型
 * （`VERTEX_RATE_LIMIT_FALLBACK_MODEL`，默认 gemini-nano-banana-2.1）补；回落也用完退避仍 429
 * 才算失败，而且不再交给任务级重试整单重跑（见 {@link rateLimitedError}）。
 *
 * 2026-10-22 22:23–22:29 用生产同一个 key 在 global 端点实测（1K 1:1、不重试）：三个模型各自
 * 只能连着放过 2–3 条，再来的请求 0.1–0.2 秒就回 RESOURCE_EXHAUSTED；之后大约每 40–50 秒才再
 * 放过一条（Lite 每 12 秒发一条，8 条里过了 3 条）。限的是到达速率而不是在途条数，而且按模型各算各的。
 * 官方说明（Standard PayGo）：这类 429 不是固定配额，是共享资源争用，建议指数退避、把请求摊平，
 * 不要秒级扎堆。2026-10-29 事故时段 12:02–12:29 实际只放行约 0.8–1.5 张/分钟，秒级退避基本
 * 全落在同一个拥塞窗口里，所以退避拉到分钟级：默认 30 / 60 / 120 秒（±25% 抖动），可用
 * `VERTEX_RATE_LIMIT_BACKOFF_MS`（逗号分隔毫秒数）调。退避期间继续占着排队位，同一模型后面的
 * 请求跟着排队，正好起到摊平的作用；按到达速率的令牌桶归统一调度层做。
 */
export const VERTEX_RATE_LIMIT_BACKOFF_MS: readonly number[] = [30_000, 60_000, 120_000]

/** 解析 `VERTEX_RATE_LIMIT_BACKOFF_MS`；空则用默认值，写错直接报错，不悄悄退回默认。 */
export function parseVertexRateLimitBackoff(raw: string | undefined): readonly number[] {
  if (raw === undefined || raw.trim() === '') return VERTEX_RATE_LIMIT_BACKOFF_MS
  const steps = raw.split(',').map((part) => Number(part.trim()))
  if (steps.length === 0 || steps.some((ms) => !Number.isInteger(ms) || ms <= 0 || ms > 600_000))
    throw new Error('VERTEX_RATE_LIMIT_BACKOFF_MS must be comma-separated integers in (0, 600000]')
  return steps
}

const configuredBackoffMs = parseVertexRateLimitBackoff(process.env.VERTEX_RATE_LIMIT_BACKOFF_MS)

let rateLimitBackoffMs = configuredBackoffMs

/** 测试注入点；undefined 恢复真实退避。 */
export function setVertexRateLimitBackoffForTesting(backoffMs?: readonly number[]): void {
  rateLimitBackoffMs = backoffMs ?? configuredBackoffMs
}

export function isRateLimited(error: unknown): boolean {
  return (error as { upstreamStatus?: unknown } | null)?.upstreamStatus === 429
}

/**
 * 发一条 Vertex 请求，429 时按配置的退避（默认 `VERTEX_RATE_LIMIT_BACKOFF_MS`）重发。429 是上游没受理的明确
 * 答复，重发不会重复出图。退避用完、或退避途中任务到点，都抛出一个仍带 429 的错误
 * （任务级重试照旧接手），文案说清楚是上游限流；任务失败时冻结的积分按现有结算退回。
 */
export async function withVertexRateLimitRetry<T>(
  send: () => Promise<T>,
  signal: AbortSignal,
  isTimeout: () => boolean,
  /** 原模型的总时限（epoch 毫秒）：下一次退避会越过它就不等了，按限流失败交给回落。 */
  capAt?: number,
  /** 写进退避日志的定位字段（taskId、model）。 */
  logFields?: Readonly<Record<string, unknown>>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send()
    } catch (error) {
      if (!isRateLimited(error)) throw error
      const step = rateLimitBackoffMs[attempt]
      if (step === undefined) throw rateLimitedError(error)
      const delay = step * (0.75 + Math.random() * 0.5)
      if (capAt !== undefined && Date.now() + delay >= capAt) throw rateLimitedError(error)
      log.warn(
        {
          event: 'upstream.vertex_rate_limit_backoff',
          ...logFields,
          attempt: attempt + 1,
          delayMs: Math.round(delay),
        },
        'vertex 429; backing off before retry',
      )
      // 退避本身不是请求，记在当前执行 span 上：链路里能看到这段空等从哪来、等了多久。
      trace.getActiveSpan()?.addEvent('upstream.rate_limit_backoff', {
        'upstream.attempt': attempt + 1,
        'upstream.delay_ms': Math.round(delay),
      })
      try {
        await sleep(delay, signal)
      } catch (abort) {
        // 到点：这条请求上游没受理过，按限流失败报，别冒充「结果未知」。用户取消照旧往外抛。
        if (isTimeout()) throw rateLimitedError(error)
        throw abort
      }
      // 定时器可能晚醒：睡过了总时限就不再发原模型，同样交给回落。
      if (capAt !== undefined && Date.now() >= capAt) throw rateLimitedError(error)
    }
  }
}

/**
 * 原模型到了总时限（`rateLimitFallbackAt`）还没轮到发：请求没发出去，这一张交给回落模型。
 * 只在有回落模型时抛，调用方接住；不会作为任务失败往外冒。
 */
export class VertexTimeCapError extends Error {
  constructor() {
    super('原模型等待超过总时限，改用回落模型')
    this.name = 'VertexTimeCapError'
  }
}

const RATE_LIMITED_MESSAGE = '该模型当前请求太多（上游限流），已自动重试仍未成功，请稍后再试'

/**
 * 退避用完仍 429。三个 Vertex 模型共用这条文案，所以不写具体模型名。原始响应体留给失败记录
 * （errors.ts 的 extractUpstreamFailure），排障时看得到上游原话。
 *
 * 标成不可重试：这个模型的到达速率配额约每分钟 2 条（2026-10-29 Lite 事故），任务级重试
 * （10s / 30s 后整单再跑）只会把同一单的 n 条请求再撞一遍限流，一单拖到 10 分钟以上，
 * 还会和排队的单子抢配额。回落模型在单张层面已经试过了，这里直接失败、整笔退回积分。
 */
function rateLimitedError(cause: unknown): Error {
  const err = new Error(RATE_LIMITED_MESSAGE, { cause }) as Error & {
    upstreamStatus: number
    upstreamPayload?: unknown
    retryable: boolean
  }
  err.upstreamStatus = 429
  err.retryable = false
  const payload = (cause as { upstreamPayload?: unknown } | null)?.upstreamPayload
  if (payload !== undefined) err.upstreamPayload = payload
  return err
}

/**
 * 任务结果里记下「要的是哪个模型、实际有几张是回落模型出的」（`result_payload.model_fallback`）。
 * 计费不看它：仍按提交时冻结的原模型单价结算，回落不让用户多付。
 */
export function modelFallbackRecord(requestedModel: string, model: string, images: number) {
  return { requested_model: requestedModel, model, images }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

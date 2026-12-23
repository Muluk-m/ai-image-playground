import type { HydratedSubmitRequest } from '../../imageArchive'
import { log } from '../../logger'
import { planDispatchedImage, stampReceipt } from '../adapters'
import { UpstreamResultUnknownError, UpstreamTimeoutError } from '../errors'
import { fanOutRequests } from '../fanout'
import { mergeGeminiCandidateResults } from '../gemini'
import {
  estimateGeminiReservationMicroUsd,
  recordGeminiUsage,
  releaseGeminiReservation,
} from '../gemini-budget'
import {
  type GeminiDirectKey,
  geminiDirectConcurrencyBucket,
  hasGeminiDirectPool,
} from '../gemini-key-config'
import {
  beginGeminiProbe,
  classifyGeminiKeyFailure,
  GeminiDirectKeysExhaustedError,
  markGeminiKeyCooldown,
  recordGeminiKeyRejection,
  reportGeminiPoolAvailability,
  reserveGeminiDirectKey,
  selectGeminiDirectKey,
} from '../gemini-keys'
import { gptDirectConfigured } from '../gpt-routing'
import { resolveUpstream, type UpstreamRoute } from '../routes'
import type { UpstreamCallResult } from '../shared'
import {
  buildVertexBody,
  isRateLimited,
  modelFallbackRecord,
  VertexTimeCapError,
  withDefaultThinking,
  withVertexRateLimitRetry,
} from '../vertex'
import type { UpstreamExecutionContext, UpstreamExecutor } from './types'

interface GeminiTarget {
  model: string
  url: string
  body: string
  imageSize?: string
  concurrency: UpstreamRoute['concurrency']
}

/** 仅替换 Vertex 项目段。快速模式地址没有位置时补 global，网关前缀和区域保持不变。 */
function vertexProjectUrl(url: string, projectId: string): string {
  const endpoint = new URL(url)
  const suffix = /(?:\/projects\/[^/]+\/locations\/([^/]+))?(\/publishers\/google\/models\/[^/]+)$/
  const match = suffix.exec(endpoint.pathname)
  if (!match) throw new Error('VERTEX_BASE_URL 缺少 Vertex publisher 路径')
  endpoint.pathname = `${endpoint.pathname.slice(0, match.index)}/projects/${encodeURIComponent(projectId)}/locations/${match[1] ?? 'global'}${match[2]}`
  return endpoint.href
}

function readBodyImageSize(
  bodyObj: Record<string, unknown>,
  fallback?: string,
): string | undefined {
  const gc = bodyObj.generationConfig as { imageConfig?: { imageSize?: unknown } } | undefined
  const size = gc?.imageConfig?.imageSize
  return typeof size === 'string' ? size : fallback
}

function upstreamStatusOf(error: unknown): number | undefined {
  const status = (error as { upstreamStatus?: unknown } | null)?.upstreamStatus
  return typeof status === 'number' ? status : undefined
}

function isAbortLikeError(error: unknown, externalAborted: boolean): boolean {
  if (externalAborted) return true
  return error instanceof Error && error.name === 'AbortError'
}

/** 确认 HTTP 200 响应里实际产出的图片张数；安全拦截（IMAGE_SAFETY / RECITATION）返回 0 张不按成功计费。 */
function countGeminiResponseImages(payload: unknown): number {
  const candidates = (payload as { candidates?: unknown[] } | null)?.candidates
  if (!Array.isArray(candidates)) return 0
  let count = 0
  for (const cand of candidates) {
    const parts = (cand as { content?: { parts?: unknown[] } } | null)?.content?.parts
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      const inline = (part as { inlineData?: { data?: unknown; mimeType?: unknown } } | null)
        ?.inlineData
      if (
        typeof inline?.data === 'string' &&
        inline.data.length > 0 &&
        (typeof inline.mimeType !== 'string' || inline.mimeType.startsWith('image/'))
      ) {
        count += 1
      }
    }
  }
  return count
}

/**
 * Vertex 429 回落的目标：只回落到同一个 Vertex 直连上（同一个 baseUrl）的另一个模型，
 * 换到别的上游就要换协议和凭据，不在这次止损的范围里。回落模型不认的分辨率按它自己的声明收口。
 * 找不到、或配成原模型本身时不回落。
 */
function resolveVertexFallback(
  model: string,
  fallbackModel: string | undefined,
  request: HydratedSubmitRequest,
  base: string,
  key: string,
): GeminiTarget | undefined {
  if (!fallbackModel || fallbackModel === model) return undefined
  let route: UpstreamRoute
  try {
    route = resolveUpstream('gemini', fallbackModel)
  } catch {
    return undefined
  }
  if (route.style !== 'vertex-generate-content' || route.baseUrl !== base || route.key !== key)
    return undefined
  const bodyObj = buildVertexBody(withDefaultThinking(request, fallbackModel), route.imageSizes)
  return {
    model: fallbackModel,
    url: `${base}/models/${encodeURIComponent(fallbackModel)}:generateContent`,
    body: JSON.stringify(bodyObj),
    imageSize: readBodyImageSize(bodyObj, request.image_size),
    concurrency: route.concurrency,
  }
}

export const geminiImageExecutor: UpstreamExecutor = {
  id: 'gemini-image',
  matches({ params }) {
    return params.provider === 'gemini'
  },
  async execute(ctx: UpstreamExecutionContext): Promise<UpstreamCallResult> {
    const { params, route, request, session, concurrencyGate } = ctx
    const { provider, model } = params
    const {
      baseUrl: base,
      key,
      style,
      forceB64Json,
      supportsModeration,
      supportsNativeN,
      concurrency,
      imageSizes,
    } = route

    const url = `${base}/models/${encodeURIComponent(model)}:generateContent`
    // Vertex 直连认 Google 自家的 x-goog-api-key；通用网关（sub2api）认 x-api-key。
    const vertex = style === 'vertex-generate-content'
    const buildHeaders = (apiKey: string) => ({
      'content-type': 'application/json',
      ...(apiKey ? { [vertex ? 'x-goog-api-key' : 'x-api-key']: apiKey } : {}),
    })

    const dispatched = planDispatchedImage({
      provider,
      model,
      request,
      style,
      supportsNativeN,
      supportsModeration,
      forceB64Json,
      ...(imageSizes ? { imageSizes } : {}),
      useImageResponses: false,
      member: params.gptMember === true,
      directOn: gptDirectConfigured(model),
    })
    if (!dispatched?.plan.calls[0]) throw new Error(`no image adapter for ${model}`)
    const primaryBodyObj = (dispatched.plan.freshBody?.() ??
      dispatched.plan.calls[0].body) as Record<string, unknown>
    const body = JSON.stringify(primaryBodyObj)
    // 无 DATABASE_URL 的纯内存单测即便宿主环境含 VERTEX_API_KEY 也退回单 key 直发，不依赖数据库表。
    const usePool = vertex && hasGeminiDirectPool() && Boolean(process.env.DATABASE_URL?.trim())

    const throwIfAborted = () => {
      if (session.deadline.timedOut) throw new UpstreamTimeoutError()
      if (session.externalSignal?.aborted) {
        throw session.externalSignal.reason ?? new DOMException('Aborted', 'AbortError')
      }
      if (session.deadline.signal.aborted) {
        throw session.deadline.signal.reason ?? new DOMException('Aborted', 'AbortError')
      }
    }

    const executeSingleFetch = async (
      target: GeminiTarget,
      apiKey: string,
      projectId?: string | null,
      capAt?: number,
      withRetry = vertex,
      hooks?: {
        onDispatched?: () => void
        onResolved?: () => void
        onRateLimit?: () => Promise<void>
      },
      slot?: {
        channelId: string
        preacquiredRelease?: () => void
        releasePending?: () => void
      },
    ): Promise<UpstreamCallResult> => {
      const requestUrl = projectId ? vertexProjectUrl(target.url, projectId) : target.url
      const capLeftMs = capAt === undefined ? undefined : capAt - Date.now()
      if (capLeftMs !== undefined && capLeftMs <= 0) {
        slot?.preacquiredRelease?.()
        slot?.releasePending?.()
        throw new VertexTimeCapError()
      }
      const queueSignal =
        capLeftMs === undefined
          ? session.deadline.signal
          : AbortSignal.any([session.deadline.signal, AbortSignal.timeout(capLeftMs)])
      const gateChannelId = slot?.channelId ?? target.concurrency?.channelId
      const acquireFromGate = () => {
        const acquiring = concurrencyGate.acquire(
          gateChannelId!,
          target.concurrency!.limit,
          queueSignal,
        )
        // acquire 已同步完成占位或入队，立刻释放待入队意向计数，避免重复计载或提前回落。
        slot?.releasePending?.()
        return acquiring
      }
      const release = slot?.preacquiredRelease
        ? slot.preacquiredRelease
        : target.concurrency && gateChannelId
          ? await acquireFromGate().catch((error: unknown) => {
              if (session.deadline.timedOut) throw session.queueTimeoutError()
              if (capAt !== undefined && !session.deadline.signal.aborted && Date.now() >= capAt)
                throw new VertexTimeCapError()
              throw error
            })
          : undefined
      const headers = buildHeaders(apiKey)
      const send = async () => {
        try {
          const response = await session.performFetch(
            requestUrl,
            { method: 'POST', headers, body: target.body },
            true,
            target.model,
            hooks?.onDispatched,
          )
          const parsed = await session.parseResponse(response)
          hooks?.onResolved?.()
          return parsed
        } catch (error) {
          if (upstreamStatusOf(error) !== undefined) {
            hooks?.onResolved?.()
          }
          if (isRateLimited(error) && hooks?.onRateLimit) await hooks.onRateLimit()
          throw error
        }
      }
      try {
        return withRetry
          ? await withVertexRateLimitRetry(
              send,
              session.deadline.signal,
              () => session.deadline.timedOut,
              capAt,
              {
                ...(params.taskId ? { taskId: params.taskId } : {}),
                model: target.model,
              },
            )
          : await send()
      } finally {
        release?.()
      }
    }

    const sendViaPool = async (
      target: GeminiTarget,
      capAt?: number,
    ): Promise<UpstreamCallResult> => {
      const estimatedInputTokens =
        Math.ceil((request.prompt?.length ?? 0) / 3) +
        (request.input_images?.length ?? 0) * 1_500 +
        2_000
      const estimate = estimateGeminiReservationMicroUsd(
        target.model,
        target.imageSize,
        1,
        estimatedInputTokens,
      )
      const probe = await beginGeminiProbe()
      const tried = new Set<string>()
      const rejected = new Set<string>()
      let lastError: unknown

      const bucketChannelId = (key: GeminiDirectKey): string | undefined =>
        target.concurrency
          ? `${target.concurrency.channelId}@${geminiDirectConcurrencyBucket(key, base)}`
          : undefined
      const orderByLoad = (candidates: readonly GeminiDirectKey[]): GeminiDirectKey[] => {
        if (!target.concurrency || !concurrencyGate.pendingCount) return [...candidates]
        return [...candidates].sort((a, b) => {
          const loadA = concurrencyGate.pendingCount!(bucketChannelId(a)!)
          const loadB = concurrencyGate.pendingCount!(bucketChannelId(b)!)
          return loadA - loadB || a.ordinal - b.ordinal
        })
      }
      const tryAcquireKeySlot =
        target.concurrency && concurrencyGate.tryAcquire
          ? (key: GeminiDirectKey) =>
              concurrencyGate.tryAcquire!(bucketChannelId(key)!, target.concurrency!.limit)
          : undefined
      const reservePendingKeySlot =
        target.concurrency && concurrencyGate.reservePending
          ? (key: GeminiDirectKey) => concurrencyGate.reservePending!(bucketChannelId(key)!)
          : undefined
      const reserveKey = async (exclude: ReadonlySet<string>, allowCooldown: boolean) => {
        if (tryAcquireKeySlot) {
          const immediate = await reserveGeminiDirectKey({
            estimateMicroUsd: estimate,
            exclude,
            allowCooldown,
            orderKeys: orderByLoad,
            tryAcquireSlot: tryAcquireKeySlot,
          })
          if (immediate) return { ...immediate, slotAcquired: true }
        }
        const queued = await reserveGeminiDirectKey({
          estimateMicroUsd: estimate,
          exclude,
          allowCooldown,
          orderKeys: orderByLoad,
          ...(reservePendingKeySlot ? { tryAcquireSlot: reservePendingKeySlot } : {}),
        })
        return queued ? { ...queued, slotAcquired: false } : null
      }

      while (true) {
        throwIfAborted()
        if (capAt !== undefined && Date.now() >= capAt) throw new VertexTimeCapError()
        let reserved = await reserveKey(tried, false)
        let usedCooldownFallback = false
        if (!reserved) {
          // 常规选钥无可用（含前一把刚失效/冷却后其余都在 429 冷却，或首把 429 切去备钥后备钥报 403/失效）时，
          // 仅排除硬拒绝（401/quota/403）的 key，借冷却中且未超预算、未停用的 key 直接走退避与模型回落；
          // 全部超预算、停用或硬拒绝则仍返回 null。
          reserved = await reserveKey(rejected, true)
          usedCooldownFallback = reserved !== null
        }
        if (!reserved) {
          throwIfAborted()
          log.error(
            { event: 'gemini.direct_keys_exhausted', model: target.model },
            'no usable Gemini direct key',
          )
          await reportGeminiPoolAvailability(target.model, false, probe)
          throw new GeminiDirectKeysExhaustedError(lastError)
        }
        const { key: activeKey, reservationId, releaseSlot, slotAcquired } = reserved
        const preacquiredRelease = slotAcquired ? releaseSlot : undefined
        const releasePending = slotAcquired ? undefined : releaseSlot
        tried.add(activeKey.fingerprint)

        let reservationSettled = false
        let hasDispatched = false
        let unresolvedDispatch = false
        let hasNextKey = false
        try {
          throwIfAborted()
          if (!usedCooldownFallback) {
            const another = await selectGeminiDirectKey({
              estimateMicroUsd: estimate,
              exclude: tried,
              allowCooldown: false,
            })
            hasNextKey = another !== null
          }

          const slotChannelId = bucketChannelId(activeKey)
          const result = await executeSingleFetch(
            target,
            activeKey.secret,
            activeKey.projectId,
            capAt,
            !hasNextKey,
            {
              onDispatched: () => {
                hasDispatched = true
                unresolvedDispatch = true
              },
              onResolved: () => {
                unresolvedDispatch = false
              },
              ...(hasNextKey
                ? {}
                : {
                    onRateLimit: async () => {
                      await markGeminiKeyCooldown(activeKey, { upstreamStatus: 429 })
                      await recordGeminiUsage({
                        ...(params.taskId ? { taskId: params.taskId } : {}),
                        model: target.model,
                        ...(target.imageSize ? { imageSize: target.imageSize } : {}),
                        images: 0,
                        status: 'rate_limited',
                        upstreamStatus: 429,
                        keyFingerprint: activeKey.fingerprint,
                      })
                    },
                  }),
            },
            slotChannelId
              ? {
                  channelId: slotChannelId,
                  ...(preacquiredRelease ? { preacquiredRelease } : {}),
                  ...(releasePending ? { releasePending } : {}),
                }
              : undefined,
          )
          const actualImages = countGeminiResponseImages(result.payload)
          if (actualImages > 0) await reportGeminiPoolAvailability(target.model, true, probe)
          // 请求已到达上游并消耗配额/输入 token：即便落账写库失败也不应释放预占，留着预占到租期结束守住月预算。
          reservationSettled = true
          await recordGeminiUsage({
            ...(params.taskId ? { taskId: params.taskId } : {}),
            model: target.model,
            ...(target.imageSize ? { imageSize: target.imageSize } : {}),
            images: actualImages,
            status: actualImages > 0 ? 'ok' : 'error',
            upstreamStatus: 200,
            keyFingerprint: activeKey.fingerprint,
            payload: result.payload,
            reservationId,
          })
          return result
        } catch (error) {
          lastError = error
          // 未出队列或在探查备用 key / 等待调度名额时失败：请求从未发往 Vertex，不计入密钥统计，直接释放预占。
          if (!hasDispatched) {
            throw error
          }
          const failure = classifyGeminiKeyFailure(error)
          const status = upstreamStatusOf(error)
          if (failure === 'cooldown' && hasNextKey) {
            await markGeminiKeyCooldown(activeKey, error)
            reservationSettled = await recordGeminiUsage({
              ...(params.taskId ? { taskId: params.taskId } : {}),
              model: target.model,
              ...(target.imageSize ? { imageSize: target.imageSize } : {}),
              images: 0,
              status: 'rate_limited',
              ...(status !== undefined ? { upstreamStatus: status } : {}),
              keyFingerprint: activeKey.fingerprint,
              reservationId,
            })
            log.warn(
              {
                event: 'gemini.direct_key_cooldown_switch',
                fingerprint: activeKey.label,
                model: target.model,
              },
              'gemini direct key hit 429, switching to next key',
            )
            continue
          }
          if (failure === 'cooldown') await reportGeminiPoolAvailability(target.model, false, probe)
          if (failure === 'invalid' || failure === 'quota' || failure === 'permission') {
            rejected.add(activeKey.fingerprint)
            await recordGeminiKeyRejection(activeKey, failure, error)
            reservationSettled = await recordGeminiUsage({
              ...(params.taskId ? { taskId: params.taskId } : {}),
              model: target.model,
              ...(target.imageSize ? { imageSize: target.imageSize } : {}),
              images: 0,
              status: 'error',
              ...(status !== undefined ? { upstreamStatus: status } : {}),
              keyFingerprint: activeKey.fingerprint,
              reservationId,
            })
            log.warn(
              {
                event:
                  failure === 'permission'
                    ? 'gemini.direct_key_permission_switch'
                    : 'gemini.direct_key_disabled_switch',
                fingerprint: activeKey.fingerprint,
                reason: failure,
                model: target.model,
              },
              'gemini direct key rejected, trying next key',
            )
            continue
          }
          const aborted = isAbortLikeError(error, Boolean(session.externalSignal?.aborted))
          // 仅对“已真正发出且尚未拿到明确响应”的在途请求按完整预占金额估算落账；
          // 收到明确 429 后在退避等待期间被取消（unresolvedDispatch === false）不计未知费用。
          if (
            unresolvedDispatch &&
            status === undefined &&
            (error instanceof UpstreamResultUnknownError ||
              error instanceof UpstreamTimeoutError ||
              aborted)
          ) {
            reservationSettled = true
            await recordGeminiUsage({
              ...(params.taskId ? { taskId: params.taskId } : {}),
              model: target.model,
              ...(target.imageSize ? { imageSize: target.imageSize } : {}),
              images: 1,
              status: 'error',
              billUnknown: true,
              unknownCostMicroUsd: estimate,
              keyFingerprint: activeKey.fingerprint,
              reservationId,
            })
            throw error
          }
          // 429 在 !hasNextKey 分支已由 onRateLimit 记过 rate_limited，退避期取消也不再多记 error；
          // 其它已派发错误（如 400 / 5xx）记一条 error；若记账写库失败则由 finally 兜底释放预占。
          if (!isRateLimited(error) && !(error instanceof VertexTimeCapError) && !aborted) {
            reservationSettled = await recordGeminiUsage({
              ...(params.taskId ? { taskId: params.taskId } : {}),
              model: target.model,
              ...(target.imageSize ? { imageSize: target.imageSize } : {}),
              images: 0,
              status: 'error',
              ...(status !== undefined ? { upstreamStatus: status } : {}),
              keyFingerprint: activeKey.fingerprint,
              reservationId,
            })
          }
          throw error
        } finally {
          releaseSlot?.()
          if (!reservationSettled) {
            await releaseGeminiReservation(reservationId)
          }
        }
      }
    }

    const sendVia = (target: GeminiTarget, capAt?: number) =>
      usePool
        ? sendViaPool(target, capAt)
        : executeSingleFetch(target, key, undefined, capAt, vertex)

    const primary: GeminiTarget = {
      model,
      url,
      body,
      imageSize: readBodyImageSize(primaryBodyObj, request.image_size),
      concurrency,
    }
    const fallback = vertex
      ? resolveVertexFallback(model, params.rateLimitFallbackModel, request, base, key)
      : undefined
    const capAt = fallback ? params.rateLimitFallbackAt : undefined
    let fallbackImages = 0
    const merge = (results: UpstreamCallResult[]) => {
      const merged = mergeGeminiCandidateResults(results)
      if (!fallback || fallbackImages === 0) return merged
      return {
        payload: {
          ...(merged.payload as Record<string, unknown>),
          model_fallback: modelFallbackRecord(model, fallback.model, fallbackImages),
        },
      }
    }
    const result = await fanOutRequests(
      request.n,
      async () => {
        try {
          return await sendVia(primary, capAt)
        } catch (error) {
          const capped = error instanceof VertexTimeCapError
          if (!fallback || !(capped || isRateLimited(error)) || session.deadline.signal.aborted)
            throw error
          log.warn(
            {
              event: 'upstream.vertex_rate_limit_fallback',
              requestedModel: model,
              fallbackModel: fallback.model,
              reason: capped ? 'time_cap' : 'rate_limited',
            },
            'vertex rate limit exhausted, falling back',
          )
          const fallbackResult = await sendVia(fallback)
          fallbackImages += 1
          return fallbackResult
        }
      },
      (results) => merge(results),
      params.reconciliationRequired,
      session.cancelled,
    ).then((merged) =>
      (request.n ?? 1) <= 1 && fallback && fallbackImages > 0 ? merge([merged]) : merged,
    )
    return stampReceipt(result, dispatched.plan)
  },
}

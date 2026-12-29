import { videoModelSupportOf } from '@image-playground/shared'
import type {
  TaskFinishedEvent,
  TaskSubmissionContext,
  TasksCancelledEvent,
} from '../modules/execution'
import { analyticsEnabled, captureServerEvent, trackAnalyticsWork } from './analytics'
import { loadMeteringPort } from './billing-ports'
import { extractMeta } from './extractImages'

/**
 * 生成任务的产品分析事件（generation_submitted / completed / failed / cancelled）。
 * 只报模型、入口、数量、耗时、错误类型和积分这类度量，不报提示词、参考图或产物地址。
 */

function mediaType(model: string): 'image' | 'video' {
  return videoModelSupportOf(model) ? 'video' : 'image'
}

/** 任务所在事务提交后调用；同步返回，不等网络。 */
export function captureGenerationSubmitted(context: TaskSubmissionContext): void {
  const { input } = context
  if (!input.userId || !analyticsEnabled()) return
  const request = input.request
  const media = input.video ? 'video' : mediaType(input.model)
  // 图片没选画质、尺寸就是自动档；视频没有这两项，留空，免得混进自动档的统计。
  const unset = media === 'image' ? 'auto' : null
  captureServerEvent({
    event: 'generation_submitted',
    distinctId: input.userId,
    timestamp: context.submittedAt,
    dedupeKey: context.taskId,
    properties: {
      task_id: context.taskId,
      client_request_id:
        request.client_request_id &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(request.client_request_id)
          ? request.client_request_id
          : undefined,
      model: input.model,
      provider: input.provider,
      media_type: media,
      entry: input.entry,
      is_agent: Boolean(input.agent),
      in_project: context.projectOutputsReserved === true,
      input_image_count: request.input_images?.length ?? 0,
      has_mask: Boolean(request.mask),
      output_count: request.n ?? 1,
      size: request.size ?? request.image_size ?? unset,
      quality: request.quality ?? unset,
      credits_reserved: context.reservedCredits,
    },
  })
}

function durations(event: TaskFinishedEvent): Record<string, number | undefined> {
  const total = event.submittedAt ? event.completedAt - event.submittedAt : undefined
  // started_at is overwritten on every claim, including archive recovery.
  const beforeLastClaim =
    event.submittedAt && event.startedAt ? event.startedAt - event.submittedAt : undefined
  const run = event.startedAt ? event.completedAt - event.startedAt : undefined
  const valid = (value: number | undefined) =>
    value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
  return {
    duration_ms: valid(total),
    before_last_claim_ms: valid(beforeLastClaim),
    last_attempt_ms: valid(run),
  }
}

function outputProperties(event: TaskFinishedEvent) {
  const meta =
    event.provider && event.resultPayload
      ? extractMeta(event.provider, event.resultPayload)
      : undefined
  const linked = event.media?.filter((link) => link.role === 'output').length ?? 0
  return {
    output_count: linked || (meta?.images.length ?? 0),
    actual_size: meta?.actual_params?.size ?? null,
    actual_quality: meta?.actual_params?.quality ?? null,
  }
}

/**
 * 查账最多等这么久，超时按 `credits_charged: null` 照常上报。保证事件总能在退出窗口
 * （`shutdownAnalytics` 的 7 秒）内入队发出，而不是卡在慢查询上被进程退出丢掉。
 */
export const CREDIT_LOOKUP_TIMEOUT_MS = 2_000

/** 同时在查的账最多这么多条；计费端卡住时不再叠加新查询，直接按 null 上报，避免资源越积越多。 */
const MAX_CONCURRENT_CREDIT_LOOKUPS = 20
let creditLookupsInFlight = 0

async function lookupChargedCredits(event: TaskFinishedEvent): Promise<number | null> {
  const metering = await loadMeteringPort()
  const credits = await metering.taskCredits({ taskIds: [event.taskId] })
  return credits[event.taskId] ?? null
}

async function chargedCredits(event: TaskFinishedEvent): Promise<number | null> {
  if (event.meteringMode === 'none') return 0
  if (creditLookupsInFlight >= MAX_CONCURRENT_CREDIT_LOOKUPS) return null
  creditLookupsInFlight += 1
  const lookup = lookupChargedCredits(event)
    .catch(() => null)
    .finally(() => {
      creditLookupsInFlight -= 1
    })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CREDIT_LOOKUP_TIMEOUT_MS)
  })
  try {
    return await Promise.race([lookup, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** 终态事务提交后调用。实扣积分要问计费账本，放到后台去查，不占调用方的时间。 */
export function captureGenerationFinished(event: TaskFinishedEvent): void {
  if (event.taskKind && event.taskKind !== 'queue') return
  if (!event.userId || !analyticsEnabled()) return
  const userId = event.userId
  const base = {
    task_id: event.taskId,
    model: event.model,
    media_type: mediaType(event.model),
    is_agent: Boolean(event.agentConversationId),
    upstream_invocation_count: event.upstreamInvocationCount,
    ...durations(event),
  }
  if (event.status === 'cancelled') {
    captureServerEvent({
      event: 'generation_cancelled',
      distinctId: userId,
      timestamp: event.completedAt,
      dedupeKey: event.taskId,
      properties: { ...base, cancel_reason: event.errorType ?? null },
    })
    return
  }
  trackAnalyticsWork(
    (async () => {
      const credits = await chargedCredits(event)
      captureServerEvent(
        event.status === 'completed'
          ? {
              event: 'generation_completed',
              distinctId: userId,
              timestamp: event.completedAt,
              dedupeKey: event.taskId,
              properties: { ...base, ...outputProperties(event), credits_charged: credits },
            }
          : {
              event: 'generation_failed',
              distinctId: userId,
              timestamp: event.completedAt,
              dedupeKey: event.taskId,
              properties: {
                ...base,
                error_type: event.errorType ?? 'unknown',
                upstream_status: event.upstreamStatus ?? null,
                credits_charged: credits,
              },
            },
      )
    })(),
  )
}

export function captureGenerationsCancelled(event: TasksCancelledEvent): void {
  if (!analyticsEnabled()) return
  for (const task of event.tasks) {
    if (!task.userId || (task.taskKind && task.taskKind !== 'queue')) continue
    const envelope = {
      distinctId: task.userId,
      timestamp: event.completedAt,
      dedupeKey: task.taskId,
    }
    const properties = {
      task_id: task.taskId,
      is_agent: Boolean(task.agentConversationId),
      model: task.model,
      media_type: task.model ? mediaType(task.model) : undefined,
      upstream_invocation_count: task.upstreamInvocationCount,
      duration_ms:
        task.submittedAt && event.completedAt >= task.submittedAt
          ? event.completedAt - task.submittedAt
          : undefined,
    }
    captureServerEvent(
      event.failedAs
        ? {
            ...envelope,
            event: 'generation_failed',
            properties: { ...properties, error_type: event.failedAs },
          }
        : {
            ...envelope,
            event: 'generation_cancelled',
            properties: { ...properties, cancel_reason: 'user' },
          },
    )
  }
}

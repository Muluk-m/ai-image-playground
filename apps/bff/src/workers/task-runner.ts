import {
  type ImageRateRequest,
  imageRateMultiplier,
  isContentPolicyEmptyResult,
  isContentPolicyRejection,
  isGptCeilingEntry,
  isModelUnavailableRejection,
  QUEUE_TIMEOUTS,
  type TaskErrorType,
} from '@image-playground/shared'
import { config } from '../config'
import { isCapabilityEnabled } from '../lib/capabilities'
import { describeEmptyResult, extractMeta, resolveImageBytesRef } from '../lib/extractImages'
import {
  archiveGenerationOutputs,
  type GenerationMediaLink,
  generationSourceCheckpoint,
  KnownMediaBytes,
  missingGenerationOutputs,
  retainsQueueOutputs,
  spoolGenerationOutputs,
} from '../lib/generationMedia'
import { isActiveMember } from '../lib/gpt-membership'
import {
  archiveOutputImages,
  fetchSourceImage,
  hydrateInputImages,
  MaskedOutputArchiveError,
  ObjectStorageError,
} from '../lib/imageArchive'
import { log } from '../lib/logger'
import { knownInactiveModels, refreshInactiveModels } from '../lib/model-availability'
import type { TaskUsage } from '../lib/private-overlay'
import { MediaError } from '../lib/projectMedia'
import { isAbortError } from '../lib/queueProvider'
import {
  isRetryableError,
  planNextAttempt,
  shouldRetryEmptyResult,
  vertexServerErrorRetryBefore,
} from '../lib/retry'
import { taskFailureLogLevel } from '../lib/task-failure-log'
import { runInLinkedSpan } from '../lib/telemetry'
import {
  callUpstream,
  extractUpstreamFailure,
  type UpstreamCallParams,
  UpstreamPartialResultError,
  UpstreamResultUnknownError,
  UpstreamTimeoutError,
} from '../lib/upstream'
import { GptImage26RouteUnavailableError, ImagePlanRequiredError } from '../lib/upstream/errors'
import { GeminiDirectKeysExhaustedError } from '../lib/upstream/gemini-keys'
import { gptDirectConfigured } from '../lib/upstream/gpt-routing'
import { partialFailureOf } from '../lib/upstream/partial'
import {
  getMaskedEditExecutionHook,
  type MaskedOutputTransform,
  MissingTaskExecutionHookError,
  type TerminalTaskUpdate,
} from '../modules/execution'
import { archivedGenerationOutcome } from './archivedGenerationOutcome'
import { claimTaskExecution, type TaskExecution } from './task-execution'

const ARCHIVE_RETRY_BUDGET_MS = 60 * 60_000

/**
 * 单 task 后台执行：把 status 推进到 in_progress → completed/failed/cancelled。
 *
 * 只由独立 worker scheduler 调用；scheduler 负责 provider 并发与 durable retry。
 *
 * 认领与写入都在执行句柄上（`task-execution.ts`）：认领成功才有句柄，这一行的每一次写
 * 都带 `status='in_progress' ∧ 本次令牌 ∧ 租约未过期`。所以 cancel route 已经把 status
 * 写成 'cancelled'、或另一个实例接手了这一行时，worker 这边一律 no-op，不会反悔覆盖。
 *
 * cancel 真打断：句柄登记在进程内的在跑表里，scheduler 观察到数据库取消状态后调
 * abortRunningTask(id) 中断 fetch；失租时句柄自己 abort。
 *
 * abort 之后 runTask 不写任何终态：cancel route 已经自己写了 'cancelled'，停机 abort
 * 则由 worker-index 按 id 交给 recoverTasksByIds 写回可重试。
 */

/**
 * 任务「失败 / 没图」分支共享的重试调度。返回 true 表示已安排重试（调用方应 return），
 * false 表示该走终态 failed。调用方传 retryable 自己决定（按 err 还是按 payload 判）。
 */
async function tryScheduleRetry(
  execution: TaskExecution,
  attemptJustFailed: number,
  retryable: boolean,
  errSummary: string,
  retryBefore?: number,
): Promise<boolean> {
  if (!retryable || execution.task.reconciliation_required) return false
  const plan = planNextAttempt(attemptJustFailed)
  if (!plan.shouldRetry) return false
  if (retryBefore !== undefined && plan.nextRetryAt >= retryBefore) {
    log.info(
      {
        event: 'task.retry_window_elapsed',
        taskId: execution.taskId,
        attempt: attemptJustFailed,
        nextRetryAt: plan.nextRetryAt,
        retryBefore,
      },
      'Vertex server error: task retry would exceed the retry window',
    )
    return false
  }
  if (!(await execution.requeue(attemptJustFailed, plan.nextRetryAt))) return false

  log.warn(
    {
      event: 'task.retry_scheduled',
      taskId: execution.taskId,
      attempt: attemptJustFailed,
      nextAttempt: attemptJustFailed + 1,
      delayMs: plan.delayMs,
      err: errSummary,
    },
    'task transient failure, scheduling retry',
  )
  return true
}

export async function runTask(id: string): Promise<void> {
  // 认领带 status='queued' 与 next_retry_at 已到两道守卫，避免 scheduler 或外部误调
  // runTask 让等待中的重试任务提前起跑。
  const execution = await claimTaskExecution(id)
  if (!execution) return
  // 认领之后才知道 traceparent，所以认领本身不在链路里；中断收尾的日志要在里面，排查时才查得到。
  await runInLinkedSpan(
    'task.execute',
    execution.task.traceparent,
    {
      'task.id': id,
      'task.provider': execution.task.provider,
      'task.model': execution.task.model,
      // 与 task.retry_scheduled 日志同一口径：首次执行是第 1 次。
      'task.attempt': execution.task.attempt_count + 1,
    },
    async () => {
      try {
        await executeTask(execution)
      } catch (error) {
        if (await execution.reconcile('执行中断，上游结果待核查')) throw error
        await execution.finish({
          status: 'failed',
          errorType: 'interrupted',
          errorMessage: '任务执行异常',
          preserveArchive: true,
          completedAt: Date.now(),
        })
        throw error
      } finally {
        execution.release()
      }
    },
  )
}

async function executeTask(execution: TaskExecution): Promise<void> {
  const now = () => Date.now()
  const { taskId: id, task, claimedAt, signal } = execution
  let request = task.request_payload

  log.info(
    {
      event: 'task.started',
      taskId: id,
      userId: task.user_id,
      provider: task.provider,
      model: task.model,
      idleSlot: execution.idleSlot,
    },
    'task started',
  )

  // 已提交过的上游异步任务：接着轮，只补提交缺口，已有 id 永不重提。
  const resume =
    task.upstream_task_ids?.length && task.upstream_submitted_at !== null
      ? {
          taskIds: task.upstream_task_ids,
          invocationCount: task.upstream_invocation_count,
          submittedAt: task.upstream_submitted_at,
          pollOnly: task.upstream_invocation_count > task.upstream_task_ids.length,
        }
      : undefined

  const cloudArchive = Boolean(task.user_id && isCapabilityEnabled('accounts:sync'))
  const outputMaxBytes = request.video
    ? config.operator.quotas['sync:asset-video-bytes']
    : config.operator.quotas['sync:asset-image-bytes']
  let archivePayload = task.archive_payload
  let receivedImages = false
  let protectOutput: MaskedOutputTransform | undefined
  let fallbackModel: string | undefined
  const fallbackAt = task.submitted_at + config.upstream.vertexFallbackAfterMs
  // 过了原模型总时限，没出的几张已经交给回落模型试过，失败就是终态，不再整单重跑。
  const pastFallbackCap = () => fallbackModel !== undefined && Date.now() >= fallbackAt
  const stopExpiredArchive = async (cause?: unknown): Promise<boolean> => {
    if (!archivePayload) return false
    const startedAt = task.archive_retry_started_at ?? claimedAt
    if (now() - startedAt < ARCHIVE_RETRY_BUDGET_MS) return false
    const failed = await execution.finish({
      status: 'failed',
      errorType: 'object_storage_error',
      errorMessage: '图片已生成，但保存结果连续失败超过 1 小时，已停止自动重试。请联系支持。',
      preserveArchive: true,
      completedAt: now(),
    })
    if (failed)
      log.error(
        { event: 'task.archive_retry_exhausted', taskId: id, startedAt, err: String(cause) },
        'generated output archive exceeded retry budget',
      )
    return true
  }
  const maskedHooks =
    request.preserve_outside_mask || request.masked_crop ? getMaskedEditExecutionHook() : undefined
  try {
    if (await stopExpiredArchive()) return
    if ((cloudArchive || task.reconciliation_required) && !archivePayload) {
      const preserved = await execution.preserveInputs(request)
      if (!preserved) return
      request = preserved
    }
    // 入库时直接用手里这份字节，不再回对象存储读：输入刚读来送上游，结果下面刚写进去。
    const known = new KnownMediaBytes()
    const hydratedRequest = await hydrateInputImages(request, { onObjectRead: known.rememberRead })
    // 老任务只有 preserve_outside_mask、没有 masked_original_size：那时不补边，交付时也不裁边。
    const masked = request.preserve_outside_mask
      ? await maskedHooks!.protectMaskedOutput(
          hydratedRequest.input_images?.[0] ?? '',
          hydratedRequest.mask ?? '',
          request,
        )
      : undefined
    protectOutput = masked
    if (archivePayload) {
      archivePayload = await spoolGenerationOutputs(
        id,
        task.provider,
        archivePayload,
        protectOutput,
        signal,
        known,
        { maxBytes: outputMaxBytes },
      )
      if (!(await execution.saveCheckpoint(archivePayload))) return
      const missing = await missingGenerationOutputs(id, task.provider, archivePayload)
      const media = await archiveGenerationOutputs(
        task.user_id!,
        task.provider,
        archivePayload,
        request,
        missing,
        known,
      )
      await finishArchived(execution, {
        candidate: retainsQueueOutputs(request),
        missing: missing.size > 0,
        media,
        usage: deliveredUsage(archivePayload, {
          model: task.model,
          request,
          metering: task.metering,
        }),
        resultPayload: archivePayload,
      })
      return
    }
    // 原模型的总时限从提交算起（含排队与之前的重试），到点没出的几张改用回落模型。
    fallbackModel =
      task.provider === 'gemini' ? await rateLimitFallbackModel(task.model) : undefined
    await execution.recordGptKey(null)
    const gptMember = gptDirectConfigured(task.model)
      ? await isActiveMember(task.user_id)
      : undefined
    // 截图说明只换算用户原文中的坐标。最后补充的选区坐标已在上游画幅内。
    const upstreamRequest = request.masked_crop
      ? {
          ...hydratedRequest,
          ...(await maskedHooks!.cropMaskedUpstream(
            hydratedRequest,
            request.masked_crop,
            request.masked_original_size,
          )),
        }
      : hydratedRequest
    if (masked) upstreamRequest.prompt = `${upstreamRequest.prompt}\n\n${masked.selectionNote}`
    const upstreamCall: UpstreamCallParams = {
      reconciliationRequired: task.reconciliation_required,
      taskId: id,
      strictImageRequest: request.strict_image_request,
      model: task.model,
      ...(gptMember !== undefined
        ? {
            gptMember,
            gptDefaultHighQuality: gptMember && !isGptCeilingEntry(task.metering?.tier?.entry),
          }
        : {}),
      persistedGptRoute: task.gpt_route,
      onGptRoute: (route) => execution.recordGptRoute(route),
      onImage26Degrade: (record) => execution.recordImage26Degrade(record),
      onGptKey: (fingerprint) => execution.recordGptKey(fingerprint),
      provider: task.provider,
      request: upstreamRequest,
      signal,
      resume,
      ...(fallbackModel
        ? { rateLimitFallbackModel: fallbackModel, rateLimitFallbackAt: fallbackAt }
        : {}),
      onUpstreamTaskIds: (taskIds) =>
        execution.recordUpstreamTaskIds(taskIds, resume !== undefined),
      onRequestDispatched: (dispatchId) => execution.recordDispatchStarted(dispatchId),
      onUpstreamTaskId: (dispatchId, upstreamTaskId) =>
        execution.recordDispatchTaskId(dispatchId, upstreamTaskId),
      onRequestId: (dispatchId, requestId) =>
        execution.recordDispatchRequestId(dispatchId, requestId),
      beforeRequest: async () => {
        if (resume && task.upstream_invocation_count > resume.taskIds.length) {
          throw new UpstreamResultUnknownError('上次提交的部分结果未知，未重复生成')
        }
        if (task.reconciliation_required) {
          const dispatchId = await execution.recordDispatchIntent()
          if (dispatchId) return dispatchId
        } else if (await execution.recordUpstreamInvocation()) return
        // 记不上账就是这一行不归我了：扇出的其余请求一并停掉。
        execution.abort()
        throw new DOMException('Task is no longer running', 'AbortError')
      },
    }
    const { payload } = await callUpstream(upstreamCall).catch(async (error) => {
      if (
        !(error instanceof UpstreamTimeoutError) ||
        (resume && resume.submittedAt <= claimedAt - QUEUE_TIMEOUTS.UPSTREAM_HARD_TIMEOUT_MS)
      )
        throw error
      const persisted = await execution.readUpstreamSubmission()
      if (!persisted) throw error
      return callUpstream({
        ...upstreamCall,
        persistedGptRoute: persisted.gptRoute,
        resume: {
          taskIds: persisted.taskIds,
          invocationCount: persisted.invocationCount,
          submittedAt: persisted.submittedAt,
          pollOnly: true,
        },
      })
    })
    const meta = extractMeta(task.provider, payload)
    if (meta.images.length === 0) {
      const message = describeEmptyResult(task.provider, payload)
      const attemptJustFailed = task.attempt_count + 1
      // 审核拒绝与「上游抽风没出图」的出路不同：前者要改提示词，后者再跑一次就好。
      const blocked = isContentPolicyEmptyResult(task.provider, payload)
      // 遮罩提交一律不自动重生成：失败就是终态，要不要再来一次由那一轮的智能体决定。
      if (
        !request.preserve_outside_mask &&
        (await tryScheduleRetry(
          execution,
          attemptJustFailed,
          !blocked && !pastFallbackCap() && shouldRetryEmptyResult(task.provider, payload),
          `no_image: ${message}`,
        ))
      ) {
        return
      }
      await execution.finish({
        status: 'failed',
        errorMessage: message,
        errorType: blocked ? 'content_policy' : 'upstream_no_image',
        resultPayload: payload as Record<string, unknown>,
        completedAt: now(),
      })
      log.warn(
        {
          event: 'task.upstream_no_image',
          taskId: id,
          provider: task.provider,
          attempt: attemptJustFailed,
        },
        'upstream returned no image (terminal)',
      )
      return
    }
    receivedImages = true
    if (cloudArchive) {
      archivePayload = generationSourceCheckpoint(id, task.provider, payload)
      if (archivePayload) {
        try {
          if (!(await execution.saveCheckpoint(archivePayload))) return
        } catch {
          // Keep the successful response alive; a checkpoint outage must not discard its bytes.
          log.warn(
            { event: 'task.checkpoint_delayed', taskId: id },
            'saving original before retrying archive checkpoint',
          )
        }
      }
    }
    const archivedPayload = cloudArchive
      ? await spoolGenerationOutputs(id, task.provider, payload, protectOutput, signal, known, {
          maxBytes: outputMaxBytes,
        })
      : await archiveOutputImages(id, task.provider, payload, protectOutput)
    if (cloudArchive) {
      archivePayload = archivedPayload
      if (!(await execution.saveCheckpoint(archivePayload))) return
    }
    const media = cloudArchive
      ? await archiveGenerationOutputs(
          task.user_id!,
          task.provider,
          archivedPayload,
          request,
          undefined,
          known,
        )
      : undefined
    const settled = await finishArchived(execution, {
      candidate: retainsQueueOutputs(request),
      missing: false,
      media,
      usage: deliveredUsage(archivedPayload, {
        model: task.model,
        request,
        metering: task.metering,
      }),
      resultPayload: archivedPayload,
    })
    if (!settled) return
    log.info(
      {
        event: 'task.completed',
        taskId: id,
        imageCount: meta.images.length,
        ...(partialFailureOf(archivedPayload)
          ? { partialFailure: partialFailureOf(archivedPayload) }
          : {}),
        idleSlot: execution.idleSlot,
        elapsedMs: now() - claimedAt,
      },
      'task completed',
    )
  } catch (err) {
    if (err instanceof MissingTaskExecutionHookError) throw err
    // AbortError = cancel route 主动 abort。cancel.ts 已经写 status='cancelled'，
    // 下面的写入因句柄的 fence 与 status 守卫自然 no-op。
    // cancel route 已经写好 'cancelled'；停机 abort 由 worker-index 按 id 回收。
    if (isAbortError(err)) {
      log.info({ event: 'task.aborted', taskId: id }, 'task aborted')
      return
    }
    if (err instanceof UpstreamPartialResultError && cloudArchive && !archivePayload) {
      archivePayload = generationSourceCheckpoint(id, task.provider, err.payload)
    }
    if (
      err instanceof UpstreamResultUnknownError &&
      (task.reconciliation_required || err.requiresReconciliation)
    ) {
      if (archivePayload) await execution.saveCheckpoint(archivePayload)
      await execution.reconcile(err.message, { requireReconciliation: err.requiresReconciliation })
      return
    }
    const rejectedMaskedOutput =
      err instanceof MaskedOutputArchiveError &&
      Boolean(maskedHooks?.isMaskedOutputError(err.cause))
    const terminalArchiveMediaError =
      Boolean(archivePayload) &&
      err instanceof MediaError &&
      (err.message === 'media_quota_exceeded' || err.status === 422)
    if (archivePayload && !rejectedMaskedOutput && !terminalArchiveMediaError) {
      if (await stopExpiredArchive(err)) return
      await execution.requeueArchive(Date.now() + 60_000, archivePayload)
      log.warn(
        { event: 'task.archive_retry', taskId: id, err: String(err) },
        'generated output awaiting durable archive',
      )
      return
    }
    const isTimeout = err instanceof UpstreamTimeoutError
    const isUnknownResult = err instanceof UpstreamResultUnknownError
    const isStorageError =
      (err instanceof ObjectStorageError && !rejectedMaskedOutput) || terminalArchiveMediaError
    const message = isTimeout
      ? `上游超时：BFF 等待超过 ${Math.round(QUEUE_TIMEOUTS.UPSTREAM_HARD_TIMEOUT_MS / 60000)} 分钟未拿到响应`
      : terminalArchiveMediaError
        ? err.message === 'media_quota_exceeded'
          ? '云端存储空间已满，无法保存生成结果。请清理部分作品或素材后重试。'
          : '生成结果校验失败，无法保存到云端。'
        : err instanceof Error
          ? err.message
          : String(err)
    const upstreamFailure = extractUpstreamFailure(err)
    const errorType: TaskErrorType =
      err instanceof ImagePlanRequiredError
        ? 'plan_required'
        : err instanceof GptImage26RouteUnavailableError ||
            err instanceof GeminiDirectKeysExhaustedError
          ? // 单个渠道或项目权限失败不能把整个模型自动下架。
            'upstream_error'
          : isStorageError
            ? 'object_storage_error'
            : isUnknownResult
              ? 'upstream_result_unknown'
              : isContentPolicyRejection({
                    status: upstreamFailure.status,
                    message,
                    payload: upstreamFailure.body,
                  })
                ? 'content_policy'
                : isModelUnavailableRejection({ message, payload: upstreamFailure.body })
                  ? 'model_unavailable'
                  : upstreamFailure.status === 429
                    ? 'rate_limited'
                    : 'upstream_error'

    const attemptJustFailed = task.attempt_count + 1
    if (
      !request.preserve_outside_mask &&
      (await tryScheduleRetry(
        execution,
        attemptJustFailed,
        // 上游明说这个模型没有可用账号：原样重试还是这句，每次让用户多等几十秒（10-29 flare 事故一单等了约 50 秒），
        // 直接失败、下架模型、退积分。
        errorType !== 'model_unavailable' &&
          !(cloudArchive && receivedImages) &&
          !pastFallbackCap() &&
          isRetryableError(err),
        message,
        vertexServerErrorRetryBefore(err, task.submitted_at),
      ))
    ) {
      return
    }

    const failed = await execution.finish({
      status: 'failed',
      errorMessage: message,
      errorType,
      ...(terminalArchiveMediaError && archivePayload ? { preserveArchive: true } : {}),
      ...(err instanceof UpstreamPartialResultError
        ? {
            resultPayload: await archiveOutputImages(id, task.provider, err.payload, protectOutput),
          }
        : {}),
      ...(err instanceof MaskedOutputArchiveError
        ? {
            resultPayload: {
              masked_edit_candidates: err.candidates.map((candidate) =>
                cloudArchive ? { ...candidate, store: 'durable' } : candidate,
              ),
            },
          }
        : {}),
      upstreamStatus: upstreamFailure.status,
      upstreamBody: upstreamFailure.body,
      completedAt: now(),
    })
    if (failed) {
      log[taskFailureLogLevel(errorType)](
        {
          event: 'task.failed',
          taskId: id,
          idleSlot: execution.idleSlot,
          errorType,
          attempt: attemptJustFailed,
          upstreamStatus: upstreamFailure.status,
          ...(err instanceof MediaError ? { mediaErrorCode: err.message } : {}),
          err: message,
        },
        'task failed',
      )
    }
  }
}

const ARCHIVE_INTERRUPTED = '部分原件在保存前中断，已保留可恢复的图片；不会自动重新生成'
const NO_ARCHIVED_OUTPUT = '上游没有留下可保存的图片'

/** 归档收口。失败不带用量，结算走现有的 failed 退款；candidate 的空链接仍算完成。 */
async function finishArchived(
  execution: { finish: (update: TerminalTaskUpdate) => Promise<boolean> },
  input: {
    candidate: boolean
    missing: boolean
    media: readonly GenerationMediaLink[] | undefined
    usage: { actualUsage?: TaskUsage }
    resultPayload: TerminalTaskUpdate['resultPayload']
  },
): Promise<boolean> {
  const outcome = archivedGenerationOutcome(input)
  if (outcome.status === 'failed') {
    await execution.finish({
      status: 'failed',
      errorType: outcome.errorType,
      errorMessage:
        outcome.errorType === 'upstream_result_unknown' ? ARCHIVE_INTERRUPTED : NO_ARCHIVED_OUTPUT,
      ...(input.media ? { media: [...input.media] } : {}),
      resultPayload: input.resultPayload,
      completedAt: Date.now(),
    })
    return false
  }
  await execution.finish({
    status: 'completed',
    ...input.usage,
    ...(input.media ? { media: [...input.media] } : {}),
    resultPayload: input.resultPayload,
    completedAt: Date.now(),
  })
  return true
}

/**
 * 部分出图（结果里有 `partial_failure`）只按交付张数结算：冻结的是要的张数，没出的那几张随结算退回。
 * 倍率沿用提交时写进 `metering` 的那一份。在途旧任务当时按 1 预扣，不能用新表重算成更高的结算额。
 * 没有这份快照的旧行才按原请求现算（仍不看回图像素）。
 * 高档单落到 sub2api 的降档由 finishTask 按任务行上记的通道统一改判，这里不看。
 * 整单都出了图不带用量，结算照旧按冻结额。旧任务重试另建任务，按落库请求重新计价。
 */
function deliveredUsage(
  payload: unknown,
  task: {
    model: string
    request: ImageRateRequest
    metering?: { unitMultiplier?: number } | null
  },
): { actualUsage?: TaskUsage } {
  const partial = partialFailureOf(payload)
  if (!partial) return {}
  const frozen = task.metering?.unitMultiplier
  const unitMultiplier =
    typeof frozen === 'number' && Number.isFinite(frozen) && frozen > 0
      ? frozen
      : imageRateMultiplier(task.model, task.request)
  return {
    actualUsage: {
      quantity: Math.max(0, partial.requested - partial.failed),
      unitMultiplier,
    },
  }
}

/** 停用清单最多这么久查一次：每单都查会让批量任务一直打 model_availability。 */
const INACTIVE_REFRESH_MS = 30_000
let inactiveRefresh: { at: number; done: Promise<unknown> } | undefined

/**
 * Vertex 429 回落到哪个模型：运营配置的（默认 gemini-nano-banana-2.1），`off` 关掉；
 * 和原模型相同、或在「模型」页停用的都不回落。停用清单在 worker 进程里没有别处刷新，这里顺手查一次
 * （最多 30 秒查一次，失败沿用上次结果）。
 */
async function rateLimitFallbackModel(model: string): Promise<string | undefined> {
  const fallback = config.upstream.vertexRateLimitFallbackModel
  if (!fallback || fallback === 'off' || fallback === model) return undefined
  const now = Date.now()
  if (!inactiveRefresh || now - inactiveRefresh.at >= INACTIVE_REFRESH_MS)
    inactiveRefresh = { at: now, done: refreshInactiveModels() }
  // 并发进来的都等同一次刷新，不会在刷新完成前拿旧清单（进程刚起时清单是空的）。
  await inactiveRefresh.done
  return knownInactiveModels().has(fallback) ? undefined : fallback
}

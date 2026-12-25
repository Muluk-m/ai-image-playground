import { taskFailureCode } from '@image-playground/shared'
import {
  registerTaskLifecycleListener,
  type TaskLifecycleListener,
} from '../modules/execution/task-lifecycle-bus'

const generationMediaListener: TaskLifecycleListener = {
  id: 'generation-media',
  stage: 'before-settlement',
  async onTaskFinished(tx, event) {
    if (!event.userId || !event.media) return
    const { publishGenerationImages } = await import('../lib/generationMedia')
    await publishGenerationImages(tx, event.userId, event.taskId, event.media)
  },
}

const projectArchiveListener: TaskLifecycleListener = {
  id: 'project-archive',
  stage: 'before-settlement',
  async onTaskFinished(tx, event) {
    if (!event.userId) return
    const [{ publishProjectOutputs }, { partialFailureOf }] = await Promise.all([
      import('../lib/projectArchive'),
      import('../lib/upstream/partial'),
    ])
    const partial = partialFailureOf(event.resultPayload)
    const failure =
      event.status === 'failed'
        ? taskFailureCode(event.errorType)
        : // 部分出图：没出的那几个预留位置留成失败占位，不悄悄收掉。
          partial
          ? taskFailureCode(partial.type)
          : undefined
    await publishProjectOutputs(tx, event.userId, event.taskId, event.media ?? [], failure)
  },
  async onTasksCancelled(tx, event) {
    const { publishProjectOutputs } = await import('../lib/projectArchive')
    for (const task of event.tasks) {
      if (task.userId) {
        await publishProjectOutputs(tx, task.userId, task.taskId, [], event.failedAs)
      }
    }
  },
}

const billingSettlementListener: TaskLifecycleListener = {
  id: 'billing-settlement',
  stage: 'settlement',
  async prepare() {
    const { loadMeteringPort } = await import('../lib/billing-ports')
    await loadMeteringPort()
  },
  async onTaskFinished(tx, event) {
    if (event.meteringMode === 'none') return
    const { loadMeteringPort } = await import('../lib/billing-ports')
    const metering = await loadMeteringPort()
    await metering.finalizeTask({
      tx,
      taskId: event.taskId,
      outcome: event.status,
      upstreamInvocationCount: event.upstreamInvocationCount,
      errorType: event.errorType,
      upstreamStatus: event.upstreamStatus ?? null,
      actualUsage: event.actualUsage,
    })
  },
  async onTasksCancelled(tx, event) {
    const billable = event.tasks.filter((task) => task.meteringMode !== 'none')
    if (billable.length === 0) return
    const { loadMeteringPort } = await import('../lib/billing-ports')
    const metering = await loadMeteringPort()
    for (const task of billable) {
      await metering.finalizeTask({
        tx,
        taskId: task.taskId,
        outcome: 'cancelled',
        upstreamInvocationCount: task.upstreamInvocationCount,
      })
    }
  },
}

const modelAvailabilityListener: TaskLifecycleListener = {
  id: 'model-availability',
  stage: 'after-settlement',
  async onTaskFinished(tx, event) {
    if (event.status !== 'failed' || event.errorType !== 'model_unavailable') return
    const { pauseUnavailableModel } = await import('../lib/model-availability')
    await pauseUnavailableModel(tx, event.model, event.completedAt)
  },
}

const agentWakeListener: TaskLifecycleListener = {
  id: 'agent-wake',
  stage: 'after-settlement',
  async onTaskFinished(tx, event) {
    const { agentJobsEnded } = await import('../modules/agent/inbox/wake')
    await agentJobsEnded(tx, [event.taskId], event.completedAt)
  },
  async onTasksCancelled(tx, event) {
    const { agentJobsEnded } = await import('../modules/agent/inbox/wake')
    await agentJobsEnded(
      tx,
      event.tasks.map((task) => task.taskId),
      event.completedAt,
    )
  },
}

const agentJobSettlementListener: TaskLifecycleListener = {
  id: 'agent-job-settlement',
  stage: 'after-settlement',
  async afterTaskFinished(event) {
    if (event.taskKind !== 'queue' || !event.agentConversationId) return
    try {
      const { settleAgentJobsForTasks } = await import(
        '../modules/agent/conversation/background-jobs'
      )
      await settleAgentJobsForTasks(event.agentConversationId, [
        { taskId: event.taskId, turnId: event.agentTurnId },
      ])
    } catch (err) {
      const { log } = await import('../lib/logger')
      log.warn(
        {
          event: 'agent.job_settlement_post_commit_failed',
          conversationId: event.agentConversationId,
          taskId: event.taskId,
          err,
        },
        'post-commit agent job settlement failed; read projection and pre-purge sweep will recover',
      )
    }
  },
  async afterTasksCancelled(event) {
    const byConversation = new Map<string, Array<{ taskId: string; turnId?: string | null }>>()
    for (const task of event.tasks) {
      if (task.taskKind !== 'queue' || !task.agentConversationId) continue
      const target = { taskId: task.taskId, turnId: task.agentTurnId }
      const list = byConversation.get(task.agentConversationId)
      if (list) list.push(target)
      else byConversation.set(task.agentConversationId, [target])
    }
    if (byConversation.size === 0) return
    const { settleAgentJobsForTasks } = await import(
      '../modules/agent/conversation/background-jobs'
    )
    for (const [conversationId, targets] of byConversation) {
      try {
        await settleAgentJobsForTasks(conversationId, targets)
      } catch (err) {
        const { log } = await import('../lib/logger')
        log.warn(
          {
            event: 'agent.job_settlement_post_commit_failed',
            conversationId,
            taskIds: targets.map((target) => target.taskId),
            err,
          },
          'post-commit agent job settlement failed; read projection and pre-purge sweep will recover',
        )
      }
    }
  },
}

/** 前端收到后立刻查状态，不必等满轮询退避；通知丢了也有轮询兜底。 */
const taskSettledEventListener: TaskLifecycleListener = {
  id: 'task-settled-event',
  stage: 'after-settlement',
  async afterTaskFinished(event) {
    if (event.taskKind !== 'queue' || !event.userId) return
    await notifyTaskSettled([{ userId: event.userId, taskId: event.taskId }])
  },
  async afterTasksCancelled(event) {
    await notifyTaskSettled(
      event.tasks.flatMap(({ taskKind, userId, taskId }) =>
        taskKind === 'queue' && userId ? [{ userId, taskId }] : [],
      ),
    )
  },
}

async function notifyTaskSettled(targets: Array<{ userId: string; taskId: string }>) {
  if (targets.length === 0) return
  const [{ db }, { notifyUserEvent }] = await Promise.all([
    import('../db/client'),
    import('../lib/user-events'),
  ])
  for (const { userId, taskId } of targets)
    await notifyUserEvent(db, userId, { type: 'task_settled', taskId })
}

const productAnalyticsListener: TaskLifecycleListener = {
  id: 'product-analytics',
  stage: 'after-settlement',
  async afterTaskFinished(event) {
    if (event.taskKind !== 'queue') return
    const { captureProductEvent } = await import('../lib/product-analytics')
    captureProductEvent(event.userId, 'generation_finished', {
      task_id: event.taskId,
      model: event.model,
      status: event.status,
      ...(event.errorType ? { error_type: event.errorType } : {}),
      upstream_calls: event.upstreamInvocationCount,
      ...(event.submittedAt ? { total_ms: event.completedAt - event.submittedAt } : {}),
    })
  },
  async afterTasksCancelled(event) {
    const { captureProductEvent } = await import('../lib/product-analytics')
    for (const task of event.tasks) {
      if (task.taskKind !== 'queue') continue
      captureProductEvent(task.userId, 'generation_finished', {
        task_id: task.taskId,
        model: task.model ?? '',
        status: event.failedAs ? 'failed' : 'cancelled',
        ...(event.failedAs ? { error_type: event.failedAs } : {}),
        upstream_calls: task.upstreamInvocationCount,
        ...(task.submittedAt ? { total_ms: event.completedAt - task.submittedAt } : {}),
      })
    }
  },
}

const DEFAULT_TASK_LIFECYCLE_LISTENERS: readonly TaskLifecycleListener[] = [
  generationMediaListener,
  projectArchiveListener,
  billingSettlementListener,
  modelAvailabilityListener,
  agentWakeListener,
  agentJobSettlementListener,
  taskSettledEventListener,
  productAnalyticsListener,
]

/**
 * 组合根注册内置的任务终态事务内监听器（幂等）：
 * 保持 `modules/execution` 与上层模块（media / projectArchive / billing / model-availability / agent）单向解耦。
 * 监听器内部采用惰性 import，避免在配置未初始化或单测部分 mock 阶段提前求值业务模块。
 */
export function registerDefaultTaskLifecycleListeners(): void {
  for (const listener of DEFAULT_TASK_LIFECYCLE_LISTENERS) {
    registerTaskLifecycleListener(listener)
  }
}

registerDefaultTaskLifecycleListeners()

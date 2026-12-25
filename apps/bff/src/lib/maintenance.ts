import { resolvedTaskArchivePayload, taskRequestPayloadSubquerySql } from '@image-playground/db'
import { QUEUE_TIMEOUTS } from '@image-playground/shared'
import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { config } from '../config'
import { db, schema } from '../db/client'
import { settleAgentConversationJobs, withAgentLifecycle } from '../modules/agent'
import { runningTurn } from '../modules/agent/contracts'
import {
  detachConversationBatches,
  discardConversationBatchDrafts,
  snapshotAgentBatchesBeforePurge,
} from '../modules/agent/orchestration'
import {
  finishTask,
  reconcileTasks,
  requeueTask,
  requeueTaskArchive,
  requeueTasksForPolling,
} from '../modules/execution'
import { durableMediaStore } from './durableMediaStore'
import { PENDING_INPUTS_ROOT } from './imageArchive'
import { log } from './logger'
import { objectStore } from './objectStore'
import { planNextAttempt, type RetryPlan } from './retry'
import { ASSET_OBJECT_ROOT, assetOwnerPrefix } from './sync-assets'

export interface RecoveredTasks {
  requeued: number
  failed: number
  /** 有上游异步 task id、回队接着轮询的行；这些既没重提交也没进重试预算。 */
  resumedPolling: number
}

/**
 * 停机 abort 之后点名回收：这些 task 的 fetch 已经断了，但没人写终态。
 * id 必须在 abort **之前**取，settle 期间自己跑完的行由 status 守卫挡住。
 */
export function recoverTasksByIds(
  ids: readonly string[],
  now = Date.now(),
): Promise<RecoveredTasks> {
  if (ids.length === 0) return Promise.resolve({ requeued: 0, failed: 0, resumedPolling: 0 })
  return recoverTasks(inArray(schema.tasks.id, [...ids]), now)
}

/**
 * 扫描无主 in_progress（SIGKILL 遗留、历史残行）。`ownedIds` 是本进程正在跑的 task，
 * 上传产物可能让活着的行超过年龄阈值，必须排除。
 */
export function recoverAbandonedTasks(
  ownedIds: readonly string[] = [],
  now = Date.now(),
): Promise<RecoveredTasks> {
  const stale = or(
    lt(schema.tasks.lease_expires_at, now),
    and(
      isNull(schema.tasks.execution_token),
      lt(schema.tasks.started_at, now - QUEUE_TIMEOUTS.STALE_IN_PROGRESS_MS),
    ),
  )!
  const scope =
    ownedIds.length === 0 ? stale : and(stale, notInArray(schema.tasks.id, [...ownedIds]))
  return recoverTasks(scope as SQL, now)
}

/**
 * 回收中断的 in_progress。有上游 task id 的回队接着轮（不 attempt+1，轮询阶段自己按
 * 首次提交时刻判超时，不会无限回队）；没有的只能按重试预算重跑，预算用尽才落 failed。
 */
async function recoverTasks(scope: SQL, now: number): Promise<RecoveredTasks> {
  const recoverable = and(
    scope,
    inArray(schema.tasks.kind, ['queue', 'chat']),
    or(
      eq(schema.tasks.kind, 'queue'),
      notExists(
        db
          .select({ id: schema.agent_executions.turn_id })
          .from(schema.agent_executions)
          .where(
            and(
              eq(schema.agent_executions.turn_id, schema.tasks.agent_turn_id),
              eq(schema.agent_executions.conversation_id, schema.tasks.agent_conversation_id),
              eq(schema.agent_executions.state, 'running'),
              gt(schema.agent_executions.heartbeat_at, now - 60_000),
            ),
          ),
      ),
    ),
  )
  const candidates = await db
    .select({
      id: schema.tasks.id,
      kind: schema.tasks.kind,
      reconciliationRequired: schema.tasks.reconciliation_required,
      attemptCount: schema.tasks.attempt_count,
      upstreamTaskIds: schema.tasks.upstream_task_ids,
      archivePayload: resolvedTaskArchivePayload,
      executionToken: schema.tasks.execution_token,
      invocationCount: schema.tasks.upstream_invocation_count,
    })
    .from(schema.tasks)
    .leftJoin(schema.task_payloads, eq(schema.task_payloads.task_id, schema.tasks.id))
    .where(and(eq(schema.tasks.status, 'in_progress'), recoverable))

  let resumedPolling = 0
  let requeued = 0
  let failed = 0
  for (const candidate of candidates) {
    // 回收扫描的归属范围：它接手的就是扫到的那个令牌（或者压根没有令牌的那一行）。
    const guard = and(
      recoverable,
      candidate.executionToken
        ? eq(schema.tasks.execution_token, candidate.executionToken)
        : isNull(schema.tasks.execution_token),
    )!
    if (candidate.archivePayload) {
      if (await requeueTaskArchive(candidate.id, now, candidate.archivePayload, guard)) requeued++
      continue
    }
    if (candidate.reconciliationRequired && candidate.invocationCount > 0) {
      await reconcileTasks(
        and(eq(schema.tasks.id, candidate.id), guard)!,
        '执行连接中断，上游结果待核查',
      )
      continue
    }
    if (candidate.upstreamTaskIds?.length) {
      resumedPolling += await requeueTasksForPolling([candidate.id], guard)
      continue
    }
    const attemptJustFailed = candidate.attemptCount + 1
    // 对话轮不能回队：worker 会把它当生图任务重跑一遍。断了就是断了，退款收场。
    const plan: RetryPlan =
      candidate.kind === 'chat' || candidate.invocationCount > 0
        ? { shouldRetry: false }
        : planNextAttempt(attemptJustFailed, now)
    const written = plan.shouldRetry
      ? await requeueTask(candidate.id, attemptJustFailed, plan.nextRetryAt, guard)
      : await finishTask(
          candidate.id,
          {
            status: 'failed',
            attemptCount: attemptJustFailed,
            errorMessage:
              candidate.invocationCount > 0
                ? '执行连接中断，上游结果尚未确认；未重新提交'
                : '任务执行中断',
            errorType: candidate.invocationCount > 0 ? 'upstream_result_unknown' : 'interrupted',
            completedAt: now,
          },
          guard,
        )
    if (!written) continue
    if (plan.shouldRetry) requeued += 1
    else failed += 1
  }

  if (requeued > 0 || failed > 0 || resumedPolling > 0) {
    log.info(
      { event: 'task.interrupted_recovered', requeued, failed, resumedPolling },
      'recovered interrupted in-progress tasks',
    )
  }
  return { requeued, failed, resumedPolling }
}

/**
 * 用户行删掉后素材台账随外键级联消失，对象存储里那批 key 只有靠这一趟扫描收走。
 * 只有在 users 表明确查不到该 owner 时才删，查询失败一律不动。
 */
export async function purgeOrphanedAssetObjects(): Promise<number> {
  const owners = new Set<string>()
  for (const key of await objectStore().listPrefix(ASSET_OBJECT_ROOT)) {
    const owner = key.slice(ASSET_OBJECT_ROOT.length).split('/')[0]
    if (owner) owners.add(owner)
  }
  if (owners.size === 0) return 0

  const alive = new Set(
    (
      await db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(inArray(schema.users.id, [...owners]))
    ).map((row) => row.id),
  )

  let removed = 0
  for (const owner of owners) {
    if (alive.has(owner)) continue
    try {
      await objectStore().deletePrefix(assetOwnerPrefix(owner))
      removed += 1
    } catch (error) {
      log.warn(
        { event: 'object_store.orphan_cleanup_failed', userId: owner, err: String(error) },
        'orphaned asset objects left for the next sweep',
      )
    }
  }
  return removed
}

/** 远长于一次提交从写图到建任务行的时间，不会碰到进行中的提交。 */
const PENDING_INPUTS_GRACE_MS = 60 * 60 * 1000

/**
 * 收走没有建成任务的长期存储输入。先删图、再删标记：删图失败时标记还在，下一轮重试。
 * 任务行或生成记录还在的只去掉标记，图片跟着它们自己的生命周期走。
 */
export async function purgeAbandonedTaskInputs(
  now = Date.now(),
  signal?: AbortSignal,
): Promise<number> {
  const store = durableMediaStore()
  const settled = (await store.listEntries(PENDING_INPUTS_ROOT)).filter(
    (entry) => entry.lastModified > 0 && entry.lastModified <= now - PENDING_INPUTS_GRACE_MS,
  )
  let removed = 0
  for (let start = 0; start < settled.length; start += 500) {
    const batch = settled.slice(start, start + 500).map((entry) => ({
      marker: entry.key,
      taskId: entry.key.slice(PENDING_INPUTS_ROOT.length),
    }))
    const ids = batch.map((entry) => entry.taskId)
    const [tasks, records] = await Promise.all([
      db.select({ id: schema.tasks.id }).from(schema.tasks).where(inArray(schema.tasks.id, ids)),
      db
        .select({ id: schema.generation_records.id })
        .from(schema.generation_records)
        .where(inArray(schema.generation_records.id, ids)),
    ])
    const owned = new Set([...tasks, ...records].map((row) => row.id))
    for (const { marker, taskId } of batch) {
      if (signal?.aborted) return removed
      if (!taskId) continue
      try {
        if (!owned.has(taskId)) {
          await store.deletePrefix(`${taskId}/in/`)
          removed += 1
        }
        await store.deleteObject(marker)
      } catch (error) {
        log.warn(
          { event: 'object_store.pending_inputs_cleanup_failed', taskId, err: String(error) },
          'abandoned task inputs left for the next sweep',
        )
      }
    }
  }
  return removed
}

/** 返回结算失败的会话：它们的任务行这一轮不能清。 */
async function settleAgentJobsBeforePurge(expired: SQL, signal?: AbortSignal): Promise<string[]> {
  const conversations = await db
    .selectDistinct({ id: schema.tasks.agent_conversation_id })
    .from(schema.tasks)
    .where(
      and(expired, isNotNull(schema.tasks.agent_conversation_id), eq(schema.tasks.kind, 'queue')),
    )
  const failed: string[] = []
  for (const { id } of conversations) {
    if (signal?.aborted) break
    if (!id) continue
    try {
      await settleAgentConversationJobs(id)
    } catch (error) {
      failed.push(id)
      log.warn(
        { event: 'agent.jobs.settle_before_purge_failed', conversationId: id, err: String(error) },
        'agent jobs left unsettled; their task rows are kept for the next purge',
      )
    }
  }
  return failed
}

/**
 * 删除 30 天前完成的任务（成功 / 失败 / 取消）。不删 queued/in_progress，避免
 * 误清正在跑的；worker 的 recoverAbandonedTasks 会收拾无主 in_progress。
 */
export async function purgeOldTasks(
  retentionMs = QUEUE_TIMEOUTS.TASK_RETENTION_MS,
  /** 停机时中止：在会话结算、批次与逐条删对象之间收手，没清完的留给下一次。 */
  signal?: AbortSignal,
): Promise<number> {
  const threshold = Date.now() - retentionMs
  const expired = and(
    inArray(schema.tasks.status, ['completed', 'failed', 'cancelled']),
    isNotNull(schema.tasks.completed_at),
    lt(schema.tasks.completed_at, threshold),
  )!
  // 智能体的后台任务只在有人读会话时结算；没人读过的会话若直接清行，结果就只剩「任务丢失了」。
  // 清之前先把它们所在的会话结算一遍，结算失败的会话这一轮不清，留给下次。
  const unsettled = await settleAgentJobsBeforePurge(expired, signal)
  if (signal?.aborted) return 0
  await snapshotAgentBatchesBeforePurge(expired)
  const purgeable = and(
    expired,
    notExists(
      db
        .select({ id: schema.agent_batch_attempts.task_id })
        .from(schema.agent_batch_attempts)
        .where(
          and(
            eq(schema.agent_batch_attempts.task_id, schema.tasks.id),
            or(
              isNull(schema.agent_batch_attempts.terminal_snapshot),
              sql`${schema.agent_batch_attempts.terminal_snapshot}->>'errorCode' = 'result_unknown'`,
            ),
          ),
        ),
    ),
    unsettled.length === 0
      ? undefined
      : or(
          isNull(schema.tasks.agent_conversation_id),
          notInArray(schema.tasks.agent_conversation_id, unsettled),
        ),
    // Old owned commands must remain replayable until their durable receipt is adopted.
    or(
      isNull(schema.tasks.user_id),
      isNull(schema.tasks.client_request_id),
      exists(
        db
          .select({ id: schema.generation_commands.task_id })
          .from(schema.generation_commands)
          .where(
            and(
              eq(schema.generation_commands.user_id, schema.tasks.user_id),
              eq(schema.generation_commands.command_id, schema.tasks.client_request_id),
              eq(schema.generation_commands.task_id, schema.tasks.id),
            ),
          ),
      ),
    ),
  )
  // Owned cloud-archived tasks, candidate spools, and reconciliation media write under durable/
  // (which has no bucket lifecycle). Keep their task row on cleanup failure or shutdown so the next
  // maintenance pass retries, and lock it against concurrent reconciliation.
  const hasDurableTaskPrefix = or(
    isNotNull(schema.tasks.user_id),
    sql`${taskRequestPayloadSubquerySql}->>'output_retention' = 'candidate'`,
    eq(schema.tasks.reconciliation_required, true),
  )!
  const DURABLE_TASK_PURGE_BATCH = 10
  let candidatesRemoved = 0
  let afterId: string | undefined
  while (true) {
    const batch = await db.transaction(async (tx) => {
      const candidates = await tx
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(
          and(
            purgeable,
            hasDurableTaskPrefix,
            afterId === undefined ? undefined : gt(schema.tasks.id, afterId),
          ),
        )
        .orderBy(asc(schema.tasks.id))
        .limit(DURABLE_TASK_PURGE_BATCH)
        .for('update', { skipLocked: true })
      let count = 0
      let lastId: string | undefined
      for (const task of candidates) {
        if (signal?.aborted) break
        lastId = task.id
        try {
          await objectStore().deletePrefix(`${task.id}/`)
          await durableMediaStore().deletePrefix(`${task.id}/`)
        } catch (error) {
          log.warn(
            {
              event: 'object_store.candidate_cleanup_deferred',
              taskId: task.id,
              err: String(error),
            },
            'candidate cleanup failed; retaining task for retry',
          )
          continue
        }
        await tx.delete(schema.tasks).where(eq(schema.tasks.id, task.id))
        count++
      }
      return { count, scanned: candidates.length, lastId }
    })
    candidatesRemoved += batch.count
    if (signal?.aborted) return candidatesRemoved
    // Move past failures in this pass; retry them next time without starving later tasks.
    afterId = batch.lastId
    if (batch.scanned < DURABLE_TASK_PURGE_BATCH) break
  }
  if (signal?.aborted) return candidatesRemoved
  const deleted = await db
    .delete(schema.tasks)
    .where(
      and(
        purgeable,
        isNull(schema.tasks.user_id),
        sql`${taskRequestPayloadSubquerySql}->>'output_retention' IS DISTINCT FROM 'candidate'`,
        eq(schema.tasks.reconciliation_required, false),
      ),
    )
    .returning({ id: schema.tasks.id })

  for (const [index, task] of deleted.entries()) {
    if (signal?.aborted) {
      // 行已删、对象没删完：和删除失败一样留给桶生命周期收。
      log.warn(
        { event: 'object_store.cleanup_interrupted', remaining: deleted.length - index },
        'task rows deleted; object prefixes left for lifecycle cleanup',
      )
      break
    }
    try {
      await objectStore().deletePrefix(`${task.id}/`)
    } catch (error) {
      log.warn(
        { event: 'object_store.cleanup_failed', taskId: task.id, err: String(error) },
        'task row deleted; object prefix left for lifecycle cleanup',
      )
    }
  }
  return deleted.length + candidatesRemoved
}

/** 宿主机采样只为看近几天的趋势；留久了这张表自己就成了吃磁盘的那个。 */
const HOST_SAMPLE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export async function purgeOldHostSamples(
  now: number = Date.now(),
  database: Pick<typeof db, 'delete'> = db,
): Promise<number> {
  const before = now - HOST_SAMPLE_RETENTION_MS
  // 容器读数与接口统计和宿主机采样同一个保留期：看板上三者画在同一段时间上。
  await database
    .delete(schema.container_samples)
    .where(lt(schema.container_samples.sampled_at, before))
  await database.delete(schema.api_minutes).where(lt(schema.api_minutes.minute, before))
  const deleted = await database
    .delete(schema.host_samples)
    .where(lt(schema.host_samples.sampled_at, before))
    .returning({ sampled_at: schema.host_samples.sampled_at })
  return deleted.length
}

const RECYCLED_PROJECT_PURGE_LIMIT = 20
let recycledPurgeCursor: { restoreUntil: number; id: string } | undefined

export function resetRecycledProjectPurgeCursorForTesting() {
  recycledPurgeCursor = undefined
}

/**
 * 物理清理已过恢复期的回收站项目（`restore_until <= now`），释放其 `media_references`、
 * 级联产出表与已软删的绑定会话（含批次引用与草稿输入），让后续媒体回收能够真正回收对应 R2 对象与用户配额。
 */
export async function purgeExpiredRecycledProjects(
  now = Date.now(),
  signal?: AbortSignal,
  limit = RECYCLED_PROJECT_PURGE_LIMIT,
): Promise<number> {
  if (signal?.aborted) return 0
  const projects = schema.canvas_projects
  const expiredWhere = and(
    isNotNull(projects.deleted_at),
    isNotNull(projects.restore_until),
    lte(projects.restore_until, now),
  )
  const afterCursor = recycledPurgeCursor
    ? or(
        gt(projects.restore_until, recycledPurgeCursor.restoreUntil),
        and(
          eq(projects.restore_until, recycledPurgeCursor.restoreUntil),
          gt(projects.id, recycledPurgeCursor.id),
        ),
      )
    : undefined
  const candidates = await db
    .select({ id: projects.id, userId: projects.user_id, restoreUntil: projects.restore_until })
    .from(projects)
    .where(and(expiredWhere, afterCursor))
    .orderBy(asc(projects.restore_until), asc(projects.id))
    .limit(limit)
  const last = candidates.at(-1)
  recycledPurgeCursor =
    candidates.length === limit && last?.restoreUntil != null
      ? { restoreUntil: last.restoreUntil, id: last.id }
      : undefined

  let removed = 0
  for (const candidate of candidates) {
    if (signal?.aborted) break
    try {
      const cleaned = await withAgentLifecycle({ kind: 'user', userId: candidate.userId }, () =>
        db.transaction(async (tx) => {
          await tx
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(eq(schema.users.id, candidate.userId))
            .for('no key update')
          const [project] = await tx
            .select({
              id: projects.id,
              userId: projects.user_id,
              deletedAt: projects.deleted_at,
              restoreUntil: projects.restore_until,
              conversationId: projects.conversation_id,
            })
            .from(projects)
            .where(and(eq(projects.id, candidate.id), eq(projects.user_id, candidate.userId)))
            .for('update')
          if (
            !project ||
            project.deletedAt === null ||
            project.restoreUntil === null ||
            project.restoreUntil > now
          )
            return { deleted: false as const, conversationId: null, draftIds: [] as string[] }

          if (project.conversationId) {
            if (runningTurn(project.conversationId))
              return { deleted: false as const, conversationId: null, draftIds: [] as string[] }
            const [runningExecution] = await tx
              .select({ turnId: schema.agent_executions.turn_id })
              .from(schema.agent_executions)
              .where(
                and(
                  eq(schema.agent_executions.conversation_id, project.conversationId),
                  eq(schema.agent_executions.state, 'running'),
                ),
              )
              .limit(1)
            if (runningExecution)
              return { deleted: false as const, conversationId: null, draftIds: [] as string[] }
            const [activeTask] = await tx
              .select({ id: schema.tasks.id })
              .from(schema.tasks)
              .where(
                and(
                  eq(schema.tasks.user_id, candidate.userId),
                  eq(schema.tasks.agent_conversation_id, project.conversationId),
                  notInArray(schema.tasks.status, ['completed', 'failed', 'cancelled']),
                ),
              )
              .limit(1)
            if (activeTask)
              return { deleted: false as const, conversationId: null, draftIds: [] as string[] }
          }

          await tx
            .delete(schema.media_references)
            .where(
              and(
                eq(schema.media_references.user_id, candidate.userId),
                eq(schema.media_references.owner_kind, 'project'),
                eq(schema.media_references.owner_id, project.id),
              ),
            )
          await tx
            .delete(projects)
            .where(and(eq(projects.id, project.id), eq(projects.user_id, candidate.userId)))

          let deletedConversationId: string | null = null
          let draftIds: string[] = []
          if (project.conversationId) {
            const [deletedConvTarget] = await tx
              .select({ id: schema.agent_conversations.id })
              .from(schema.agent_conversations)
              .where(
                and(
                  eq(schema.agent_conversations.id, project.conversationId),
                  eq(schema.agent_conversations.user_id, candidate.userId),
                  isNotNull(schema.agent_conversations.deleted_at),
                ),
              )
              .for('update')
            if (deletedConvTarget) {
              draftIds = (
                await tx
                  .select({ id: schema.agent_generation_drafts.id })
                  .from(schema.agent_generation_drafts)
                  .where(eq(schema.agent_generation_drafts.conversation_id, project.conversationId))
              ).map((row) => row.id)
              await discardConversationBatchDrafts(project.conversationId, tx)
              await detachConversationBatches(project.conversationId, tx)
              await tx
                .delete(schema.agent_conversations)
                .where(eq(schema.agent_conversations.id, project.conversationId))
              await tx
                .delete(schema.media_references)
                .where(
                  and(
                    eq(schema.media_references.user_id, candidate.userId),
                    eq(schema.media_references.owner_kind, 'conversation'),
                    eq(schema.media_references.owner_id, project.conversationId),
                  ),
                )
              deletedConversationId = project.conversationId
            }
          }

          return { deleted: true as const, conversationId: deletedConversationId, draftIds }
        }),
      )
      if (!cleaned.deleted) continue
      removed += 1
      if (cleaned.conversationId) {
        await objectStore()
          .deletePrefix(`agent/${cleaned.conversationId}/`)
          .catch((error) => {
            log.warn(
              {
                event: 'projects.recycled_conversation_storage_cleanup_failed',
                projectId: candidate.id,
                conversationId: cleaned.conversationId,
                err: String(error),
              },
              'recycled conversation prefix left for lifecycle cleanup',
            )
          })
      }
      for (const draftId of cleaned.draftIds) {
        await objectStore()
          .deletePrefix(`${draftId}/in/`)
          .catch((error) => {
            log.warn(
              {
                event: 'projects.recycled_draft_storage_cleanup_failed',
                projectId: candidate.id,
                draftId,
                err: String(error),
              },
              'recycled draft inputs left for lifecycle cleanup',
            )
          })
      }
    } catch (error) {
      log.warn(
        {
          event: 'projects.recycled_purge_failed',
          projectId: candidate.id,
          err: String(error),
        },
        'expired recycled project left for the next sweep',
      )
    }
  }
  return removed
}

import {
  resolvedTaskArchivePayload,
  resolvedTaskResultPayload,
  taskHasArchivePayloadSql,
} from '@image-playground/db'
import {
  type CliJobStatus,
  projectCliJobStatus,
  type TaskStatus,
  VIDEO_MODEL_SUPPORT,
} from '@image-playground/shared'
import { and, desc, eq, inArray, isNotNull, isNull, lt, not, or, type SQL } from 'drizzle-orm'
import { db, schema } from '../../db/client'
import { cancelTasks, readTaskPayloads } from '../../modules/execution'
import { loadMeteringPort } from '../billing-ports'
import { extractMeta, resolveImageBytesRef } from '../extractImages'
import { asQueueProvider } from '../queueProvider'
import { taskProgressPhase } from '../task-progress'
import { cancelUpstreamOfCancelledTasks } from '../upstream-cancel'
import { CliRequestError } from './envelope'

const POLL_AFTER_SECONDS = 2

/**
 * 失败原因只按分类给固定文案：`error_message` 里是上游与内部的原始报错，留在服务端排查，
 * 不进对外接口和 Agent 的上下文。
 */
const FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  upstream_timeout: 'The model did not respond in time; credits were refunded',
  upstream_result_unknown: 'The result could not be confirmed; credits were refunded',
  upstream_error: 'The model failed to generate this image; credits were refunded',
  content_policy: 'The request was blocked by the content policy',
  plan_required: 'The requested image tier is unavailable; credits were refunded',
  model_unavailable: 'The model is not available right now; try another model',
  rate_limited: 'The model is busy; try again later',
  upstream_no_image: 'The model returned no image; credits were refunded',
  interrupted: 'The job was interrupted; credits were refunded',
  object_storage_error: 'The result could not be saved; credits were refunded',
  storage_quota_exceeded:
    'Your cloud storage is full, so the result could not be saved; free up space and retry. Credits were refunded',
  unknown: 'The job failed; credits were refunded',
}
const VIDEO_FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  upstream_error: 'The model failed to generate this video; credits were refunded',
  upstream_no_image: 'The model returned no video; credits were refunded',
}
export const JOB_LIST_MAX = 50

export type { CliJobStatus }

export interface CliArtifactRef {
  readonly artifact_id: string
  readonly media_id?: string
  readonly content_type: string
  readonly duration_seconds?: number
}

export interface CliJob {
  readonly job_id: string
  readonly status: CliJobStatus
  readonly terminal: boolean
  readonly model: string
  readonly idempotency_key: string | null
  readonly submitted_at: number
  readonly started_at: number | null
  readonly completed_at: number | null
  readonly next_poll_after_seconds?: number
  readonly actual_credits?: number | null
  readonly artifacts?: readonly CliArtifactRef[]
  readonly error?: { readonly code: string; readonly message: string }
}

const jobBaseColumns = {
  id: schema.tasks.id,
  status: schema.tasks.status,
  provider: schema.tasks.provider,
  model: schema.tasks.model,
  client_request_id: schema.tasks.client_request_id,
  upstream_task_ids: schema.tasks.upstream_task_ids,
  lease_expires_at: schema.tasks.lease_expires_at,
  submitted_at: schema.tasks.submitted_at,
  started_at: schema.tasks.started_at,
  completed_at: schema.tasks.completed_at,
  error_message: schema.tasks.error_message,
  error_type: schema.tasks.error_type,
} as const

const jobColumns = {
  ...jobBaseColumns,
  archive_payload: resolvedTaskArchivePayload,
  result_payload: resolvedTaskResultPayload,
} as const

type JobRow = {
  id: string
  status: TaskStatus
  provider: string
  model: string
  client_request_id: string | null
  archive_payload: unknown
  result_payload: unknown
  upstream_task_ids: string[] | null
  lease_expires_at: number | null
  submitted_at: number
  started_at: number | null
  completed_at: number | null
  error_message: string | null
  error_type: string | null
}

/** 产物 id：任务 id 加输出序号。对外只认这个，不暴露内部的画布元素 id。 */
export function artifactId(taskId: string, position: number): string {
  return `art_${taskId}_${position}`
}

export function parseArtifactId(value: string): { taskId: string; position: number } | null {
  const match = /^art_([0-9A-Za-z-]{1,64})_(\d{1,3})$/.exec(value)
  return match ? { taskId: match[1]!, position: Number(match[2]) } : null
}

/**
 * 内部状态 → 对外六态。`succeeded` 只在产物已落库后出现（ADR 0009：归档确认前任务仍是进行中，
 * 这段对外叫 persisting）；结果待核查（reconciling）仍算 running。
 */
function statusOf(row: JobRow): CliJobStatus {
  return projectCliJobStatus(row.status, taskProgressPhase(row))
}

/** 一批任务的对外形状：积分与产物各查一次，不按任务逐条查。 */
async function toJobs(rows: readonly JobRow[], userId: string): Promise<CliJob[]> {
  const succeeded = rows.filter((row) => row.status === 'completed').map((row) => row.id)
  const terminal = rows
    .filter((row) => ['completed', 'failed', 'cancelled'].includes(row.status))
    .map((row) => row.id)
  const [artifacts, credits] = await Promise.all([
    succeeded.length
      ? db
          .select({
            taskId: schema.generation_images.generation_id,
            position: schema.generation_images.position,
            mediaId: schema.media_objects.id,
            contentType: schema.media_objects.content_type,
          })
          .from(schema.generation_images)
          .innerJoin(
            schema.generation_records,
            eq(schema.generation_records.id, schema.generation_images.generation_id),
          )
          .innerJoin(
            schema.media_objects,
            eq(schema.media_objects.id, schema.generation_images.media_id),
          )
          .where(
            and(
              inArray(schema.generation_images.generation_id, succeeded),
              eq(schema.generation_images.role, 'output'),
              // 网站上删掉的生成：产物不再列出，与 artifacts 接口的 404 保持一致。
              isNull(schema.generation_records.deleted_at),
              eq(schema.media_objects.user_id, userId),
            ),
          )
          .orderBy(schema.generation_images.position)
      : [],
    terminal.length
      ? loadMeteringPort()
          .then((metering) => metering.taskCredits({ taskIds: terminal }))
          .catch(() => null)
      : null,
  ])
  const artifactsByTask = new Map<string, CliArtifactRef[]>()
  for (const row of artifacts) {
    const list = artifactsByTask.get(row.taskId) ?? []
    list.push({
      artifact_id: artifactId(row.taskId, row.position),
      media_id: row.mediaId,
      content_type: row.contentType,
    })
    artifactsByTask.set(row.taskId, list)
  }
  // 视频任务不进 generation_images，成片留在队列对象存储；补齐 result_payload 里的 video/* 产物。
  const unarchivedSucceeded = rows.filter(
    (row) => row.status === 'completed' && !artifactsByTask.has(row.id) && row.result_payload,
  )
  if (unarchivedSucceeded.length) {
    const deletedRows = await db
      .select({ id: schema.generation_records.id })
      .from(schema.generation_records)
      .where(
        and(
          inArray(
            schema.generation_records.id,
            unarchivedSucceeded.map((row) => row.id),
          ),
          eq(schema.generation_records.user_id, userId),
          isNotNull(schema.generation_records.deleted_at),
        ),
      )
    const deletedIds = new Set(deletedRows.map((row) => row.id))
    for (const row of unarchivedSucceeded) {
      if (deletedIds.has(row.id)) continue
      const provider = asQueueProvider(row.provider)
      if (!provider) continue
      const extracted = extractMeta(provider, row.result_payload).images
      const videoArtifacts: CliArtifactRef[] = []
      for (const image of extracted) {
        const ref = resolveImageBytesRef(provider, row.result_payload, image.index)
        if (!ref || ref.kind !== 'object' || !ref.mime.startsWith('video/')) continue
        videoArtifacts.push({
          artifact_id: artifactId(row.id, image.index),
          content_type: ref.mime,
          ...(image.duration_seconds === undefined
            ? {}
            : { duration_seconds: image.duration_seconds }),
        })
      }
      if (videoArtifacts.length) artifactsByTask.set(row.id, videoArtifacts)
    }
  }
  return rows.map((row) => {
    const status = statusOf(row)
    const isTerminal = status === 'succeeded' || status === 'failed' || status === 'canceled'
    const isVideo = Object.prototype.hasOwnProperty.call(VIDEO_MODEL_SUPPORT, row.model)
    const errorKey = row.error_type ?? 'unknown'
    return {
      job_id: row.id,
      status,
      terminal: isTerminal,
      model: row.model,
      idempotency_key: row.client_request_id,
      submitted_at: row.submitted_at,
      started_at: row.started_at,
      completed_at: row.completed_at,
      ...(isTerminal
        ? { actual_credits: credits?.[row.id] ?? null }
        : { next_poll_after_seconds: POLL_AFTER_SECONDS }),
      ...(status === 'succeeded'
        ? {
            artifacts: artifactsByTask.get(row.id) ?? [],
          }
        : {}),
      ...(status === 'failed'
        ? {
            error: {
              code:
                row.error_type === 'plan_required'
                  ? 'PLAN_REQUIRED'
                  : (row.error_type ?? 'unknown'),
              message:
                (isVideo ? VIDEO_FAILURE_MESSAGES[errorKey] : undefined) ??
                FAILURE_MESSAGES[errorKey] ??
                FAILURE_MESSAGES.unknown!,
            },
          }
        : {}),
    }
  })
}

function ownedJob(userId: string, jobId: string): SQL {
  return and(
    eq(schema.tasks.id, jobId),
    eq(schema.tasks.user_id, userId),
    eq(schema.tasks.kind, 'queue'),
  )!
}

export async function getJob(userId: string, jobId: string): Promise<CliJob> {
  const [row] = await db
    .select(jobColumns)
    .from(schema.tasks)
    .leftJoin(schema.task_payloads, eq(schema.task_payloads.task_id, schema.tasks.id))
    .where(ownedJob(userId, jobId))
  if (!row) throw new CliRequestError('NOT_FOUND')
  return (await toJobs([row], userId))[0]!
}

/**
 * 最近的任务，新的在前；`cursor` 是上一页最后一条的 job_id。按幂等键过滤时最多一条，
 * 用来找回提交响应丢了的那次任务。列的是账号全部图片任务，网站发起的也在内。
 */
export async function listJobs(
  userId: string,
  options: { limit: number; cursor?: string; idempotencyKey?: string },
): Promise<{ jobs: CliJob[]; next_cursor: string | null }> {
  const conditions: SQL[] = [eq(schema.tasks.user_id, userId), eq(schema.tasks.kind, 'queue')]
  if (options.idempotencyKey)
    conditions.push(eq(schema.tasks.client_request_id, options.idempotencyKey))
  if (options.cursor) {
    const [anchor] = await db
      .select({ submittedAt: schema.tasks.submitted_at, id: schema.tasks.id })
      .from(schema.tasks)
      .where(ownedJob(userId, options.cursor))
    if (!anchor) throw new CliRequestError('INVALID_REQUEST', { message: 'unknown cursor' })
    conditions.push(
      or(
        lt(schema.tasks.submitted_at, anchor.submittedAt),
        and(eq(schema.tasks.submitted_at, anchor.submittedAt), lt(schema.tasks.id, anchor.id)),
      )!,
    )
  }
  const rows = await db
    .select(jobColumns)
    .from(schema.tasks)
    .leftJoin(schema.task_payloads, eq(schema.task_payloads.task_id, schema.tasks.id))
    .where(and(...conditions))
    .orderBy(desc(schema.tasks.submitted_at), desc(schema.tasks.id))
    .limit(options.limit + 1)
  const page = rows.slice(0, options.limit)
  return {
    jobs: await toJobs(page, userId),
    next_cursor: rows.length > options.limit ? page.at(-1)!.id : null,
  }
}

/**
 * 只有排队或生成中、还没拿到结果的任务能取消，退款走既有的取消结算。结果正在落库
 * （persisting）或待核查时拒绝，图继续交付；已取消的再取消一次直接返回原状。
 */
export async function cancelJob(userId: string, jobId: string): Promise<CliJob> {
  const access = ownedJob(userId, jobId)
  const postCommitHooks: Array<() => Promise<void>> = []
  const cancelled = await db.transaction(async (tx) => {
    const [locked] = await tx.select(jobBaseColumns).from(schema.tasks).where(access).for('update')
    if (!locked) throw new CliRequestError('NOT_FOUND')
    const payload = (await readTaskPayloads(tx, [locked.id])).get(locked.id)
    const row = {
      ...locked,
      archive_payload: payload?.archive_payload ?? null,
      result_payload: payload?.result_payload ?? null,
    }
    if (row.status === 'cancelled') return []
    if (!['queued', 'in_progress'].includes(row.status) || row.archive_payload)
      throw new CliRequestError('JOB_NOT_CANCELLABLE', {
        details: { status: statusOf(row) },
      })
    return cancelTasks(and(access, not(taskHasArchivePayloadSql))!, {
      tx,
      onCommit: (hook) => postCommitHooks.push(hook),
    })
  })
  for (const hook of postCommitHooks) await hook()
  if (cancelled.length) void cancelUpstreamOfCancelledTasks(cancelled.map((row) => row.id))
  return getJob(userId, jobId)
}

/** 记下这条任务来自哪个 CLI 连接，供来源统计；失败不影响任务本身。 */
export async function recordCliJob(taskId: string, userId: string, connectionId: string) {
  await db
    .insert(schema.cli_jobs)
    .values({
      task_id: taskId,
      user_id: userId,
      connection_id: connectionId,
      created_at: Date.now(),
    })
    .onConflictDoNothing()
}

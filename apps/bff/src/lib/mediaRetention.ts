import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm'
import { config } from '../config'
import { db, schema } from '../db/client'
import { durableMediaStore } from './durableMediaStore'
import { log } from './logger'
import { generationRetention } from './operator-config'
import type { BffTransaction } from './private-overlay'
import { finishDeletingMedia, lockMediaOwner } from './projectMedia'

/**
 * 媒体回收（#440）：生成记录（「资产 → 作品」）只保留 N 天，用户素材永不过期。
 *
 * 一张图只要还被生成记录以外的东西用着，就算「素材」，永久保留：素材库 / 模板、画布（项目引用、
 * 封面、文档正文）、对话（引用、制作台、草稿）、批次 / 分析、CLI 参考图、对话附件、用户设置。
 * 生成记录本身在下面任一情况下也整条保留：还有任务行（队列、核查、重新归档都要它）、归档未完成、
 * 画布产出表指着它、来源对话或来源项目还在、任何一张产出被上面这些东西用着；这位用户有进行中的
 * 任务或运行中的智能体执行时，这一轮整个跳过。视频（任何非 image/* 媒体）不在这次的回收范围内。
 *
 * 回收四类东西，都走 `finishDeletingMedia` 删对象（原图与预览同一个前缀）并删账本行，配额随之释放：
 * 1. 用户删除超过一天的生成记录：删记录（级联删图片关联），再删已无人引用的图。
 * 2. 用户没删也没收藏、但超过保留期的生成记录，同样处理。
 * 3. 作品里单独删掉的一张产出（软删超过一天）。
 * 4. 孤儿：无任何引用、闲置超过一天的就绪媒体；以及存活用户前缀下账本里没有的对象（一天一扫）。
 *
 * 两个开关：`sync:media-cleanup` 管 1、3、4（用户自己删掉的和没人用的），`sync:media-retention` 管 2，
 * 且要求前者也开着、并到了 `sync:generation-retention-start` 那一天、该账号的旧收藏已补传满一个保留期。关着的那部分只统计、写日志（dry-run），不动任何数据。
 * 每轮有数量上限，按游标轮转扫描，被保护的记录不会把后面的挤住；每条删除都记审计日志。
 */

const DAY_MS = 24 * 60 * 60 * 1000
/** 用户删除、孤儿判定的宽限期：刚上传还没挂上引用、刚删又想撤回的，都不在这一轮动。 */
export const MEDIA_RETENTION_GRACE_MS = DAY_MS
export const MEDIA_RETENTION_LIMITS = {
  generations: 300,
  deletedOutputs: 200,
  orphanMedia: 200,
  storageDeletes: 500,
} as const
const STORAGE_SCAN_INTERVAL_MS = DAY_MS

export interface MediaRetentionSettings {
  /** 真正删除用户已删的作品与孤儿媒体；false = 只统计。 */
  readonly cleanup: boolean
  /** 真正删除超过保留期的作品；false = 只统计。 */
  readonly expire: boolean
  /** 0 = 没有保留期，到期这一轮连统计也不跑。 */
  readonly retentionDays: number
}

export function mediaRetentionSettings(
  operator = config.operator,
  now = Date.now(),
): MediaRetentionSettings {
  const cleanup =
    operator.capabilities['accounts:sync'] === true &&
    operator.capabilities['sync:media-cleanup'] === true
  const retention = generationRetention(operator)
  return {
    cleanup,
    expire: retention !== undefined && now >= retention.startsAt,
    retentionDays: operator.quotas['sync:generation-retention-days'],
  }
}

interface GenerationSweepCounts {
  scanned: number
  eligible: number
  protected: number
  removed: number
}

export interface MediaRetentionReport {
  cleanup: 'dry-run' | 'enforce'
  expiry: 'dry-run' | 'enforce' | 'off'
  deletedGenerations: GenerationSweepCounts
  expiredGenerations: GenerationSweepCounts
  deletedOutputs: { scanned: number; eligible: number; removed: number }
  /** `bytes` 是真正释放的，`eligibleBytes` 是只统计不删的那部分预计能释放的。 */
  media: { eligible: number; removed: number; bytes: number; eligibleBytes: number }
  storage: { scanned: boolean; objects: number; bytes: number; removed: number }
}

interface Cursor {
  at: number
  id: string
}
/** 每个进程各自轮转；多实例最坏是重复检查同一批，删除本身在锁内复核，幂等。 */
const cursors: {
  deletedGenerations?: Cursor
  expiredGenerations?: Cursor
  deletedOutputs?: { generationId: string; position: number }
  orphans?: Cursor
} = {}
let lastStorageScanAt = 0

export function resetMediaRetentionStateForTesting() {
  cursors.deletedGenerations = undefined
  cursors.expiredGenerations = undefined
  cursors.deletedOutputs = undefined
  cursors.orphans = undefined
  lastStorageScanAt = 0
}

const g = schema.generation_records
const gi = schema.generation_images
const media = schema.media_objects

/** 这位用户有在途任务或运行中的智能体执行：请求里可能正拿着旧图当参考，这一轮不碰他。 */
function userBusy(userId: SQLWrapper): SQL {
  return sql`(
    EXISTS (
      SELECT 1 FROM ${schema.tasks} busy
      WHERE busy.user_id = ${userId}
        AND busy.status NOT IN ('completed', 'failed', 'cancelled')
    )
    OR EXISTS (
      SELECT 1 FROM ${schema.agent_executions} running
      INNER JOIN ${schema.agent_conversations} owner ON owner.id = running.conversation_id
      WHERE owner.user_id = ${userId} AND running.state = 'running'
    )
  )`
}

/** 生成记录整条保留的条件（不含「产出被别处用着」，那一条逐张在锁内查）。 */
function generationProtected(): SQL {
  return sql`(
    ${g.status} NOT IN ('completed', 'failed', 'cancelled')
    OR ${g.archive_status} = 'pending'
    OR EXISTS (SELECT 1 FROM ${schema.tasks} task WHERE task.id = ${g.id})
    OR EXISTS (
      SELECT 1 FROM ${schema.project_generation_outputs} placed WHERE placed.generation_id = ${g.id}
    )
    OR (
      ${g.source} ->> 'conversationId' IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ${schema.agent_conversations} conversation
        WHERE conversation.id = ${g.source} ->> 'conversationId'
          AND (
            conversation.deleted_at IS NULL
            OR EXISTS (
              SELECT 1 FROM ${schema.canvas_projects} bound_project
              WHERE bound_project.conversation_id = conversation.id
            )
          )
      )
    )
    OR (
      ${g.source} ->> 'projectId' IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ${schema.canvas_projects} project
        WHERE project.id = ${g.source} ->> 'projectId'
      )
    )
    OR EXISTS (
      SELECT 1 FROM ${schema.generation_images} linked
      INNER JOIN ${schema.media_objects} linked_media ON linked_media.id = linked.media_id
      WHERE linked.generation_id = ${g.id} AND linked_media.content_type NOT LIKE 'image/%'
    )
    OR ${userBusy(g.user_id)}
  )`
}

/**
 * 一张图是否被生成记录以外的东西用着（= 素材，永久保留）。账本状态不是普通就绪、属于旧素材对象
 * 或对话附件的也算：那几类各有自己的生命周期，这里不碰。
 */
export async function mediaHeldOutsideGenerations(
  tx: BffTransaction | typeof db,
  userId: string,
  mediaId: string,
): Promise<boolean> {
  const rows = (await tx.execute(sql`
    SELECT (
      NOT EXISTS (
        SELECT 1 FROM media_objects m
        WHERE m.id = ${mediaId} AND m.user_id = ${userId}
          AND m.status = 'ready' AND m.asset_image_id IS NULL AND m.attachment_managed = false
      )
      OR EXISTS (
        SELECT 1 FROM media_references r WHERE r.media_id = ${mediaId} AND r.owner_kind <> 'generation'
      )
      OR EXISTS (SELECT 1 FROM cli_reference_media c WHERE c.media_id = ${mediaId})
      OR EXISTS (
        SELECT 1 FROM canvas_projects p
        WHERE p.user_id = ${userId}
          AND (p.cover_media_id = ${mediaId} OR POSITION(${mediaId} IN p.document::text) > 0)
      )
      OR EXISTS (
        SELECT 1 FROM agent_conversations c
        WHERE c.user_id = ${userId}
          AND (
            c.deleted_at IS NULL
            OR EXISTS (SELECT 1 FROM canvas_projects bp WHERE bp.conversation_id = c.id)
          )
          AND c.production IS NOT NULL
          AND POSITION(${mediaId} IN c.production::text) > 0
      )
      OR EXISTS (
        SELECT 1 FROM agent_generation_drafts d
        INNER JOIN agent_conversations c ON c.id = d.conversation_id
        WHERE c.user_id = ${userId}
          AND (
            c.deleted_at IS NULL
            OR EXISTS (SELECT 1 FROM canvas_projects bp WHERE bp.conversation_id = c.id)
          )
          AND POSITION(${mediaId} IN d.submission::text) > 0
      )
      OR EXISTS (
        SELECT 1 FROM user_preferences up
        WHERE up.user_id = ${userId} AND POSITION(${mediaId} IN up.document::text) > 0
      )
    ) AS held
  `)) as unknown as Array<{ held: boolean }>
  return rows[0]?.held !== false
}

/** 任何引用、任何生成记录图片都没有了：这张图可以删。 */
async function mediaUnreferenced(tx: BffTransaction | typeof db, mediaId: string) {
  const rows = (await tx.execute(sql`
    SELECT NOT EXISTS (SELECT 1 FROM media_references r WHERE r.media_id = ${mediaId})
      AND NOT EXISTS (SELECT 1 FROM generation_images i WHERE i.media_id = ${mediaId}) AS free
  `)) as unknown as Array<{ free: boolean }>
  return rows[0]?.free === true
}

/** 这批生成记录都删掉之后，这张图是否不再被任何引用或生成记录图片用着。 */
async function mediaOnlyHeldBy(
  tx: BffTransaction | typeof db,
  mediaId: string,
  generationIds: readonly string[],
): Promise<boolean> {
  const ids = sql.join(
    generationIds.map((id) => sql`${id}`),
    sql`, `,
  )
  const rows = (await tx.execute(sql`
    SELECT NOT EXISTS (
        SELECT 1 FROM media_references r
        WHERE r.media_id = ${mediaId}
          AND NOT (r.owner_kind = 'generation' AND r.owner_id IN (${ids}))
      )
      AND NOT EXISTS (
        SELECT 1 FROM generation_images i
        WHERE i.media_id = ${mediaId} AND i.generation_id NOT IN (${ids})
      ) AS only
  `)) as unknown as Array<{ only: boolean }>
  return rows[0]?.only === true
}

async function reservedBytes(ids: readonly string[]): Promise<number> {
  if (!ids.length) return 0
  const [row] = await db
    .select({ total: sql<string>`COALESCE(SUM(${media.reserved_bytes}), 0)::text` })
    .from(media)
    .where(inArray(media.id, [...ids]))
  return Number(row?.total ?? 0)
}

/**
 * 锁内复核后删一张图：就绪、无任何引用、不被别处用着才标 deleting，再交给 `finishDeletingMedia`。
 * 返回释放的字节数；没删返回 null。
 */
export async function reclaimRetainedMedia(
  userId: string,
  mediaId: string,
): Promise<number | null> {
  const claimed = await db.transaction(async (tx) => {
    await lockMediaOwner(tx, userId)
    const [row] = await tx
      .select({ id: media.id, reserved: media.reserved_bytes })
      .from(media)
      .where(
        and(
          eq(media.id, mediaId),
          eq(media.user_id, userId),
          eq(media.status, 'ready'),
          eq(media.attachment_managed, false),
          isNull(media.asset_image_id),
          like(media.content_type, 'image/%'),
        ),
      )
      .for('update')
    if (!row) return null
    const [busy] = (await tx.execute(
      sql`SELECT ${userBusy(sql`${userId}`)} AS busy`,
    )) as unknown as Array<{ busy: boolean }>
    if (busy?.busy !== false) return null
    if (!(await mediaUnreferenced(tx, mediaId))) return null
    if (await mediaHeldOutsideGenerations(tx, userId, mediaId)) return null
    const [marked] = await tx
      .update(media)
      .set({ status: 'deleting', updated_at: Date.now() })
      .where(and(eq(media.id, mediaId), eq(media.status, 'ready')))
      .returning({ id: media.id })
    return marked ? row.reserved : null
  })
  if (claimed === null) return null
  // 对象删失败时行停在 deleting，由 purgeDeletingUnreferencedMedia 下一轮收尾，不回滚成丢了字节的 ready。
  return (await finishDeletingMedia(userId, mediaId, { requireDeleting: true })) ? claimed : null
}

async function reclaimMediaList(
  userId: string,
  ids: readonly string[],
  report: MediaRetentionReport,
  audit: Record<string, unknown>,
) {
  for (const id of new Set(ids)) {
    try {
      const freed = await reclaimRetainedMedia(userId, id)
      if (freed === null) continue
      report.media.removed += 1
      report.media.bytes += freed
      log.info(
        { event: 'media_retention.media_deleted', userId, mediaId: id, bytes: freed, ...audit },
        'retention deleted media',
      )
    } catch (error) {
      log.warn(
        { event: 'media_retention.media_delete_failed', userId, mediaId: id, err: String(error) },
        'retention media deletion left for the next sweep',
      )
    }
  }
}

type RetireReason = 'deleted' | 'expired'

/** 两个原因互不重叠：用户删掉的只按删除时间算，还在列表里、也没收藏的才按保留期算。 */
function retirable(reason: RetireReason, now: number, settings: MediaRetentionSettings): SQL {
  return reason === 'deleted'
    ? and(isNotNull(g.deleted_at), lte(g.deleted_at, now - MEDIA_RETENTION_GRACE_MS))!
    : and(
        isNull(g.deleted_at),
        isNull(g.favorited_at),
        lte(g.created_at, now - settings.retentionDays * DAY_MS),
        // 旧收藏只在浏览器里：补传完再等一个保留期，别的设备也来得及补，久未登录的人回来也有时间处理。
        sql`EXISTS (
          SELECT 1 FROM ${schema.users} owner
          WHERE owner.id = ${g.user_id}
            AND owner.favorites_synced_at <= ${new Date(now - settings.retentionDays * DAY_MS).toISOString()}::timestamptz
        )`,
      )!
}

/** 阶段 1、2：用户已删 / 超过保留期的整条生成记录。 */
async function sweepGenerations(
  reason: RetireReason,
  now: number,
  settings: MediaRetentionSettings,
  report: MediaRetentionReport,
  limit: number,
  signal?: AbortSignal,
) {
  const key = reason === 'deleted' ? 'deletedGenerations' : 'expiredGenerations'
  const enforce = reason === 'deleted' ? settings.cleanup : settings.expire
  const counts = report[key]
  const cursor = cursors[key]
  const candidates = await db
    .select({ id: g.id, userId: g.user_id, createdAt: g.created_at })
    .from(g)
    .where(
      and(
        retirable(reason, now, settings),
        sql`NOT ${generationProtected()}`,
        cursor
          ? or(gt(g.created_at, cursor.at), and(eq(g.created_at, cursor.at), gt(g.id, cursor.id)))
          : undefined,
      ),
    )
    .orderBy(asc(g.created_at), asc(g.id))
    .limit(limit)
  const last = candidates.at(-1)
  cursors[key] =
    candidates.length < limit || !last ? undefined : { at: last.createdAt, id: last.id }
  // dry-run：同一张图可能被这一批里好几条记录共用，等整批都「删掉」后再算哪些图会变成无主。
  const planned: Array<{ id: string; userId: string; mediaIds: string[] }> = []
  for (const candidate of candidates) {
    if (signal?.aborted) return
    counts.scanned += 1
    try {
      const outcome = await retireGeneration(
        candidate.id,
        candidate.userId,
        retirable(reason, now, settings),
        enforce,
      )
      if (outcome.kind === 'protected') {
        counts.protected += 1
        continue
      }
      if (outcome.kind === 'gone') continue
      counts.eligible += 1
      if (outcome.kind === 'planned') {
        planned.push({ id: candidate.id, userId: candidate.userId, mediaIds: outcome.mediaIds })
        continue
      }
      counts.removed += 1
      log.info(
        {
          event: 'media_retention.generation_deleted',
          reason,
          userId: candidate.userId,
          generationId: candidate.id,
          createdAt: candidate.createdAt,
          mediaIds: outcome.mediaIds,
        },
        'retention deleted generation record',
      )
      await reclaimMediaList(candidate.userId, outcome.mediaIds, report, {
        generationId: candidate.id,
      })
    } catch (error) {
      log.warn(
        {
          event: 'media_retention.generation_delete_failed',
          generationId: candidate.id,
          err: String(error),
        },
        'retention generation deletion left for the next sweep',
      )
    }
  }
  if (!planned.length) return
  const plannedIds = planned.map((one) => one.id)
  const owners = new Map<string, string>()
  for (const one of planned) for (const mediaId of one.mediaIds) owners.set(mediaId, one.userId)
  const freeable: string[] = []
  for (const [mediaId, userId] of owners) {
    if (signal?.aborted) return
    if (
      (await mediaOnlyHeldBy(db, mediaId, plannedIds)) &&
      !(await mediaHeldOutsideGenerations(db, userId, mediaId))
    )
      freeable.push(mediaId)
  }
  report.media.eligible += freeable.length
  report.media.eligibleBytes += await reservedBytes(freeable)
}

type RetireOutcome =
  | { kind: 'gone' }
  | { kind: 'protected' }
  | { kind: 'planned'; mediaIds: string[] }
  | { kind: 'deleted'; mediaIds: string[] }

async function retireGeneration(
  id: string,
  userId: string,
  due: SQL,
  enforce: boolean,
): Promise<RetireOutcome> {
  const plan = async (tx: BffTransaction | typeof db): Promise<RetireOutcome> => {
    const [row] = await tx
      .select({ id: g.id })
      .from(g)
      .where(and(eq(g.id, id), eq(g.user_id, userId), due, sql`NOT ${generationProtected()}`))
    if (!row) return { kind: 'gone' }
    const images = await tx
      .select({ mediaId: gi.media_id, role: gi.role })
      .from(gi)
      .where(eq(gi.generation_id, id))
    for (const image of images) {
      if (image.role !== 'output') continue
      if (await mediaHeldOutsideGenerations(tx, userId, image.mediaId)) return { kind: 'protected' }
    }
    return { kind: 'planned', mediaIds: [...new Set(images.map((image) => image.mediaId))] }
  }
  if (!enforce) return plan(db)
  return db.transaction(async (tx) => {
    await lockMediaOwner(tx, userId)
    await tx.select({ id: g.id }).from(g).where(eq(g.id, id)).for('update')
    const planned = await plan(tx)
    if (planned.kind !== 'planned') return planned
    const images = await tx
      .select({ mediaId: gi.media_id })
      .from(gi)
      .where(eq(gi.generation_id, id))
    await tx
      .delete(schema.media_references)
      .where(
        and(
          eq(schema.media_references.user_id, userId),
          eq(schema.media_references.owner_kind, 'generation'),
          eq(schema.media_references.owner_id, id),
        ),
      )
    // generation_images 随记录级联删除；媒体行在提交后逐张复核再删。
    await tx.delete(g).where(and(eq(g.id, id), eq(g.user_id, userId)))
    return { kind: 'deleted', mediaIds: [...new Set(images.map((image) => image.mediaId))] }
  })
}

/** 阶段 3：仍在的作品里单独删掉的那一张产出。 */
async function sweepDeletedOutputs(
  now: number,
  settings: MediaRetentionSettings,
  report: MediaRetentionReport,
  limit: number,
  signal?: AbortSignal,
) {
  const cursor = cursors.deletedOutputs
  const candidates = await db
    .select({
      generationId: gi.generation_id,
      position: gi.position,
      mediaId: gi.media_id,
      userId: g.user_id,
    })
    .from(gi)
    .innerJoin(g, eq(g.id, gi.generation_id))
    .where(
      and(
        eq(gi.role, 'output'),
        isNotNull(gi.deleted_at),
        lte(gi.deleted_at, now - MEDIA_RETENTION_GRACE_MS),
        isNull(g.deleted_at),
        sql`NOT ${generationProtected()}`,
        cursor
          ? or(
              gt(gi.generation_id, cursor.generationId),
              and(eq(gi.generation_id, cursor.generationId), gt(gi.position, cursor.position)),
            )
          : undefined,
      ),
    )
    .orderBy(asc(gi.generation_id), asc(gi.position))
    .limit(limit)
  const last = candidates.at(-1)
  cursors.deletedOutputs =
    candidates.length < limit || !last
      ? undefined
      : { generationId: last.generationId, position: last.position }
  for (const candidate of candidates) {
    if (signal?.aborted) return
    report.deletedOutputs.scanned += 1
    try {
      if (!settings.cleanup) {
        if (await mediaHeldOutsideGenerations(db, candidate.userId, candidate.mediaId)) continue
        report.deletedOutputs.eligible += 1
        if (await mediaOnlyHeldBy(db, candidate.mediaId, [candidate.generationId])) {
          const [{ count } = { count: 0 }] = await db
            .select({ count: sql<number>`count(*)::int` })
            .from(gi)
            .where(
              and(eq(gi.generation_id, candidate.generationId), eq(gi.media_id, candidate.mediaId)),
            )
          if (count <= 1) {
            report.media.eligible += 1
            report.media.eligibleBytes += await reservedBytes([candidate.mediaId])
          }
        }
        continue
      }
      const unlinked = await db.transaction(async (tx) => {
        await lockMediaOwner(tx, candidate.userId)
        const [locked] = await tx
          .select({ id: g.id })
          .from(g)
          .where(
            and(
              eq(g.id, candidate.generationId),
              isNull(g.deleted_at),
              sql`NOT ${generationProtected()}`,
            ),
          )
          .for('update')
        if (!locked) return false
        if (await mediaHeldOutsideGenerations(tx, candidate.userId, candidate.mediaId)) return false
        const removed = await tx
          .delete(gi)
          .where(
            and(
              eq(gi.generation_id, candidate.generationId),
              eq(gi.role, 'output'),
              eq(gi.position, candidate.position),
              isNotNull(gi.deleted_at),
              lte(gi.deleted_at, now - MEDIA_RETENTION_GRACE_MS),
            ),
          )
          .returning({ mediaId: gi.media_id })
        if (!removed.length) return false
        const [still] = await tx
          .select({ mediaId: gi.media_id })
          .from(gi)
          .where(
            and(eq(gi.generation_id, candidate.generationId), eq(gi.media_id, candidate.mediaId)),
          )
          .limit(1)
        if (!still)
          await tx
            .delete(schema.media_references)
            .where(
              and(
                eq(schema.media_references.user_id, candidate.userId),
                eq(schema.media_references.owner_kind, 'generation'),
                eq(schema.media_references.owner_id, candidate.generationId),
                eq(schema.media_references.media_id, candidate.mediaId),
              ),
            )
        return true
      })
      if (!unlinked) continue
      report.deletedOutputs.eligible += 1
      report.deletedOutputs.removed += 1
      log.info(
        {
          event: 'media_retention.deleted_output_unlinked',
          userId: candidate.userId,
          generationId: candidate.generationId,
          position: candidate.position,
          mediaId: candidate.mediaId,
        },
        'retention unlinked a deleted output',
      )
      await reclaimMediaList(candidate.userId, [candidate.mediaId], report, {
        generationId: candidate.generationId,
      })
    } catch (error) {
      log.warn(
        {
          event: 'media_retention.deleted_output_failed',
          generationId: candidate.generationId,
          position: candidate.position,
          err: String(error),
        },
        'retention deleted-output cleanup left for the next sweep',
      )
    }
  }
}

/** 阶段 4a：账本里无任何引用、闲置超过宽限期的就绪媒体。 */
async function sweepOrphanMedia(
  now: number,
  settings: MediaRetentionSettings,
  report: MediaRetentionReport,
  limit: number,
  signal?: AbortSignal,
) {
  const cursor = cursors.orphans
  const candidates = await db
    .select({ id: media.id, userId: media.user_id, updatedAt: media.updated_at })
    .from(media)
    .where(
      and(
        eq(media.status, 'ready'),
        eq(media.attachment_managed, false),
        isNull(media.asset_image_id),
        like(media.content_type, 'image/%'),
        lte(media.updated_at, now - MEDIA_RETENTION_GRACE_MS),
        sql`NOT EXISTS (SELECT 1 FROM ${schema.media_references} r WHERE r.media_id = ${media.id})`,
        sql`NOT EXISTS (SELECT 1 FROM ${gi} i WHERE i.media_id = ${media.id})`,
        sql`NOT ${userBusy(media.user_id)}`,
        cursor ? gt(media.id, cursor.id) : undefined,
      ),
    )
    .orderBy(asc(media.id))
    .limit(limit)
  const last = candidates.at(-1)
  cursors.orphans = candidates.length < limit || !last ? undefined : { at: 0, id: last.id }
  for (const candidate of candidates) {
    if (signal?.aborted) return
    if (await mediaHeldOutsideGenerations(db, candidate.userId, candidate.id)) continue
    report.media.eligible += 1
    if (!settings.cleanup) {
      report.media.eligibleBytes += await reservedBytes([candidate.id])
      continue
    }
    await reclaimMediaList(candidate.userId, [candidate.id], report, { reason: 'orphan' })
  }
}

interface StorageGroup {
  userId: string
  mediaId: string
  entries: Array<{ key: string; size: number; lastModified: number }>
}

const settled = (entry: { lastModified: number }, cutoff: number) =>
  entry.lastModified > 0 && entry.lastModified <= cutoff

/**
 * 阶段 4b：持久前缀 `objects/<user>/<media>/` 与 `staging/<user>/` 下、账本里没有的对象。
 * 只看用户还在的前缀（已删账号由账号生命周期清）；修改时间不明或在宽限期内的不碰；删前再查一次账本。
 */
async function sweepStorageOrphans(
  now: number,
  settings: MediaRetentionSettings,
  report: MediaRetentionReport,
  limit: number,
  signal?: AbortSignal,
) {
  if (now - lastStorageScanAt < STORAGE_SCAN_INTERVAL_MS) return
  lastStorageScanAt = now
  report.storage.scanned = true
  const cutoff = now - MEDIA_RETENTION_GRACE_MS
  const store = durableMediaStore()
  const groups = new Map<string, StorageGroup>()
  for (const entry of await store.listEntries('objects/')) {
    const [, userId, mediaId] = entry.key.split('/')
    if (!userId || !mediaId) continue
    const id = `${userId}/${mediaId}`
    const group = groups.get(id) ?? { userId, mediaId, entries: [] }
    group.entries.push(entry)
    groups.set(id, group)
  }
  const staging = (await store.listEntries('staging/')).filter((entry) => settled(entry, cutoff))
  const owners = new Set([
    ...[...groups.values()].map((group) => group.userId),
    ...staging.map((entry) => entry.key.split('/')[1] ?? ''),
  ])
  owners.delete('')
  if (!owners.size) return
  const alive = new Set<string>()
  const ownerList = [...owners]
  for (let index = 0; index < ownerList.length; index += 500) {
    for (const row of await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(inArray(schema.users.id, ownerList.slice(index, index + 500))))
      alive.add(row.id)
  }
  const rowsById = new Map<
    string,
    { userId: string; status: string; objectKey: string | null; previewKey: string | null }
  >()
  const mediaIds = [...groups.values()]
    .filter((group) => alive.has(group.userId))
    .map((group) => group.mediaId)
  for (let index = 0; index < mediaIds.length; index += 500) {
    for (const row of await db
      .select({
        id: media.id,
        userId: media.user_id,
        status: media.status,
        objectKey: media.object_key,
        previewKey: media.preview_key,
      })
      .from(media)
      .where(inArray(media.id, mediaIds.slice(index, index + 500))))
      rowsById.set(row.id, row)
  }
  // 保护所有 pending 预留（避免与 reserveMedia 续租复用 staging_key 产生无锁竞态）；
  // 已 ready 或已删除账本行的历史 staging 残留可安全回收。
  const activeStagingKey = eq(media.status, 'pending')
  const stagingKeys = new Set<string>()
  const stagingOwners = [...new Set(staging.map((entry) => entry.key.split('/')[1] ?? ''))].filter(
    (id) => alive.has(id),
  )
  for (let index = 0; index < stagingOwners.length; index += 500) {
    for (const row of await db
      .select({ key: media.staging_key })
      .from(media)
      .where(
        and(inArray(media.user_id, stagingOwners.slice(index, index + 500)), activeStagingKey),
      ))
      stagingKeys.add(row.key)
  }

  type Removal = {
    kind: 'prefix' | 'object'
    key: string
    bytes: number
    userId: string
    mediaId?: string
  }
  const removals: Removal[] = []
  for (const group of groups.values()) {
    if (!alive.has(group.userId)) continue
    const row = rowsById.get(group.mediaId)
    if (!row) {
      if (group.entries.every((entry) => settled(entry, cutoff)))
        removals.push({
          kind: 'prefix',
          key: `objects/${group.userId}/${group.mediaId}/`,
          bytes: group.entries.reduce((sum, entry) => sum + entry.size, 0),
          userId: group.userId,
          mediaId: group.mediaId,
        })
      continue
    }
    // 账本行还在：只清它当前原件 / 预览以外、确认失败留下的旧上传前缀。
    if (row.userId !== group.userId || row.status !== 'ready' || !row.objectKey) continue
    const keep = row.objectKey.slice(0, row.objectKey.lastIndexOf('/') + 1)
    for (const entry of group.entries) {
      if (entry.key.startsWith(keep) || entry.key === row.previewKey || !settled(entry, cutoff))
        continue
      removals.push({
        kind: 'object',
        key: entry.key,
        bytes: entry.size,
        userId: group.userId,
        mediaId: group.mediaId,
      })
    }
  }
  for (const entry of staging) {
    const userId = entry.key.split('/')[1] ?? ''
    if (!alive.has(userId) || stagingKeys.has(entry.key)) continue
    removals.push({ kind: 'object', key: entry.key, bytes: entry.size, userId })
  }
  report.storage.objects = removals.length
  report.storage.bytes = removals.reduce((sum, removal) => sum + removal.bytes, 0)
  if (!settings.cleanup) return
  for (const removal of removals.slice(0, limit)) {
    if (signal?.aborted) return
    try {
      // 删前再查一次账本：扫描与删除之间可能刚有行落库。
      if (removal.mediaId && removal.kind === 'prefix') {
        const [exists] = await db
          .select({ id: media.id })
          .from(media)
          .where(eq(media.id, removal.mediaId))
        if (exists) continue
        await store.deletePrefix(removal.key)
      } else if (removal.mediaId) {
        const [row] = await db
          .select({
            objectKey: media.object_key,
            previewKey: media.preview_key,
            status: media.status,
          })
          .from(media)
          .where(eq(media.id, removal.mediaId))
        const keep = row?.objectKey
          ? row.objectKey.slice(0, row.objectKey.lastIndexOf('/') + 1)
          : null
        if (
          !row ||
          row.status !== 'ready' ||
          !keep ||
          removal.key.startsWith(keep) ||
          removal.key === row.previewKey
        )
          continue
        await store.deleteObject(removal.key)
      } else {
        const [row] = await db
          .select({ id: media.id })
          .from(media)
          .where(and(eq(media.staging_key, removal.key), activeStagingKey))
        if (row) continue
        await store.deleteObject(removal.key)
      }
      report.storage.removed += 1
      log.info(
        {
          event: 'media_retention.storage_orphan_deleted',
          userId: removal.userId,
          key: removal.key,
          kind: removal.kind,
          bytes: removal.bytes,
        },
        'retention deleted orphaned storage object',
      )
    } catch (error) {
      log.warn(
        { event: 'media_retention.storage_orphan_failed', key: removal.key, err: String(error) },
        'retention storage orphan left for the next scan',
      )
    }
  }
}

/** 周期维护入口。设置按每轮现读，运营后台改了开关下一轮就生效。 */
export async function runMediaRetention(
  options: {
    now?: number
    settings?: MediaRetentionSettings
    limits?: Partial<Record<keyof typeof MEDIA_RETENTION_LIMITS, number>>
    signal?: AbortSignal
  } = {},
): Promise<MediaRetentionReport> {
  const now = options.now ?? Date.now()
  const settings = options.settings ?? mediaRetentionSettings(config.operator, now)
  const limits = { ...MEDIA_RETENTION_LIMITS, ...options.limits }
  const report: MediaRetentionReport = {
    cleanup: settings.cleanup ? 'enforce' : 'dry-run',
    expiry: settings.retentionDays > 0 ? (settings.expire ? 'enforce' : 'dry-run') : 'off',
    deletedGenerations: { scanned: 0, eligible: 0, protected: 0, removed: 0 },
    expiredGenerations: { scanned: 0, eligible: 0, protected: 0, removed: 0 },
    deletedOutputs: { scanned: 0, eligible: 0, removed: 0 },
    media: { eligible: 0, removed: 0, bytes: 0, eligibleBytes: 0 },
    storage: { scanned: false, objects: 0, bytes: 0, removed: 0 },
  }
  if (options.signal?.aborted) return report
  await sweepGenerations('deleted', now, settings, report, limits.generations, options.signal)
  if (report.expiry !== 'off')
    await sweepGenerations('expired', now, settings, report, limits.generations, options.signal)
  await sweepDeletedOutputs(now, settings, report, limits.deletedOutputs, options.signal)
  await sweepOrphanMedia(now, settings, report, limits.orphanMedia, options.signal)
  await sweepStorageOrphans(now, settings, report, limits.storageDeletes, options.signal)
  log.info(
    { event: 'media_retention.sweep', retentionDays: settings.retentionDays, ...report },
    'media retention sweep finished',
  )
  return report
}

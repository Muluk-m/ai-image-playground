import type {
  GenerationDetail,
  GenerationImage,
  GenerationSummary,
  TaskStatus as QueueStatus,
} from '@image-playground/shared'
import {
  PROMPT_REWRITE_GUARD_PREFIX,
  QUEUE_TIMEOUTS,
  unshapeQueuePrompt,
} from '@image-playground/shared'
import {
  DEFAULT_PARAMS,
  GEMINI_ASPECT_RATIOS,
  GEMINI_IMAGE_SIZES,
  GEMINI_THINKING_LEVELS,
  type TaskParams,
  type TaskRecord,
  type TaskStatus,
} from '../types'
import { getAppStorePort } from './appStorePort'
import { getPublicChannels } from './channels/publicChannels'
import { deleteCachedGeneration, getCachedGenerations, putCachedGeneration } from './db'
import { favoritesMigrated } from './favoriteState'
import { activityFromServerStatus, projectGenerationActivity } from './generationActivity'
import { mediaRef, readRemoteGeneration } from './remoteGenerations'
import type { CloudReuseSource } from './reuseCloudGeneration'
import { measuredSizeOf } from './size'
import { taskErrorText } from './taskError'
import { isVideoTask, taskVideoMetaFromRequest } from './taskVideo'

/**
 * 平台记录的本机缓存。
 *
 * 作品页只认一种卡，所以平台上的生成也要能当成一条普通任务记录来渲染——但它**不是**本机数据：
 * 权威只在平台，这里存的是一份可整体替换的读缓存，卡片由 `taskFromGeneration` 在读的时候投影出来。
 * 早先的实现把它当本机记录写进 `tasks` 表，于是平台删掉的记录在本机变成永远删不掉的幽灵卡，
 * 状态、参考图、产出各要一条回头路去对账。
 *
 * 收藏以平台为准（`record.favorite`），还没被平台确认的意图在 `lib/favoriteState.ts` 的清单里。
 * 行上的 `favorite` 是旧版只存在本机的收藏，只给迁移读。
 */
export interface PlatformGenerationRow {
  id: string
  record: GenerationSummary | GenerationDetail
  favorite?: true
  fetchedAt: number
}

// 平台缓存整批替换。时间线、作品筛选和每张卡共用这批记录的索引。
const indexes = new WeakMap<
  readonly PlatformGenerationRow[],
  ReadonlyMap<string, PlatformGenerationRow>
>()

export function generationIndex(rows: readonly PlatformGenerationRow[]) {
  const cached = indexes.get(rows)
  if (cached) return cached
  const index = new Map<string, PlatformGenerationRow>()
  for (const row of rows) index.set(row.id, row)
  indexes.set(rows, index)
  return index
}

/** 落盘只为下次打开时第一帧有东西看，不做无限增长的本机副本；内存里不设上限。 */
const MAX_CACHED = 500

/** 平台记录 → 作品卡。像素留在平台，用 `aip-media:<id>` 引用（和云端画布同一个原语）。 */
export function taskFromGeneration(
  item: GenerationSummary | GenerationDetail,
  favorite: boolean | undefined = item.favorite,
): TaskRecord {
  const cover = item.cover ? [mediaRef(item.cover.mediaId)] : []
  // 列表只给封面，详情给整组产出；读到哪一份就用哪一份。
  const outputs = 'outputs' in item ? item.outputs.map((image) => mediaRef(image.mediaId)) : []
  // 删过一张之后平台位置号不连续；搬到本机或再删一张都要按原位置号对上平台那张。
  const outputPositions = 'outputs' in item ? item.outputs.map((image) => image.index) : []
  const inputs = item.inputs.map((image) => mediaRef(image.mediaId))
  const mask = item.mask ? mediaRef(item.mask.mediaId) : null
  const video = taskVideoMetaFromRequest(item.parameters.video)
  const isVideo = Boolean(video) || Boolean(item.cover?.contentType?.startsWith('video/'))
  return {
    id: item.id,
    bffRequestId: item.id,
    ...(isVideo ? { mediaKind: 'video' as const } : {}),
    ...(video ? { video } : {}),
    prompt: promptFromGeneration(item),
    params: paramsFromGeneration(item),
    actualParams: pickActual(item),
    apiModel: item.model,
    // 复用要认回内置 channel，认的是 provider + model 这一对，所以 provider 也得留在卡上。
    cloudProvider: item.provider,
    ...measuredSizePatch('outputs' in item ? (item.outputs[0] ?? item.cover) : item.cover),
    inputImageIds: inputs,
    maskImageId: mask,
    maskTargetImageId: mask ? (inputs[0] ?? null) : null,
    outputImages: outputs.length > 0 ? outputs : cover,
    ...(outputs.length > 0
      ? { outputPositions }
      : item.cover
        ? { outputPositions: [item.cover.index] }
        : {}),
    ...statusPatch(item),
    createdAt: item.createdAt,
    remoteOnly: true,
    ...(favorite ? { isFavorite: true } : {}),
  }
}

/** 平台记录 → 复用所需材料。列表条目和详情是同一种投影，两条路不会各算一套参数。 */
export function cloudReuseSourceFromGeneration(item: GenerationSummary): CloudReuseSource {
  const video = taskVideoMetaFromRequest(item.parameters.video)
  return {
    provider: item.provider,
    model: item.model,
    prompt: promptFromGeneration(item),
    params: paramsFromGeneration(item),
    ...(video ? { video } : {}),
    inputs: item.inputs.map((image) => mediaRef(image.mediaId)),
    mask: item.mask ? mediaRef(item.mask.mediaId) : null,
  }
}

/** 作品页第一帧要有东西可看，所以缓存落盘；启动时读回来。 */
export async function loadPlatformGenerations(): Promise<void> {
  const rows = await getCachedGenerations().catch(() => [])
  getAppStorePort().getState().setPlatformGenerations(sortRows(rows))
  for (const row of rows) {
    if (statusFromGeneration(row.record.status) === 'running') watchPlatformGeneration(row.id)
  }
}

/**
 * 收下一页平台记录。
 *
 * `until` 是这一页覆盖的时间上界（第一页没有上界）；`hasMore` 说明这一页下面还有没有更早的记录。
 * 平台在这一页真正覆盖的窗口里是权威：窗口内缓存有、这一页没有的记录就是**平台上已经没有了**，
 * 直接丢掉。删除因此不需要墓碑，也不需要拿 404 去试探。窗口之外一律不动——翻页不等于「没有了」。
 * 返回这次按窗口丢掉的 id，作品页签据此修正计数（它们不在服务端总数里）。
 */
export async function receivePlatformPage(
  items: readonly GenerationSummary[],
  { until = Number.POSITIVE_INFINITY, hasMore = false } = {},
): Promise<{ dropped: string[] }> {
  items = items.map(withConfirmedFavorite)
  const returned = new Map(items.map((item) => [item.id, item]))
  // 这一页读满了、后面还有，就只能替换到最后一条为止；读到底了，下界就是时间线的开头。
  const since = hasMore
    ? items.reduce((lowest, item) => Math.min(lowest, item.createdAt), Number.POSITIVE_INFINITY)
    : Number.NEGATIVE_INFINITY
  const previous = getAppStorePort().getState().platformGenerations
  const kept: PlatformGenerationRow[] = []
  const dropped: string[] = []
  for (const row of previous) {
    if (returned.has(row.id)) continue
    // 两端都不含：上界是上一页最后一条（游标按 createdAt + id 严格往后），下界同一毫秒的
    // 可能还在下一页。边界上认不准就留着，宁可多留一张已删的卡，也不能每 50 条吞掉一张。
    const inWindow = row.record.createdAt > since && row.record.createdAt < until
    if (inWindow) dropped.push(row.id)
    else kept.push(row)
  }
  const previousById = generationIndex(previous)
  const now = Date.now()
  const received = items.map((item): PlatformGenerationRow => {
    const prior = previousById.get(item.id)
    // 列表摘要不带整组产出；同一封面的终态记录已经读过详情时，不要把它降回一张图。
    const detailed = prior?.record && 'outputs' in prior.record ? prior.record : null
    const sameOutputs =
      detailed &&
      detailed.status === 'completed' &&
      item.status === 'completed' &&
      item.cover?.mediaId === detailed.cover?.mediaId &&
      // 别的设备删过一张、封面没变时，张数对不上：丢掉旧的整组产出，展开时重读。
      (item.outputCount === undefined || item.outputCount === detailed.outputs.length)
    const record = sameOutputs ? { ...item, outputs: detailed.outputs } : item
    return {
      id: item.id,
      record,
      fetchedAt: now,
      ...(prior?.favorite ? { favorite: true } : {}),
    }
  })
  const rows = sortRows([...kept, ...received])
  // 内存里留着这次会话翻到的全部记录（作品页要一直往下翻）；落盘只留最近一段，供下次第一帧。
  const persisted = new Set(rows.slice(0, MAX_CACHED).map((row) => row.id))
  const unpersisted = rows.slice(MAX_CACHED).map((row) => row.id)
  await commit(
    rows,
    received.filter((row) => persisted.has(row.id)),
    [...dropped, ...unpersisted],
  )
  for (const item of items) {
    if (statusFromGeneration(item.status) === 'running') watchPlatformGeneration(item.id)
  }
  return { dropped }
}

/** 详情读到的比列表全（产出是整组），照单更新这条缓存。 */
export async function refreshPlatformGeneration(record: GenerationDetail): Promise<void> {
  const rows = getAppStorePort().getState().platformGenerations
  const existing = rows.find((row) => row.id === record.id)
  const next: PlatformGenerationRow = {
    id: record.id,
    record: withConfirmedFavorite(record),
    fetchedAt: Date.now(),
    ...(existing?.favorite ? { favorite: true } : {}),
  }
  const merged = existing
    ? rows.map((row) => (row.id === record.id ? next : row))
    : sortRows([...rows, next])
  await commit(merged, [next], [])
}

/** 平台刚确认的收藏。确认之前发出的列表或详情可能晚到，带着旧值，这段时间内以确认的为准。 */
const CONFIRMED_WINS_MS = 60_000
const confirmed = new Map<string, { favorite: boolean; until: number }>()

function withConfirmedFavorite<T extends GenerationSummary>(record: T): T {
  const known = confirmed.get(record.id)
  if (!known) return record
  if (known.until < Date.now()) {
    confirmed.delete(record.id)
    return record
  }
  return record.favorite === known.favorite ? record : { ...record, favorite: known.favorite }
}

/** 平台收下了这批收藏，写进缓存行。 */
export async function confirmPlatformFavorites(
  ids: ReadonlySet<string>,
  favorite: boolean,
): Promise<void> {
  const until = Date.now() + CONFIRMED_WINS_MS
  for (const id of ids) confirmed.set(id, { favorite, until })
  const written: PlatformGenerationRow[] = []
  const rows = getAppStorePort()
    .getState()
    .platformGenerations.map((row) => {
      if (!ids.has(row.id)) return row
      const next = { ...row, record: { ...row.record, favorite } }
      written.push(next)
      return next
    })
  if (written.length) await commit(rows, written, [])
}

/** 平台删成功之后把这行也丢了；本机丢不算删，删除的权威在平台。 */
export async function dropPlatformGeneration(id: string): Promise<void> {
  await dropPlatformGenerations(new Set([id]))
}

/** 云端作品被一次清空，开着的作品页要重读总数。 */
export const cloudWorksClearedEvent = 'image-playground:cloud-works-cleared'

/** 平台已经清空全部作品，本机缓存跟着清；生成中的平台没删，这里也留着。 */
export async function dropSettledPlatformGenerations(): Promise<void> {
  const settled = getAppStorePort()
    .getState()
    .platformGenerations.filter((row) => statusFromGeneration(row.record.status) !== 'running')
  await dropPlatformGenerations(new Set(settled.map((row) => row.id)))
  window.dispatchEvent(new Event(cloudWorksClearedEvent))
}

export async function dropPlatformGenerations(ids: ReadonlySet<string>): Promise<void> {
  const rows = getAppStorePort().getState().platformGenerations
  await commit(
    rows.filter((row) => !ids.has(row.id)),
    [],
    [...ids],
  )
}

/** 平台删掉一张产出之后，缓存行里也去掉那张；封面顺延到剩下的第一张。 */
export async function dropPlatformGenerationOutput(id: string, position: number): Promise<void> {
  const rows = getAppStorePort().getState().platformGenerations
  const existing = rows.find((row) => row.id === id)
  if (!existing) return
  const record = existing.record
  const outputs =
    'outputs' in record ? record.outputs.filter((image) => image.index !== position) : null
  const cover =
    outputs !== null ? (outputs[0] ?? null) : record.cover?.index === position ? null : record.cover
  const next: PlatformGenerationRow = {
    ...existing,
    record: { ...record, cover, ...(outputs ? { outputs } : {}) },
  }
  await commit(
    rows.map((row) => (row.id === id ? next : row)),
    [next],
    [],
  )
}

export function isPlatformGeneration(id: string): boolean {
  return getAppStorePort()
    .getState()
    .platformGenerations.some((row) => row.id === id)
}

/**
 * 作品页那一条时间线：本机记录加平台记录缓存。本机自己跑的那条（id 相同，或 `bffRequestId`
 * 指向它）通常带着更完整的像素和参考图，所以只显示本机卡。平台已有终态而本机仍停在
 * 「生成中」或错误时，平台的终态和归档封面必须补到这张卡上，否则成功的作品会一直转圈。
 */
export function mergeHistory(
  tasks: readonly TaskRecord[],
  rows: readonly PlatformGenerationRow[],
  pending: Readonly<Record<string, boolean>> = {},
): TaskRecord[] {
  const remoteById = generationIndex(rows)
  const owned = new Set<string>()
  for (const task of tasks) {
    owned.add(task.id)
    if (task.bffRequestId) owned.add(task.bffRequestId)
  }
  const reconciled = tasks.map((local) => {
    const remote = remoteById.get(local.bffRequestId ?? local.id)
    const task = withFavorite(
      local,
      pending[local.bffRequestId ?? local.id] ?? remote?.record.favorite,
    )
    if (!remote || remote.record.status === 'queued' || remote.record.status === 'in_progress')
      return task
    if (task.status === 'done' && task.outputImages.length) return task
    const settled = taskFromGeneration(remote.record)
    // 本机完成的视频任务在队列期 outputImages 为空；云端归档就绪后接过持久化 `aip-media:` 引用。
    if (
      task.status === 'done' &&
      isVideoTask(task) &&
      (!settled.outputImages.length || settled.status !== 'done')
    )
      return task
    // 成功记录还没归档出图时，保留本机已有的状态，等平台封面真正可用再收口。
    if (settled.status === 'done' && !settled.outputImages.length && !task.outputImages.length)
      return task
    const sameFailure =
      task.status === 'error' &&
      settled.status === 'error' &&
      remote.record.errorType != null &&
      task.errorCode === remote.record.errorType &&
      task.error
    const adoptRemoteOutputs = !task.outputImages.length
    return {
      ...task,
      // 接过平台的出图时一并接过它的实测像素：平台出图是 aip-media 引用，预览拿不到宽高，
      // 不带上这份尺寸，卡片就退回请求档位（Gemini 直接显示 auto）。
      ...(adoptRemoteOutputs && settled.measuredSize ? { measuredSize: settled.measuredSize } : {}),
      status: settled.status,
      cancelled: settled.cancelled,
      queuePhase: settled.queuePhase,
      batchQueued: settled.batchQueued,
      activity: settled.activity,
      error: sameFailure || settled.error,
      errorCode: settled.status === 'error' ? (remote.record.errorType ?? undefined) : undefined,
      finishedAt: settled.finishedAt,
      elapsed: settled.elapsed,
      outputImages: adoptRemoteOutputs ? settled.outputImages : task.outputImages,
      // 平台位置号跟着产出一起接：别的设备删过一张时剩下的是 [0, 2, 3]，不带上就退回 [0, 1, 2]，
      // 再删一张会删错平台上的那张。
      outputPositions: adoptRemoteOutputs ? settled.outputPositions : task.outputPositions,
    }
  })
  const projected = rows
    .filter((row) => !owned.has(row.id))
    .map((row) =>
      taskFromGeneration(row.record, pending[row.id] ?? row.record.favorite ?? row.favorite),
    )
  return [...reconciled, ...projected]
}

/** 用户刚点的优先，其次是平台记录（别的设备可能改过）；两边都不知道才看本机记录自己的。 */
function withFavorite(task: TaskRecord, favorite: boolean | undefined): TaskRecord {
  if (favorite === undefined || favorite === Boolean(task.isFavorite)) return task
  return { ...task, isFavorite: favorite }
}

const watched = new Set<string>()

/**
 * 盯着平台上还在跑的那条生成，直到它落终态。它不是本机发起的，没有 `superviseGeneration` 那条连接可以等；
 * 不盯着它，卡片只能等下一次重读列表或展开详情才收尾。
 *
 * 轮询梯度与本机队列任务共用一份（最长 30 min）。超时仍未落终态就停手：平台侧的无主扫描会把它
 * 写成失败，下一次读列表或展开详情照样能收尾，这里不替平台判死。
 */
export function watchPlatformGeneration(id: string): void {
  if (watched.has(id)) return
  watched.add(id)
  void pollPlatformGeneration(id).finally(() => watched.delete(id))
}

async function pollPlatformGeneration(id: string): Promise<void> {
  const { POLL_BACKOFF_MS, POLL_MAX_MS } = QUEUE_TIMEOUTS
  const deadline = Date.now() + POLL_MAX_MS
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    // apps/web 的 lib target 还没到 es2024，这里用不了 Promise.withResolvers。
    await new Promise((resolve) =>
      setTimeout(resolve, POLL_BACKOFF_MS[Math.min(attempt, POLL_BACKOFF_MS.length - 1)]),
    )
    const row = getAppStorePort()
      .getState()
      .platformGenerations.find((item) => item.id === id)
    // 记录被删了，或者列表刷新 / 展开详情已经替它收过尾：这一轮就不用读了。
    if (!row || statusFromGeneration(row.record.status) !== 'running') return
    // 读不到（离线、5xx、临时 404）不算结论，下一轮再来。
    const detail = await readRemoteGeneration(id)
    if (!detail) continue
    await refreshPlatformGeneration(detail)
    if (statusFromGeneration(detail.status) !== 'running') return
  }
}

/** 内存与落盘一起改：缓存不落盘，作品页第一帧就只剩本机记录。 */
async function commit(
  rows: PlatformGenerationRow[],
  written: readonly PlatformGenerationRow[],
  removed: readonly string[],
): Promise<void> {
  getAppStorePort().getState().setPlatformGenerations(rows)
  // 盘上的旧收藏还没读进清单之前不覆盖它，否则就再也找不回来了。
  if (!favoritesMigrated()) return
  await Promise.all([
    ...written.map((row) => putCachedGeneration(row).catch(() => undefined)),
    ...removed.map((id) => deleteCachedGeneration(id).catch(() => undefined)),
  ])
}

function sortRows(rows: readonly PlatformGenerationRow[]): PlatformGenerationRow[] {
  return [...rows].sort((a, b) => b.record.createdAt - a.record.createdAt)
}

/**
 * 平台记录里的状态与耗时。卡片的终态只有这一个来源，抄的时候必须连着抄：
 * 2026-09-21 详情已经读到 `completed`、只更新了产出与参考图，卡片就一直停在「生成中」。
 */
function statusPatch(
  item: GenerationSummary,
): Pick<
  TaskRecord,
  | 'status'
  | 'cancelled'
  | 'error'
  | 'errorCode'
  | 'finishedAt'
  | 'elapsed'
  | 'queuePhase'
  | 'batchQueued'
  | 'activity'
> {
  const activity = activityFromServerStatus(item.status)
  return {
    activity,
    ...projectGenerationActivity(activity),
    error: item.errorType ? taskErrorText(item.errorType) : null,
    errorCode: item.errorType ?? undefined,
    finishedAt: item.completedAt,
    elapsed: item.completedAt && item.startedAt ? item.completedAt - item.startedAt : null,
  }
}

function statusFromGeneration(status: QueueStatus): TaskStatus {
  if (status === 'completed') return 'done'
  if (status === 'queued' || status === 'in_progress' || status === 'reconciling') return 'running'
  return 'error'
}

/**
 * 平台记录的参数投影。Gemini 那三项也照抄：这份参数同时是卡面显示和「复用配置」的来源，
 * 漏掉比例和分辨率，复用一条 Gemini 生成就会悄悄换掉画面。思考级别只留给卡面显示，
 * 复用时由 `normalizeParamsForSettings` 丢掉：提示词直出不开放这一项。
 */
/**
 * 平台记下的是发给上游的那一句：创作页开着「防改写」时钉了 guard 前缀，模型不认 `size` 时还缀了构图指令。
 * 作品卡和复用要的是用户写的原文，机器指令剥掉；防改写这一项改由参数 `no_rewrite` 带着。
 *
 * 构图指令跟提交侧（`callImageApi`）用同一个判据：模型声明了 `size` 能力就没缀过。平台记录只有
 * provider/model、不知道走的哪条渠道，同一个模型 id 又可能挂在能力不同的几条渠道上：只有挂着它的
 * 每一条渠道都声明了 `size`（提交时不可能缀过）才原样保留——用户自己写在结尾的同一句话、Gemini 都不剥；
 * 有任何一条可能缀过、或清单还没到 / 模型已下架认不出，就只剥逐字一致的那一句（前面还得是提交侧拼上的空行），
 * 这是机器生成的英文，用户原句恰好这样结尾的概率可以忽略。
 */
export function promptFromGeneration(item: GenerationSummary): string {
  if (item.parameters.video) return item.prompt
  const models = getPublicChannels()
    .flatMap((channel) => channel.models)
    .filter((model) => model.id === item.model)
  const sized = models.length > 0 && models.every((model) => model.capabilities.includes('size'))
  return unshapeQueuePrompt({
    provider: item.provider === 'gemini' ? 'gemini' : 'openai-compat',
    prompt: item.prompt,
    stripRewriteGuard: item.parameters.no_rewrite === undefined,
    size: sized ? undefined : item.parameters.size,
  })
}

function paramsFromGeneration(item: GenerationSummary): TaskParams {
  const { size, quality, output_format, output_compression, n, frame_count, frame_duration_ms } =
    item.parameters
  const { aspect_ratio, image_size, thinking_level } = item.parameters
  return {
    ...DEFAULT_PARAMS,
    no_rewrite:
      item.provider !== 'gemini' &&
      (item.parameters.no_rewrite ?? item.prompt.startsWith(`${PROMPT_REWRITE_GUARD_PREFIX}\n`)),
    ...(size ? { size } : {}),
    ...(quality ? { quality: quality as TaskParams['quality'] } : {}),
    ...(output_format ? { output_format: output_format as TaskParams['output_format'] } : {}),
    ...(output_compression == null ? {} : { output_compression }),
    ...(typeof n === 'number' ? { n } : {}),
    ...(typeof frame_count === 'number' ? { frame_count } : {}),
    ...(typeof frame_duration_ms === 'number' ? { frame_duration_ms } : {}),
    gemini_aspect_ratio: GEMINI_ASPECT_RATIOS.find((value) => value === aspect_ratio),
    gemini_image_size: GEMINI_IMAGE_SIZES.find((value) => value === image_size),
    gemini_thinking_level: GEMINI_THINKING_LEVELS.find((value) => value === thinking_level),
  }
}

function measuredSizePatch(image: GenerationImage | null): Pick<TaskRecord, 'measuredSize'> {
  const measuredSize = measuredSizeOf(image)
  return measuredSize ? { measuredSize } : {}
}

function pickActual(item: GenerationSummary): Partial<TaskParams> | undefined {
  const { size, quality, output_format } = item.actualParameters
  const actual = {
    ...(size ? { size } : {}),
    ...(quality ? { quality: quality as TaskParams['quality'] } : {}),
    ...(output_format ? { output_format: output_format as TaskParams['output_format'] } : {}),
  }
  return Object.keys(actual).length > 0 ? actual : undefined
}

import { AGENT_IMAGE_MAX_N, type AgentToolErrorCode, isAgentToolErrorCode } from './agent'
import { type CanvasStoryboardData, isCanvasStoryboardData } from './canvas-storyboard'
import { isVideoGenerationRecord, type VideoGenerationRecord } from './video-generation'

export const PROJECT_NAME_MAX_LENGTH = 120
/** 复制项目时拼在名称后面的默认词。客户端可以按界面语言另传一个。 */
export const CANVAS_PROJECT_COPY_SUFFIX = '副本'
const CANVAS_PROJECT_COPY_SUFFIX_MAX = 24

/**
 * 副本名称。后缀按写入时的界面语言传入；缺省、过长或含控制字符时用默认词。
 * 结果仍不超过项目名上限，超长的原名从末尾截掉。
 */
export function copiedCanvasProjectName(name: string, suffix?: string): string {
  const word = acceptedCopySuffix(suffix)
  const ending = ` ${word}`
  const room = PROJECT_NAME_MAX_LENGTH - ending.length
  return `${name.trim().slice(0, Math.max(0, room))}${ending}`
}

function acceptedCopySuffix(suffix: string | undefined): string {
  if (typeof suffix !== 'string' || /[\u0000-\u001f]/.test(suffix))
    return CANVAS_PROJECT_COPY_SUFFIX
  const word = suffix.trim().replace(/ {2,}/g, ' ')
  if (!word || word.length > CANVAS_PROJECT_COPY_SUFFIX_MAX) return CANVAS_PROJECT_COPY_SUFFIX
  return word
}
export const PROJECT_PAGE_SIZE = 30
export const PROJECT_PAGE_MAX_SIZE = 100
export const PROJECT_BATCH_DELETE_MAX = 100
export const PROJECT_DOCUMENT_MAX_BYTES = 512 * 1024
export const PROJECT_ELEMENT_MAX_COUNT = 1000
export const PROJECT_RECEIPT_COUNT = 128
/** 元素 meta 单个值的最长字符数。 */
export const PROJECT_META_VALUE_MAX_CHARS = 10000

export interface ProjectImage {
  id: string
  type: 'image'
  mediaId: string
  x: number
  y: number
  width: number
  height: number
  rotation: number
  name?: string
  naturalWidth?: number
  naturalHeight?: number
  createdAt?: number
  groupId?: string
  meta?: Record<string, string>
  /** 有值即 `mediaId` 只是封面，片子由 video.mediaId 或队列引用定位；播放地址由客户端现拼，不存整条 URL。 */
  video?: ProjectVideoRef
}

export interface ProjectVideoRef {
  /** Adopted original; unlike the poster, this is the durable video binary. */
  mediaId?: string
  taskId: string
  outputIndex: number
  generation?: VideoGenerationRecord
}

/** 视频输出的上限与队列一致；超出的下标只可能是坏数据。 */
const PROJECT_VIDEO_OUTPUT_MAX = 16

function videoRef(value: unknown): boolean {
  if (!object(value) || !keys(value, ['taskId', 'outputIndex', 'generation', 'mediaId']))
    return false
  return (
    (value.mediaId === undefined ||
      (typeof value.mediaId === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.mediaId))) &&
    typeof value.taskId === 'string' &&
    // 它会被拼进播放地址的路径段，只放行 id 字符。
    /^[A-Za-z0-9_-]{1,128}$/.test(value.taskId) &&
    typeof value.outputIndex === 'number' &&
    Number.isSafeInteger(value.outputIndex) &&
    value.outputIndex >= 0 &&
    value.outputIndex < PROJECT_VIDEO_OUTPUT_MAX &&
    (value.generation === undefined || isVideoGenerationRecord(value.generation))
  )
}

export interface ProjectGeneration {
  id: string
  type: 'generation'
  generationId: string
  position: number
  x: number
  y: number
  width: number
  height: number
  /**
   * 有值即这个预留位置的生成失败了：它作为失败占位留在画布上、跨设备可见，界面按码给出路
   * （ADR 0006）。只由服务端在任务终态时写；缺席即仍在生成中。
   */
  errorCode?: AgentToolErrorCode
}

export function projectArtifactId(generationId: string, position: number): string {
  return `agent_${generationId}_${position}`
}

/** {@link projectArtifactId} 的反面：认不出的 id 给 null。 */
export function parseProjectArtifactId(
  id: string,
): { readonly generationId: string; readonly position: number } | null {
  const match = /^agent_([A-Za-z0-9_-]+)_(\d+)$/.exec(id)
  return match ? { generationId: match[1]!, position: Number(match[2]) } : null
}

export type ProjectElement =
  | ProjectGeneration
  | ProjectImage
  | {
      id: string
      type: 'text'
      x: number
      y: number
      text: string
      fontSize: number
      fill: string
      width: number
      height: number
    }
  | {
      id: string
      type: 'arrow'
      points: [number, number, number, number]
      stroke: string
      strokeWidth: number
    }
  | { id: string; type: 'freedraw'; points: number[]; stroke: string; strokeWidth: number }
  | ProjectTimeline
  | ProjectStoryboard

export interface ProjectStoryboard extends CanvasStoryboardData {
  id: string
  type: 'storyboard'
  x: number
  y: number
  width: number
  height: number
}

/** 时间线只存对同一项目里视频元素的有序引用与入出点（秒），不存媒体。 */
export interface ProjectTimeline {
  id: string
  type: 'timeline'
  x: number
  y: number
  width: number
  height: number
  clips: { elementId: string; in: number; out?: number }[]
}

/** Authoring and film export limit. Storage tolerates concurrent additions for later reconciliation. */
export const PROJECT_TIMELINE_MAX_CLIPS = 64
const PROJECT_TIMELINE_STORAGE_MAX_CLIPS = 1000
/** 单段入出点的上限（秒）。上游最长的片子也远不到它，超出只可能是坏数据。 */
const PROJECT_CLIP_MAX_SECONDS = 3600

export function isProjectTimelineClip(value: unknown): boolean {
  if (!object(value) || !keys(value, ['elementId', 'in', 'out'])) return false
  const within = (seconds: unknown) =>
    typeof seconds === 'number' &&
    Number.isFinite(seconds) &&
    seconds >= 0 &&
    seconds <= PROJECT_CLIP_MAX_SECONDS
  return (
    typeof value.elementId === 'string' &&
    value.elementId.length > 0 &&
    value.elementId.length <= 128 &&
    within(value.in) &&
    (value.out === undefined || (within(value.out) && (value.out as number) > (value.in as number)))
  )
}

/** 画布类型：项目建出来时就定死，之后只读。 */
export type ProjectKind = 'image' | 'video'

/** 云端结构不包含位图、相机、选区或撤销历史。 */
export interface ProjectDocument {
  version: 1
  elements: ProjectElement[]
  /** 工作台入口类型，旧文档缺席时由客户端按原有项目推断。 */
  experience?: 'chat' | 'canvas'
  /** 从对话衍生的画布可返回来源项目。 */
  sourceProjectId?: string
  /**
   * 这张画布是拿来做图还是做片。放在文档里而不是摘要里：摘要的每一项都是服务端从文档算出来的
   * 派生值（`elementCount`、`coverMediaId`），只有文档是客户端说了算的那份原文，而画布类型
   * 正是「这张画布是什么」的一部分；单开一列还要连带改建表、写入、列表、回收站四处。
   * 只有视频项目写它：缺席即图片（{@link projectKind}），老文档因此一个字节都不用动。
   */
  kind?: ProjectKind
}

/** 缺席读作图片：这个字段是后加的，此前存下来的文档里没有它。 */
export function projectKind(document: Pick<ProjectDocument, 'kind'>): ProjectKind {
  return document.kind === 'video' ? 'video' : 'image'
}

export interface CloudProjectSummary {
  id: string
  name: string
  revision: number
  createdAt: number
  updatedAt: number
  elementCount: number
  coverMediaId?: string | null
  conversationId?: string | null
  experience?: 'chat' | 'canvas' | null
  sourceProjectId?: string | null
  /** 封面是对话里的视频本身（没有出过图），客户端取首帧显示。 */
  coverIsVideo?: true
  /** 没有封面的对话：首条用户消息的摘要。 */
  summary?: string
}
export interface RecycledProject extends CloudProjectSummary {
  deletedAt: number
  restoreUntil: number
}
export interface ProjectTrashPage {
  projects: RecycledProject[]
  nextCursor: string | null
}
export interface CloudProject extends CloudProjectSummary {
  document: ProjectDocument
}
export interface ProjectWrite {
  requestId: string
  baseRevision: number
  name: string
  document: ProjectDocument
}
export interface ProjectPage {
  deletedIds?: string[]
  projects: CloudProjectSummary[]
  nextCursor: string | null
  /** 按最近更新分页时第一页才有：本次删除名单截止的服务端时间，下次带回来当 `deletedSince`。 */
  deletedThrough?: number
  /** 按最近更新分页时第一页才有：没删的项目总数与其中对话项目数。 */
  totals?: ProjectTotals
}
/** 对话卡摘要的长度上限（字符）。 */
/** 账号下还在的项目数；`chat` 是对话项目，其余是画布。`limit` 为服务端项目数上限（0 表示不限制）。 */
export interface ProjectTotals {
  all: number
  chat: number
  limit?: number
}

export interface ProjectBatchDeleteResult {
  deletedIds: string[]
  busyIds: string[]
  notFoundIds: string[]
}

export const PROJECT_SUMMARY_MAX_LENGTH = 80
export interface ProjectReceipt {
  requestId: string
  digest: string
  result: CloudProjectSummary
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function keys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}
function coordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 10_000_000
}
function size(value: unknown): boolean {
  return coordinate(value) && value >= 0
}
function color(value: unknown): boolean {
  return typeof value === 'string' && /^#[0-9a-f]{3,8}$/i.test(value)
}
function element(value: unknown): value is ProjectElement {
  if (!object(value) || typeof value.id !== 'string' || !value.id.length || value.id.length > 128)
    return false
  if (value.type === 'generation') {
    return (
      keys(value, [
        'id',
        'type',
        'generationId',
        'position',
        'x',
        'y',
        'width',
        'height',
        'errorCode',
      ]) &&
      (value.errorCode === undefined || isAgentToolErrorCode(value.errorCode)) &&
      typeof value.generationId === 'string' &&
      value.generationId.length <= 128 &&
      typeof value.position === 'number' &&
      Number.isSafeInteger(value.position) &&
      value.position >= 0 &&
      value.position < AGENT_IMAGE_MAX_N &&
      value.id === projectArtifactId(value.generationId, value.position) &&
      coordinate(value.x) &&
      coordinate(value.y) &&
      size(value.width) &&
      size(value.height)
    )
  }
  if (value.type === 'image') {
    return (
      keys(value, [
        'id',
        'type',
        'mediaId',
        'x',
        'y',
        'width',
        'height',
        'rotation',
        'name',
        'naturalWidth',
        'naturalHeight',
        'createdAt',
        'groupId',
        'meta',
        'video',
      ]) &&
      (value.video === undefined || videoRef(value.video)) &&
      typeof value.mediaId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.mediaId) &&
      coordinate(value.x) &&
      coordinate(value.y) &&
      size(value.width) &&
      size(value.height) &&
      coordinate(value.rotation) &&
      (value.name === undefined || (typeof value.name === 'string' && value.name.length <= 500)) &&
      (value.groupId === undefined ||
        (typeof value.groupId === 'string' && value.groupId.length <= 128)) &&
      (value.naturalWidth === undefined || size(value.naturalWidth)) &&
      (value.naturalHeight === undefined || size(value.naturalHeight)) &&
      (value.createdAt === undefined ||
        (typeof value.createdAt === 'number' &&
          Number.isSafeInteger(value.createdAt) &&
          value.createdAt >= 0)) &&
      (value.meta === undefined ||
        (object(value.meta) &&
          Object.keys(value.meta).length <= 32 &&
          Object.entries(value.meta).every(
            ([key, content]) =>
              key.length <= 128 &&
              typeof content === 'string' &&
              content.length <= PROJECT_META_VALUE_MAX_CHARS,
          )))
    )
  }
  if (value.type === 'text') {
    return (
      keys(value, ['id', 'type', 'x', 'y', 'text', 'fontSize', 'fill', 'width', 'height']) &&
      coordinate(value.x) &&
      coordinate(value.y) &&
      size(value.width) &&
      size(value.height) &&
      coordinate(value.fontSize) &&
      value.fontSize > 0 &&
      value.fontSize <= 4096 &&
      color(value.fill) &&
      typeof value.text === 'string' &&
      value.text.length <= 10000
    )
  }
  if (value.type === 'storyboard') {
    return (
      keys(value, ['id', 'type', 'x', 'y', 'width', 'height', 'shots', 'confirmed', 'episode']) &&
      coordinate(value.x) &&
      coordinate(value.y) &&
      size(value.width) &&
      size(value.height) &&
      isCanvasStoryboardData({
        shots: value.shots,
        ...(value.confirmed === undefined ? {} : { confirmed: value.confirmed }),
        ...(value.episode === undefined ? {} : { episode: value.episode }),
      })
    )
  }
  if (value.type === 'timeline') {
    return (
      keys(value, ['id', 'type', 'x', 'y', 'width', 'height', 'clips']) &&
      coordinate(value.x) &&
      coordinate(value.y) &&
      size(value.width) &&
      size(value.height) &&
      Array.isArray(value.clips) &&
      value.clips.length <= PROJECT_TIMELINE_STORAGE_MAX_CLIPS &&
      value.clips.every(isProjectTimelineClip)
    )
  }
  if (value.type === 'arrow' || value.type === 'freedraw') {
    return (
      keys(value, ['id', 'type', 'points', 'stroke', 'strokeWidth']) &&
      color(value.stroke) &&
      coordinate(value.strokeWidth) &&
      value.strokeWidth > 0 &&
      value.strokeWidth <= 1000 &&
      Array.isArray(value.points) &&
      value.points.length >= (value.type === 'arrow' ? 4 : 2) &&
      value.points.length % 2 === 0 &&
      value.points.length <= (value.type === 'arrow' ? 4 : 20000) &&
      value.points.every(coordinate)
    )
  }
  return false
}
export function isProjectDocument(value: unknown): value is ProjectDocument {
  return (
    object(value) &&
    keys(value, ['version', 'elements', 'kind', 'experience', 'sourceProjectId']) &&
    value.version === 1 &&
    (value.kind === undefined || value.kind === 'image' || value.kind === 'video') &&
    (value.experience === undefined ||
      value.experience === 'chat' ||
      value.experience === 'canvas') &&
    (value.sourceProjectId === undefined ||
      (typeof value.sourceProjectId === 'string' &&
        value.sourceProjectId.length > 0 &&
        value.sourceProjectId.length <= 128)) &&
    Array.isArray(value.elements) &&
    value.elements.length <= PROJECT_ELEMENT_MAX_COUNT &&
    value.elements.every(element) &&
    new Set(value.elements.map((one) => one.id)).size === value.elements.length
  )
}
export function isProjectWrite(value: unknown): value is ProjectWrite {
  return (
    object(value) &&
    keys(value, ['requestId', 'baseRevision', 'name', 'document']) &&
    typeof value.requestId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.requestId) &&
    typeof value.baseRevision === 'number' &&
    Number.isInteger(value.baseRevision) &&
    value.baseRevision >= 0 &&
    value.baseRevision < 2147483647 &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    value.name.length <= PROJECT_NAME_MAX_LENGTH &&
    isProjectDocument(value.document)
  )
}

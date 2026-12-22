import type { SubmitRequest, TaskErrorType, TaskStatus } from './queue-protocol'

export type GenerationSource =
  | { kind: 'studio' }
  | { kind: 'agent'; conversationId: string; turnId: string; projectId: string | null }
  | { kind: 'canvas' }

export interface GenerationSummary {
  /** 缺席或 null 表示历史版本未保留来源，不猜测为普通生成。 */
  source?: GenerationSource | null
  archiveStatus: 'none' | 'pending' | 'ready' | 'unavailable'
  errorType: TaskErrorType | null
  cover: GenerationImage | null
  /**
   * 生成时用的参考图与遮罩。跟着列表一起给，是因为「复用配置」要的就是这些：
   * 提示词、参数、模型都已经在条目里，再为这两样单独读一次详情，用户点下去就先等一个来回。
   * 产出原件仍然只在详情里——那是一整页卡片都用不上的东西。
   */
  inputs: readonly GenerationImage[]
  mask: GenerationImage | null
  id: string
  provider: string
  model: string
  status: TaskStatus
  createdAt: number
  startedAt: number | null
  completedAt: number | null
  revision: string
  /**
   * 还没被单独删掉的产出张数。列表不带整组产出，别的设备缓存着旧详情时靠它认出「删过一张」：
   * 封面不变（删的不是第一张）也能发现张数对不上，丢掉旧详情重读。旧响应可缺席。
   */
  outputCount?: number
  /** 用户收藏着，不按保留期删除。旧响应可缺席。 */
  favorite?: boolean
  prompt: string
  parameters: GenerationParameters
  actualParameters: Pick<GenerationParameters, 'size' | 'quality' | 'output_format'>
}

export interface GenerationImage {
  /** 仅输出具有稳定画布身份；旧响应可缺席。 */
  artifactId?: string
  index: number
  mediaId: string
  width: number | null
  height: number | null
  contentType: string
}

export type GenerationParameters = Pick<
  SubmitRequest,
  | 'no_rewrite'
  | 'size'
  | 'quality'
  | 'output_format'
  | 'output_compression'
  | 'moderation'
  | 'aspect_ratio'
  | 'image_size'
  | 'thinking_level'
  | 'n'
  | 'frame_count'
  | 'frame_duration_ms'
  | 'video'
>

export interface GenerationDetail extends GenerationSummary {
  outputs: readonly GenerationImage[]
}

/** 平台上这个账号还在的生成记录条数；`studio` / `agent` / `canvas` 按来源分，历史上没记来源的只算进 `all`。 */
export interface GenerationTotals {
  all: number
  studio: number
  agent: number
  /** 画布入选。旧响应可缺席，按 0。 */
  canvas?: number
  /** 其中的视频条数，同样按来源分；图片数由总数减出。旧响应可缺席。 */
  video?: { all: number; studio: number; agent: number; canvas: number }
}

/** 「删除当前筛选下全部作品」的范围，和作品页签的计数同一套口径。 */
export interface GenerationDeleteScope {
  source?: 'studio' | 'agent' | 'canvas'
  media?: 'image' | 'video'
  /** 只删这一刻（含）之前创建的，用户没见过的新作品不受影响。 */
  until: number
}

export interface GenerationPage {
  items: GenerationSummary[]
  nextCursor: string | null
  /** 只在第一页（不带游标）给：作品页签的数字以它为准，不按已经翻到的条数数。 */
  totals?: GenerationTotals
}

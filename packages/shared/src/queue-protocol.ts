/**
 * Image-playground 任务队列协议（BFF ↔ Web 共享）。
 *
 * 用 fal.ai queue API 的精简版：4 端点 + 5 状态。
 * 设计目标：浏览器经 CF Edge → BFF 全是 < 1s 短请求；BFF 在 mac mini 上
 * BFF 用 localhost / 内网调上游 API，完全脱钩浏览器和 Edge 的 HTTP 长超时限制。
 */

import type { Image26DegradeField, Image26DegradeKind } from './gpt-image-26'
import type { VideoRequest } from './video-presets'

export type QueueProvider = 'openai-compat' | 'gemini'

/** 普通生图与 Agent 共用的默认审核强度；上游仍会执行自身的内容安全策略。 */
export const DEFAULT_IMAGE_MODERATION = 'low' as const

/** 画布擦除和工作台移除快捷操作的固定生成指令。用户改写后按普通重绘处理。 */
export const MASK_ERASE_INSTRUCTION =
  '移除选中区域内的全部内容，用与四周完全连续的背景自然填补，' +
  '不要留下任何残影、轮廓、阴影或模糊痕迹；未选中的区域保持原样。'

export const TASK_STATUSES = [
  'queued',
  'in_progress',
  'reconciling',
  'completed',
  'failed',
  'cancelled',
] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]
export const TASK_PROGRESS_PHASES = [
  'queued',
  'generating',
  'reconnecting',
  'confirming',
  'reconciling',
] as const
export type TaskProgressPhase = (typeof TASK_PROGRESS_PHASES)[number]

/**
 * `queue` 是 worker 跑的生图 / 生视频任务；`chat` 是一轮对话的占用记录，worker 不碰它，
 * 运营后台也不展示它——它只为「每笔积分占用都挂在一个任务上」这条不变量而存在。
 */
export const TASK_KINDS = ['queue', 'chat', 'analysis'] as const
export type TaskKind = (typeof TASK_KINDS)[number]

/** Server-side persisted image reference. Queue clients continue to submit data URL strings. */
export interface StoredImageRef {
  store?: 'durable'
  object: string
  mime: string
  /** 零拷贝复用既有云媒体时携带对应的 `media_objects.id`，便于归档时直接复用账本记录。 */
  media_id?: string
}

/**
 * BFF-only pre-archived reference resolved from an already-ready `media_objects` row.
 * Lets queue submission skip R2 read + re-upload while keeping byte-level `sha256` idempotency parity.
 */
export interface PreArchivedInputImage {
  readonly ref: StoredImageRef & { readonly store: 'durable'; readonly media_id: string }
  readonly sha256: string
}

/**
 * 失败原因分类。集中定义避免分散字符串笔误。
 * - `upstream_timeout`: BFF 自己的 AbortController（UPSTREAM_HARD_TIMEOUT_MS）切的
 * - `upstream_result_unknown`: 请求发出后连接中断或超时，无法确认上游是否已完成
 * - `upstream_error`: 上游 HTTP 4xx/5xx 或 socket 异常关闭等其它 fetch 抛错
 * - `content_policy`: 上游内容安全判定拒绝了这次请求（OpenAI safety system、Grok 网关内容
 *   策略、Gemini 的 blockReason/SAFETY 类 finishReason）。它与 `upstream_error` 的区别是
 *   出路：原样重试稳定复现，只有改提示词才有意义。
 * - `model_unavailable`: 上游表示这个模型当前没有可用的账号或渠道（如 Grok 账号池耗尽），
 *   换模型才有出路
 * - `rate_limited`: 上游 429 限流，请求内退避和回落模型都用完仍未成功。只用于统计和告警，
 *   用户看到的仍是通用的上游失败文案（不加限流或排队提示）
 * - `upstream_no_image`: 上游 HTTP 200 但解析不出图，且不是内容安全拒绝
 * - `interrupted`: BFF 重启时被打断（startup recovery 标记）
 * - `object_storage_error`: object storage read/write failed, or archiving could not fetch the
 *   upstream result URL, after the retry budget was spent
 * - `storage_quota_exceeded`: 归档生成结果时用户云端存储空间已满（`media_quota_exceeded`）。
 *   原因在用户一侧，出路是清理作品或素材，不是系统故障：不算「系统失败」，不进告警计数，
 *   `task.failed` 日志按 warn 记。
 * - `plan_required`: strict CLI premium parameters cannot be fulfilled; terminal failure, no downgrade
 * - `invalid_request`: 提交被参数校验拒绝，任务没有建成。只出现在浏览器这次提交的失败分类里，
 *   不写入 `tasks.error_type`。
 * - `unknown`: 兜底（理论上不应出现）
 */
export type TaskErrorType =
  | 'upstream_timeout'
  | 'upstream_result_unknown'
  | 'upstream_error'
  | 'content_policy'
  | 'plan_required'
  | 'invalid_request'
  | 'model_unavailable'
  | 'rate_limited'
  | 'upstream_no_image'
  | 'interrupted'
  | 'object_storage_error'
  | 'storage_quota_exceeded'
  | 'unknown'

/**
 * 失败原因出在用户这次请求本身、不是系统出了故障的任务失败类型。
 * 它们不算「系统失败」：`task.failed` 日志按 warn 记，告警与管理后台的系统失败计数把它们排除在外。
 * 新增一类用户侧原因只改这里。
 *
 * `plan_required` 不在其中：用户没有会员就要 4K 这类请求，提交时就被 403 挡住、不会建任务；
 * 任务走到 worker 再以 `plan_required` 结束，一定是直连没配置、直连密钥耗尽、严格模式下直连
 * 路由失败或超时、调度名额抢不到——都是我们这一侧的问题，运维要看。
 */
export const USER_SIDE_TASK_FAILURES = [
  'content_policy',
  'storage_quota_exceeded',
] as const satisfies readonly TaskErrorType[]

/** 一次提交最多带几张参考图。前端的附件上限与 BFF 的请求校验共用这一个数。 */
export const QUEUE_MAX_INPUT_IMAGES = 16

/** 去掉空白、控制符和零宽/方向符后什么都不剩的提示词，算没写。 */
export function isBlankPrompt(prompt: string): boolean {
  return prompt.replace(/[\s\p{Cc}\p{Cf}]/gu, '').length === 0
}

/** 提示词最长多少字符（OpenAI 图像接口的上限），超了 BFF 直接 400。 */
export const QUEUE_PROMPT_MAX_CHARS = 32_000

/**
 * POST /v1/queue/{provider}/{model}/submit
 *
 * payload 字段贴近 OpenAI Images / Gemini generateContent 的请求体子集；
 * BFF 不做参数转译，原样转发给上游（差异层在 web 客户端处理）。
 */
export interface SubmitRequest {
  prompt: string
  /** 仅请求需要的网关添加防改写指令；直连始终使用原文，不把此字段发给供应商。 */
  no_rewrite?: boolean
  /**
   * 画布产物先停在队列里（`candidate`），不进作品。
   * 入选留在画布上之后，服务端把它改成 `canvas` 并归档进作品；客户端不能直接提交 `canvas`。
   */
  output_retention?: 'candidate' | 'canvas'
  size?: string
  /**
   * OpenAI 协议层面是 'auto' | 'low' | 'medium' | 'high'；这里放宽为 string
   * 避免对 Elysia schema 编译器加 Union 验证压力 + 透传给上游本来就不做翻译。
   */
  quality?: string
  /** OpenAI Images 使用的输出格式。2.6 另接受 gif / svg。 */
  output_format?: string
  /** GIF 帧数。只对 output_format=gif 有意义，2–16。 */
  frame_count?: number
  /** GIF 每帧毫秒。只对 output_format=gif 有意义。 */
  frame_duration_ms?: number
  /**
   * 直连不可用时服务端收口的记录。不发给上游。前端按 kind 显示一句降级提示。
   */
  image26_degrade?: {
    kind: Image26DegradeKind
    fields: readonly Image26DegradeField[]
  }
  /** OpenAI Images 使用的输出压缩率（0-100）。 */
  output_compression?: number
  /** OpenAI Images 使用的内容审核级别；缺省使用 DEFAULT_IMAGE_MODERATION。 */
  moderation?: string
  /** Gemini imageConfig 使用的宽高比。 */
  aspect_ratio?: string
  /** Gemini imageConfig 使用的图片尺寸档位。 */
  image_size?: string
  /** Gemini thinkingConfig 使用的思考级别。 */
  thinking_level?: string
  n?: number
  /** Reference image data URLs submitted by queue clients. */
  input_images?: string[]
  /**
   * OpenAI mask edit data URL. Only the server's persisted representation uses an object ref.
   */
  mask?: string
  /** 视频任务参数。只有 media='video' 的模型接受它，图片模型带上则 400。 */
  video?: VideoRequest
  /** 额外原样转发给上游的请求体字段（如 OpenAI 的 response_format 等） */
  extra?: Record<string, unknown>
  /**
   * 客户端生成的幂等键。前端 submitTask 时为每个任务分配 UUID 并持久化到
   * IndexedDB；提交期间页面刷新后重提时带相同 ID，BFF 用它去重 → 返回已有
   * request_id，避免重复消耗上游配额。
   */
  client_request_id?: string
  /**
   * 浏览器持久化的设备 ID（localStorage UUID）。BFF 用于按设备每日配额计数。
   * 前端 submitTask 时统一带；缺失或格式异常时 BFF 返 400（Elysia schema 层
   * 运行时强制必填）。TS 层先标可选避免一次性 break 所有现存 callsite，下游
   * task 把 BFF/web 全部传上 device_id 后可考虑切到必填。
   */
  device_id?: string
}

/** 源片引用。submit 校验完归属后落库，客户端既不发也读不到它。 */
export type PersistedVideoRequest = VideoRequest & { source_video?: StoredImageRef }

/** Facts captured when a queue task's prompt is shaped; omitted on legacy tasks. */
export interface PromptShapingFacts {
  readonly original_prompt: string
  readonly provider: QueueProvider
  readonly model: string
  readonly size?: string
  readonly no_rewrite?: boolean
  readonly ratio_via_prompt?: boolean
}

/** BFF-only database representation after input pixel bytes move to object storage. */
export type PersistedSubmitRequest = Omit<SubmitRequest, 'input_images' | 'mask' | 'video'> & {
  /** Server-only CLI contract: premium GPT parameters must never fall back to a basic route. */
  strict_image_request?: true
  /** 服务端按请求里有没有选区单方面设置；不接受模型或客户端决定是否保护选区外像素。 */
  preserve_outside_mask?: true
  masked_original_size?: { width: number; height: number }
  /**
   * 选区只占大图一小块时，送上游的是围着选区截下的这一块（原图坐标）；落库的仍是整张原图与
   * 选区，交付时把生成结果贴回这个位置再合成。没有这一项就是整图送上游。
   */
  masked_crop?: { left: number; top: number; width: number; height: number }
  input_images?: StoredImageRef[]
  mask?: StoredImageRef
  video?: PersistedVideoRequest
  /** Server-side shaping facts for reconstructing the original prompt and wire variants. */
  prompt_shaping?: PromptShapingFacts
}

export interface SubmitResponse {
  request_id: string
  status: 'queued'
  submitted_at: number
}

/**
 * status='completed' 时直接内联到 StatusResponse 的结果元信息子集。让前端在
 * poll 拿到完成状态的同一次响应里就拿到 images 列表，省一次 `GET /requests/{id}`。
 * 与 ResultResponse 同名字段含义一致。
 */
export interface StatusResultMeta {
  images: ResultImageMeta[]
  actual_params?: { size?: string; quality?: string; output_format?: string }
  raw_image_urls?: string[]
  /** 同 {@link ResultResponse.partial_failure} */
  partial_failure?: PartialImageFailure
  /** 直连不可用时的降级类别。前端按它显示一句提示。 */
  degrade_notice?: Image26DegradeKind
}

export interface StatusResponse {
  request_id: string
  status: TaskStatus
  /** Human-facing progress within queued/in_progress. Older BFFs omit it. */
  phase?: TaskProgressPhase
  submitted_at: number
  started_at?: number
  completed_at?: number
  /** 失败时携带；其它状态 undefined */
  error?: { message: string; type: TaskErrorType }
  /** completed 时由 BFF 填入，避免前端二次 GET /result 拿元信息 */
  result?: StatusResultMeta
}

/**
 * 单条输出的元信息（不含字节）。名字沿用 ResultImageMeta 保持协议兼容，实际已泛化到
 * 视频输出 — mime 可以是 image/* 或 video/mp4。
 *
 * 字节通过 `GET /v1/queue/requests/{id}/image/{index}` 单独拿，避免在 JSON
 * 里塞 base64 走 cf tunnel 下行——base64 比原生 PNG/WebP 大 33%，且文本不便
 * gzip 高效压缩。
 */
export interface ResultImageMeta {
  index: number
  mime: string
  /** 仅供本次取图，短时签名不可持久化、上报或作为上游原始地址展示。 */
  direct?: { url: string; bytes: number }
  /** 已归档的 WebP 小图，仅供等待原件期间展示，签名与 direct 同寿命。 */
  preview?: { url: string; bytes: number }
  /** OpenAI revised_prompt 或 Gemini text part；可空 */
  revised_prompt?: string
  /** 像素尺寸（OpenAI 不一定返；Gemini 通过 BFF 自己解析） */
  width?: number
  height?: number
  /** 视频输出的时长，图片输出没有这个字段。 */
  duration_seconds?: number
}

/**
 * GET /v1/queue/requests/{id}
 *
 * - completed: 返回 images 元信息列表 + actual_params + raw_image_urls；
 *   像素字节请通过 `GET /v1/queue/requests/{id}/image/{index}` 拉取
 * - failed: error 字段填
 * - 其它状态: 425 Too Early
 */
export interface ResultResponse {
  request_id: string
  status: TaskStatus
  /** completed 时 BFF 已从原始上游响应中抽出 */
  images?: ResultImageMeta[]
  /** OpenAI 路径上游回填的实际生效参数（size 等） */
  actual_params?: { size?: string; quality?: string; output_format?: string }
  /** OpenAI 的 response_format=url 时上游直接给的 http URL 列表 */
  raw_image_urls?: string[]
  error?: { message: string; type: TaskErrorType }
  /** 一单多张里有几张没出来：任务照样 completed，`images` 是交付的那几张。 */
  partial_failure?: PartialImageFailure
  /** 直连不可用时的降级类别。 */
  degrade_notice?: Image26DegradeKind
}

/**
 * 一单多张、部分出图时记在结果里的缺口。已出的图照常交付，只按交付张数结算，没出的退回；
 * 整单不因为其中几张失败而失败。落在 `tasks.result_payload.partial_failure`，结果接口原样带出。
 */
export interface PartialImageFailure {
  /** 这一单要的张数 */
  requested: number
  /** 没出来的张数 */
  failed: number
  /** 没出来那几张的失败分类（取第一条），界面按它出文案 */
  type: TaskErrorType
}

/**
 * GET /v1/queue/requests/{id}/image/{index}
 *
 * - completed: 返回原始 image/png|image/webp|image/jpeg 二进制，
 *   Content-Type 来自 BFF 解析；强制 Cache-Control: public, max-age=31536000
 *   （request_id + index 是稳定 key）
 * - failed / cancelled / queued / in_progress: 404
 *
 * 这是一条纯字节响应，不走 JSON envelope。
 */

/** PUT /v1/queue/requests/{id}/cancel */
export interface CancelResponse {
  request_id: string
  status: TaskStatus
}

/**
 * 队列层各时间常量集中地。BFF / web 都引用同一份；之前散在各文件里靠注释
 * 维系跨层不变量（如「前端 POLL_MAX > BFF 上游 timeout > BFF SHUTDOWN >
 * 进程管理器 kill timeout」）—— 注释稍不留神就跟代码漂移。集中后任意改一个值
 * 都能就近看见相邻常量的关系。
 *
 * 不变量：
 *   POLL_MAX_MS  >  UPSTREAM_HARD_TIMEOUT_MS  >  SHUTDOWN_DRAIN_TIMEOUT_MS
 *   SHUTDOWN_DRAIN_TIMEOUT_MS + SHUTDOWN_ABORT_SETTLE_MS  <  进程管理器给 SIGTERM 的 graceful 期限
 *   （Docker `stop_grace_period` / systemd `TimeoutStopSec` / pm2 `kill_timeout`
 *    任一，至少要给 60s 才能让进程顺利 drain 55s 后自己退出）
 *   STALE_IN_PROGRESS_MS  >  UPSTREAM_HARD_TIMEOUT_MS
 */
export const QUEUE_TIMEOUTS = {
  /** 前端单任务 poll 上限：30 min。需 > 上游硬超时，否则上游正常返回时前端已放弃。 */
  POLL_MAX_MS: 30 * 60 * 1000,
  /** poll 退避梯度，attempt index 取 min(idx, len-1)。 */
  POLL_BACKOFF_MS: [500, 1000, 2000, 3000, 5000] as readonly number[],
  /** 连续 5 次 5xx/网络错误才放弃 poll（容忍 BFF 重启、cf tunnel 抖动）。 */
  POLL_MAX_CONSECUTIVE_FAILURES: 5,
  /** BFF 单次上游 fetch 硬超时：15 min（AbortController）。gpt-image-2 系列在慢链路
   *  下偶尔会跑 4-5min；留 15min 给极端长尾。需 < POLL_MAX_MS（30min）。 */
  UPSTREAM_HARD_TIMEOUT_MS: 15 * 60 * 1000,
  /** SIGTERM 后等 inflight drain 的默认上限；worker 可用 WORKER_DRAIN_TIMEOUT_MS 覆盖。 */
  SHUTDOWN_DRAIN_TIMEOUT_MS: 55 * 1000,
  /** drain 超时 abort 之后，等各 runner 从 fetch 里退出来再统一回收的窗口。 */
  SHUTDOWN_ABORT_SETTLE_MS: 5 * 1000,
  /**
   * in_progress 超过这个时长即视为无主：任何还活着的 runner 都会先撞上自己的
   * UPSTREAM_HARD_TIMEOUT_MS 写终态，所以更老的行只可能是 SIGKILL 遗留。
   * 前提是单 worker 进程；要跑多副本得改成 row lease（locked_by + heartbeat_at）。
   */
  STALE_IN_PROGRESS_MS: 16 * 60 * 1000,
  /** 进入结果确认后，隔这么久再向上游核对一次。 */
  AUTO_RECONCILE_AFTER_MS: 5 * 60 * 1000,
  /** 结果确认超过这么久仍未结束，通知运维，卡片改口说可以先重新生成。 */
  RECONCILE_ALERT_AFTER_MS: 30 * 60 * 1000,
  /** worker 扫描无主 in_progress 的间隔。 */
  STALE_SCAN_INTERVAL_MS: 5 * 60 * 1000,
  /** 后台清理过期任务的轮询间隔。 */
  PURGE_INTERVAL_MS: 6 * 60 * 60 * 1000,
  /** 已完成/失败/取消任务保留时长，超过即删。 */
  TASK_RETENTION_MS: 30 * 24 * 60 * 60 * 1000,
} as const

/**
 * Bun HTTP server 的 `idleTimeout`（秒）。BFF (:37377) 与 admin (:37378) 共用。
 *
 * 不变量：**源站的空闲超时必须大于它前面每一层反代的 keep-alive 空闲超时**。
 * 反代复用连接池里到源站的 TCP 连接；连接被源站先关掉时，反代仍会挑中它往上写
 * 请求，然后拿到 `use of closed network connection` —— 对用户就是「空闲一阵之后
 * 第一发请求偶发 502、重试就好」（2026-08-10 线上 submit 502 即此）。
 *
 * 不写这个值时生效的是 Elysia Bun adapter 的默认 30s（不是 Bun 自己的 10s，
 * adapter 已经覆盖过一次），跟本仓库 tunnel 配置里 cloudflared 显式写的
 * `keepAliveTimeout` 30s 撞平，两端同时到期就是最坏情况。取 Bun 允许的上限
 * 255s，压过所有反代默认值（cloudflared 默认 1m30s），不必再跟机器本地的
 * tunnel 配置对表。
 */
export const SERVER_IDLE_TIMEOUT_SEC = 255

/**
 * 单设备单日最大生图张数。计数粒度是输出图数 n（n=4 的 submit 扣 4 张）。
 * 北京时间 8 点 / UTC 0 点重置。生成都经 BFF，按这次提交的张数计数。
 */
export const DAILY_QUOTA_LIMIT = 80

/** Channel 配置里新增 queue 类型时的客户端可见字段。 */
export interface QueueChannelView {
  id: string
  kind: 'openai-queue' | 'gemini-queue'
  label: string
  /** BFF base URL（cf tunnel 域名），客户端 fetch 用 */
  bffBaseUrl: string
  /** 上游 provider（决定 BFF 把请求转给上游哪个端点） */
  provider: QueueProvider
  /** 可选模型列表 */
  models: Array<{ id: string; label: string }>
  defaultModel: string
}

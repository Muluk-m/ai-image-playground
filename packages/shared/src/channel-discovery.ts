import type {
  PublishedImageCapabilities,
  PublishedModelCapabilities,
} from './model-catalog/publish'

/**
 * BFF channel 发现协议（BFF → web）。
 *
 * BFF 启动时读 `apps/bff/channels.json`，把每条 channel sanitize 后通过
 * `GET /api/channels` 暴露给前端 — 不返回 baseUrl / auth / allowedPaths
 * 这类只属于 BFF 内部的字段。前端拿到 DiscoveredChannel[] 后驱动 UI 渲染
 * 与 dispatch 走队列路径。
 */

/** Channel 在前端 UI / dispatch 层面的归类。决定走 OpenAI 兼容协议还是 Gemini 协议。 */
export type ChannelKind = 'openai-queue' | 'gemini-queue'

/**
 * 模型的能力/参数支持声明 — 前端据此显隐输入图入口、遮罩按钮、质量控件。
 * 'edit' = 支持参考图（图生图）；'mask' = 支持遮罩编辑；'quality' = 支持 quality 参数；
 * 'size' = 上游真的认 size 请求参数（缺失时前端改用「把画幅比例写进 prompt」的兜底，
 * 因为 Codex 系图像后端会静默丢掉 size，见 openai/codex#28723）。
 * 'n' = 上游认 OpenAI 风格的多图参数 n：声明后前端把多图合并为一条任务、一次 submit
 * 携带归一化后的 n（BFF quota 按 n 计张）；未声明时前端保持逐条 fan-out（n 条任务、
 * 每条 n=1）。是否走原生 n 只看此 membership，禁止按 provider / 模型名推断。
 * 'moderation' = 上游认 OpenAI 的 moderation 参数；未声明时 BFF 会剥掉再发上游
 * （Grok 网关收到它直接 403，报文长得像内容被拦，实际只是不认这个字段）。
 * 'duration' / 'aspect_ratio' / 'resolution' / 'first_frame' / 'last_frame' = 视频模型的参数支持，
 * 具体档位见 video-presets 的 VIDEO_MODEL_SUPPORT。
 * 数组里没有 = 不支持（UI 收起对应控件）。渠道清单还没到时按未知处理，不猜。
 */
// 单一事实来源 — BFF 的 channels.json 校验器直接读这条 tuple。之前 BFF 侧另抄了一份运行时
// 白名单，加 'size' 时漏改那份 → initChannels 抛「invalid capability」退出、launchd 反复
// 重启拉起服务，所以能力 token 只允许在这里增删，禁止再复制一份。
export const CHANNEL_CAPABILITIES = [
  'generate',
  'edit',
  'mask',
  'quality',
  'size',
  'n',
  'moderation',
  'duration',
  'aspect_ratio',
  'resolution',
  'first_frame',
  'last_frame',
  /**
   * 该渠道的后端接得住参考图（全能参考）。能力本身看视频矩阵；这个 token 只是开关：
   * 后端上线在前、运营在 channels.json 加它在后，前端才出参考图入口——旧后端会把参考图静默丢掉。
   */
  'reference_images',
  /**
   * 该渠道的后端接得住预设声音。能力本身看视频矩阵；这个 token 只是开关，
   * 旧后端会把声音静默丢掉。
   */
  'voices',
  /**
   * 该渠道的后端接得住片中关键帧。能力本身看视频矩阵；这个 token 只是开关，
   * 旧后端会把关键帧静默丢掉。
   */
  'keyframes',
] as const
export type ChannelCapability = (typeof CHANNEL_CAPABILITIES)[number]

/** 模型产出的媒介类型。缺省 image — 存量 channel 配置不写这个字段。 */
export type ChannelMedia = 'image' | 'video'

/**
 * 模型标签 token。选择器只把 'latest' 显示成名字旁一枚很小的「New」，其余 token 不再显示：
 * 快慢与画质改由分组（`tier`）和耗时表达，不在名字后面挂说明文字。其余 token 仍然合法，
 * 只为兼容已有的运营配置（未知 token 会让渠道配置加载失败）。
 */
export const MODEL_BADGES = ['recommended', 'latest', 'quality', 'fast', 'value'] as const
export type ModelBadge = (typeof MODEL_BADGES)[number]

/**
 * 模型选择器的分组：'fast' 排在「快速」组，'quality' 排在「高质量」组，组内按 etaSeconds 从快到慢。
 * 不写的模型排在分组之后，不带组头。
 */
export const MODEL_TIERS = ['fast', 'quality'] as const
export type ModelTier = (typeof MODEL_TIERS)[number]

/**
 * 模型自带的品牌图标。不写时前端按模型 id 前缀给厂商图标（OpenAI / Gemini / Grok…）；写了就用
 * `apps/web/public/model-logos/<token>.svg`。只登记有官方来源的图标，来源写在资源文件旁的说明里。
 */
export const MODEL_LOGOS = ['nano-banana'] as const
export type ModelLogoId = (typeof MODEL_LOGOS)[number]

/** `etaSeconds` 的合法取值：1–3600 的整数。BFF 加载渠道配置和前端展示都按这一条判断。 */
export function isModelEtaSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3600
}

export interface ChannelModel {
  id: string
  label: string
  capabilities: ChannelCapability[]
  media?: ChannelMedia
  /** 标签 token；选择器只显示 'latest'（一枚「New」）。 */
  badges?: ModelBadge[]
  /** 选择器分组（快速 / 高质量）；缺省不分组。 */
  tier?: ModelTier
  /**
   * 典型单张耗时（秒，实测中位数的量级），选择器显示成「约 N 秒 / 分钟」；只是提示，不参与超时。
   * 按用户实际等待算：提交到卡片出图，含上游生成之后的结果确认（入库、出预览）、轮询和取图。
   */
  etaSeconds?: number
  /**
   * 耗时随档位变化时的上界（秒，同样 1–3600 整数，且大于 etaSeconds）。写了就显示成「约 N–M 秒」，
   * 比如 Grok 低档约 40 秒、高档（2K）约 100 秒；只是提示，不参与超时。
   */
  etaMaxSeconds?: number
  /** 选择器、任务卡等处显示的模型图标；缺省按 id 前缀取厂商图标。 */
  logo?: ModelLogoId
  /**
   * 模型在清单里，但当前直连不可用。选择器照样显示，提交会被拒绝，不能静默换成别的模型。
   */
  unavailable?: boolean
  /**
   * 模型仍列出，但当前直连不可用。2.6 的高档、动图提交会落到 sub2api 能出的静态 1K medium。
   * 选择器仍显示原档。只增不删：旧前端忽略它。
   */
  degraded?: boolean
  /**
   * Gemini 协议模型认的分辨率档位（`GEMINI_IMAGE_SIZES` 的子集，按实测填）。写了面板就只列这几档，
   * BFF 把绕过面板的其它档位换成最近一档再发；不写按共享档位全列、原样透传。
   */
  imageSizes?: import('./image-parameters').GeminiImageSize[]
  /**
   * 模型家族，来自能力目录（ADR 0027）。只有目录里登记过的图片模型才有；用来取代按 id 前缀猜厂商。
   * 只增不删：旧前端忽略它。
   */
  family?: PublishedModelCapabilities['family']
  /** 成本分层展示标签（draft / standard / flagship），仅用于界面引导，不参与计价与结算。 */
  costTier?: PublishedModelCapabilities['costTier']
  /**
   * 图片能力：档位与实测像素、各界面的比例、张数、参考图、质量、预估耗时。来自能力目录，
   * 目录里没有的模型不带这个字段，前端按「能力未知」处理。`capabilities` 仍是现行判定依据。
   */
  image?: PublishedImageCapabilities
}

/**
 * 跟 BFF / 上游同名透传的请求侧默认值。前端在没有用户覆盖时按这里取。
 * 字段全可选 — channel 不显式设时按 BFF 默认或 OpenAI/Gemini 协议默认走。
 */
export interface ChannelDefaults {
  /** OpenAI 路径下走 `/v1/images` 还是 `/v1/responses`。 */
  apiMode?: 'images' | 'responses'
  /** 是否启用 codex CLI 兼容行为（部分 OpenAI 兼容代理网关需要这个 prompt 前缀）。 */
  codexCli?: boolean
  /** 单任务超时秒数（前端 poll 上限的提示，不强制）。 */
  timeout?: number
  /** Gemini 路径下是否要求 response_format=b64_json（某些代理需要）。 */
  responseFormatB64Json?: boolean
  /** 直连 channel 的上游提供 sub2api 风格的异步图片任务端点。 */
  asyncTasks?: boolean
}

/**
 * `/api/channels` 单条 channel 响应。**故意不含** baseUrl / auth / allowedPaths：
 * 这三者是 BFF 私有 — 前端永远不需要知道上游真实地址或密钥引用。
 */
export interface DiscoveredChannel {
  id: string
  kind: ChannelKind
  label: string
  models: ChannelModel[]
  defaults: ChannelDefaults
}

/** `GET /api/channels` 响应体。 */
export interface ChannelDiscoveryResponse {
  channels: DiscoveredChannel[]
}

/**
 * 产品分析（PostHog）的事件目录与通用约定，规范见 docs/analytics/tracking-plan.md。
 *
 * - 事件名一律 snake_case 的 `对象_动作（过去式）`，例如 `generation_submitted`。
 * - 结果类事件（生成成功/失败、扣费、下单、付款）只在服务端发，前端只发意图与浏览类事件。
 * - 不上报提示词、对话正文、图片或视频地址、邮箱、用户名、昵称这类内容或个人信息。
 *
 * 目录同时是 PostHog 里事件定义描述的来源，新增事件先在这里登记再接代码。
 */

export type AnalyticsEventSource = 'web' | 'server'

export interface AnalyticsEventDefinition {
  readonly source: AnalyticsEventSource
  readonly description: string
}

export const ANALYTICS_EVENTS = {
  user_signed_up: {
    source: 'server',
    description:
      '注册成功（邮箱密码或 OAuth 首次登录建号）。属性：method、oauth_provider、has_referral',
  },
  user_logged_in: {
    source: 'server',
    description: '已有账号登录成功。属性：method、oauth_provider',
  },
  generation_submitted: {
    source: 'server',
    description:
      '生成任务已创建并完成积分预扣。属性：task_id、model、media_type、entry、is_agent、input_image_count、output_count、credits_reserved',
  },
  generation_completed: {
    source: 'server',
    description:
      '生成任务成功结束。属性：task_id、model、media_type、is_agent、duration_ms、queue_ms、run_ms、output_count、credits_charged',
  },
  generation_failed: {
    source: 'server',
    description:
      '生成任务失败结束。属性：task_id、model、media_type、is_agent、error_type、upstream_status、duration_ms',
  },
  generation_cancelled: {
    source: 'server',
    description: '生成任务被取消。属性：task_id、is_agent、cancel_reason',
  },
  agent_message_sent: {
    source: 'server',
    description:
      '用户在对话式 Agent 里发出一条消息并被受理。属性：conversation_id、surface、experience、mode、reference_count、has_canvas、text_length_bucket、outcome',
  },
  order_created: {
    source: 'server',
    description:
      '创建订单（订阅或充值），进入付款页。属性：order_id、order_kind、plan_id、period_months、amount_cents',
  },
  order_payment_claimed: {
    source: 'server',
    description: '用户点了「我已付款」，订单进入人工核款。属性：order_id、order_kind、amount_cents',
  },
  order_paid: {
    source: 'server',
    description:
      '运营核款确认，订单完成（付款成功）。属性：order_id、order_kind、plan_id、period_months、amount_cents、subscription_action',
  },
  pricing_viewed: {
    source: 'web',
    description: '看到定价（定价页或定价弹层）。属性：surface（page / sheet）',
  },
  login_prompt_shown: {
    source: 'web',
    description: '弹出登录框。属性：reason（gated-action / session-expired 等）',
  },
} as const satisfies Record<string, AnalyticsEventDefinition>

export type AnalyticsEventName = keyof typeof ANALYTICS_EVENTS

/** 属性值只允许标量：不收对象或数组，避免把整段请求、提示词或结果意外塞进去。 */
export type AnalyticsPropertyValue = string | number | boolean | null
export type AnalyticsProperties = Readonly<Record<string, AnalyticsPropertyValue | undefined>>

/** `/api/capabilities` 下发给前端的分析配置；没配项目 key 或运营开关关着时不下发。 */
export interface AnalyticsClientConfig {
  /** PostHog 项目的公开 key（phc_ 开头），本来就会出现在前端。 */
  readonly projectKey: string
  /** 采集地址，例如 https://us.i.posthog.com。 */
  readonly host: string
  /** 部署名（prod / test），作为每个事件的 `environment` 属性。 */
  readonly environment: string
  /** 是否开启会话录屏（另有运营开关，默认关）。 */
  readonly sessionReplay: boolean
}

const PROJECT_KEY = /^phc_[A-Za-z0-9]{20,80}$/

export function isAnalyticsProjectKey(value: string): boolean {
  return PROJECT_KEY.test(value)
}

/** 解析采集地址：只认 https 的 origin（不带路径、查询和片段）。 */
export function normalizeAnalyticsHost(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null
  if (url.search || url.hash) return null
  if (url.pathname !== '/' && url.pathname !== '') return null
  return url.origin
}

export function parseAnalyticsClientConfig(input: unknown): AnalyticsClientConfig | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  if (typeof record.projectKey !== 'string' || !isAnalyticsProjectKey(record.projectKey))
    return null
  if (typeof record.host !== 'string') return null
  const host = normalizeAnalyticsHost(record.host)
  if (!host) return null
  if (typeof record.environment !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(record.environment))
    return null
  return {
    projectKey: record.projectKey,
    host,
    environment: record.environment,
    sessionReplay: record.sessionReplay === true,
  }
}

/**
 * 上报地址时只保留这些查询参数（投放归因用），其余一律丢掉：登录回跳、邀请码、OAuth code 都可能在里面。
 * 不留 `ref`：站内 `?ref=` 是邀请码，能用来绑定推荐关系；是否带邀请由服务端 `has_referral` 表达。
 */
const KEPT_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
])

/** 去掉地址里的片段和非归因查询参数；解析不了的值原样丢弃成 null。 */
export function sanitizeAnalyticsUrl(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  const kept = new URLSearchParams()
  for (const [key, value] of url.searchParams) {
    if (KEPT_QUERY_PARAMS.has(key.toLowerCase())) kept.append(key, value)
  }
  const search = kept.toString()
  return `${url.origin}${url.pathname}${search ? `?${search}` : ''}`
}

/** 长度只按档报，不报原文。 */
export function analyticsLengthBucket(length: number): string {
  if (!Number.isFinite(length) || length <= 0) return '0'
  if (length <= 20) return '1-20'
  if (length <= 100) return '21-100'
  if (length <= 500) return '101-500'
  if (length <= 2000) return '501-2000'
  return '2000+'
}

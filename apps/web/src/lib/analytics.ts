import {
  ANALYTICS_EVENTS,
  type AnalyticsClientConfig,
  type AnalyticsEventName,
  type AnalyticsProperties,
  sanitizeAnalyticsUrl,
} from '@image-playground/shared'
import type { PostHog, PostHogConfig } from 'posthog-js'
import { isStandaloneDisplayMode } from './pwaInstall'

/**
 * 前端产品分析（PostHog，规范见 docs/analytics/tracking-plan.md）。
 *
 * - BFF 没下发配置（部署没配 key 或 `analytics:product` 关着）时什么都不加载，所有调用是空操作。
 * - 浏览器开了「请勿追踪」或全局隐私控制（GPC）时同样不加载。
 * - SDK 按需动态加载，不进首屏分片；加载前的调用先排队，最多排 50 条。
 * - 关掉 autocapture、热图、问卷、实验与功能开关；只发页面浏览/离开和目录里登记的前端事件。
 * - 地址里只保留 utm_* 与 ref 查询参数，去掉片段，避免带出登录回跳、邀请码或 OAuth code。
 */

type WebEventName = {
  [Key in AnalyticsEventName]: (typeof ANALYTICS_EVENTS)[Key]['source'] extends 'web' ? Key : never
}[AnalyticsEventName]

type Pending = (client: PostHog) => void

const MAX_PENDING = 50
const URL_PROPERTIES = [
  '$current_url',
  '$referrer',
  '$initial_current_url',
  '$initial_referrer',
  '$session_entry_url',
  '$session_entry_referrer',
] as const

/** posthog-js 会把首访与会话入口 URL 放进这些嵌套对象，一样要清洗（OAuth 回跳的 code、邀请码等）。 */
const NESTED_PROPERTY_BAGS = ['$set', '$set_once'] as const

let client: PostHog | null = null
let state: 'idle' | 'loading' | 'ready' | 'off' = 'idle'
let pending: Pending[] = []

export function privacySignalsOptOut(
  nav: (Navigator & { globalPrivacyControl?: boolean }) | undefined = typeof navigator ===
  'undefined'
    ? undefined
    : navigator,
  win: (Window & { doNotTrack?: string | null }) | undefined = typeof window === 'undefined'
    ? undefined
    : window,
): boolean {
  if (!nav) return true
  const dnt = nav.doNotTrack ?? win?.doNotTrack ?? null
  if (dnt === '1' || dnt === 'yes') return true
  return nav.globalPrivacyControl === true
}

/** 去掉事件里地址类属性的查询参数与片段。返回 null 表示整条丢弃。 */
export function sanitizeCapturedProperties(
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const out = sanitizeUrlProperties(properties)
  for (const bag of NESTED_PROPERTY_BAGS) {
    const nested = out[bag]
    if (nested && typeof nested === 'object' && !Array.isArray(nested))
      out[bag] = sanitizeUrlProperties(nested as Record<string, unknown>)
  }
  return out
}

function sanitizeUrlProperties(properties: Record<string, unknown>): Record<string, unknown> {
  const out = { ...properties }
  for (const key of URL_PROPERTIES) {
    const value = out[key]
    if (typeof value !== 'string' || value === '$direct') continue
    out[key] = sanitizeAnalyticsUrl(value) ?? undefined
  }
  return out
}

function uiHost(apiHost: string): string | undefined {
  if (apiHost === 'https://us.i.posthog.com') return 'https://us.posthog.com'
  if (apiHost === 'https://eu.i.posthog.com') return 'https://eu.posthog.com'
  return undefined
}

export function posthogOptions(config: AnalyticsClientConfig): Partial<PostHogConfig> {
  const host = uiHost(config.host)
  return {
    api_host: config.host,
    ...(host ? { ui_host: host } : {}),
    person_profiles: 'identified_only',
    capture_pageview: 'history_change',
    capture_pageleave: true,
    autocapture: false,
    rageclick: false,
    capture_heatmaps: false,
    capture_dead_clicks: false,
    capture_exceptions: false,
    capture_performance: false,
    disable_surveys: true,
    disable_product_tours: true,
    disable_conversations: true,
    disable_web_experiments: true,
    advanced_disable_flags: true,
    respect_dnt: true,
    mask_personal_data_properties: true,
    disable_session_recording: !config.sessionReplay,
    session_recording: {
      maskAllInputs: true,
      // 页面上所有文字一律打码：已发送的提示词、Agent 对话、项目名都是用户内容，逐个标注必有遗漏。
      // 录屏只用来看交互路径与卡点，不需要看清文字；用户的图、视频和画布整块遮住。
      maskTextSelector: '*',
      blockSelector: 'img, video, canvas, picture, [data-ph-block]',
    },
    before_send: (event) => {
      if (!event) return null
      return { ...event, properties: sanitizeCapturedProperties(event.properties) }
    },
  }
}

function run(job: Pending): void {
  if (state === 'off') return
  if (client) {
    try {
      job(client)
    } catch {
      // 分析失败不影响页面。
    }
    return
  }
  if (pending.length >= MAX_PENDING) pending.shift()
  pending.push(job)
}

/**
 * 按 BFF 下发的配置启动。只在启动时调一次；没有配置或用户关了追踪时永久关闭本次页面的上报。
 */
export function startAnalytics(
  config: AnalyticsClientConfig | null,
  load: () => Promise<{ default: PostHog }> = () => import('posthog-js'),
): Promise<void> {
  if (state !== 'idle') return Promise.resolve()
  if (!config || privacySignalsOptOut()) {
    state = 'off'
    pending = []
    return Promise.resolve()
  }
  state = 'loading'
  return load()
    .then(({ default: posthog }) => {
      posthog.init(config.projectKey, posthogOptions(config))
      posthog.register({
        environment: config.environment,
        app_version: __APP_VERSION__,
        platform: isStandaloneDisplayMode() ? 'pwa' : 'web',
        event_source: 'web',
      })
      client = posthog
      state = 'ready'
      const queued = pending
      pending = []
      for (const job of queued) run(job)
    })
    .catch(() => {
      state = 'off'
      pending = []
    })
}

export function trackEvent(event: WebEventName, properties?: AnalyticsProperties): void {
  run((posthog) => posthog.capture(event, properties ? { ...properties } : undefined))
}

/** 登录态确定后调用：distinct_id 用内部用户 id，不传邮箱或用户名。 */
export function identifyAnalyticsUser(userId: string): void {
  run((posthog) => {
    if (posthog.get_distinct_id() !== userId) posthog.identify(userId)
  })
}

/** 退出登录时调用，下一位用户从新的匿名 id 开始。 */
export function resetAnalytics(): void {
  run((posthog) => posthog.reset())
}

export function _resetAnalyticsForTesting(): void {
  client = null
  state = 'idle'
  pending = []
}

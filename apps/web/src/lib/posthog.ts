import {
  type AnalyticsEvent,
  analyticsProperties,
  type ClientPostHogConfig,
} from '@image-playground/shared'
import type { CaptureResult, PostHog } from 'posthog-js'
import { BUILD_META_NAME } from '../boot/constants'
import { getDeviceId } from './deviceId'
import { bffBaseUrl } from './runtimeConfig'

interface PendingException {
  error: unknown
  properties?: Record<string, unknown>
}

export interface PostHogUserIdentity {
  id: string
}

type PendingResetMode = false | 'always' | 'if_identified'

const MAX_PENDING_EXCEPTIONS = 20
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const SENSITIVE_QUERY_KEYS = new Set([
  'reset_token',
  'ref',
  'token',
  'code',
  'apikey',
  'api_key',
  'settings',
  'secret',
  'password',
  'key',
])
const URL_PROPERTY_KEYS = [
  '$current_url',
  '$referrer',
  '$initial_current_url',
  '$initial_referrer',
  '$session_entry_url',
  '$session_entry_referrer',
  'navigationURL',
] as const

let client: PostHog | null = null
let initStarted = false
let disabled = false
let identifiedUserId: string | null = null
let pendingUser: PostHogUserIdentity | null = null
let pendingReset: PendingResetMode = false
const pendingExceptions: PendingException[] = []
const pendingEvents: AnalyticsEvent<'web'>[] = []
let common: Record<string, string | number> | undefined

function shouldSkipPostHog(): boolean {
  if (typeof window === 'undefined') return true
  if (LOCAL_HOSTS.has(window.location.hostname)) return true
  if (
    navigator.doNotTrack === '1' ||
    (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl
  )
    return true
  if (typeof navigator !== 'undefined' && /HeadlessChrome\//.test(navigator.userAgent)) return true
  return false
}

/** 地址栏带重置令牌、OAuth code 或旧版分享密钥时禁止开启回放，防止 rrweb 快照元数据采集原始 URL。 */
export function hasSensitiveQuery(search: string): boolean {
  if (!search || search === '?') return false
  try {
    const params = new URLSearchParams(search)
    for (const key of params.keys()) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) return true
    }
  } catch {
    return true
  }
  return false
}

function currentRelease(): string | undefined {
  if (typeof document === 'undefined') return undefined
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${BUILD_META_NAME}"]`)
  return meta?.content.slice(0, 12) || undefined
}

function routePath(path: string): string {
  return path.replace(/^\/p\/[^/]+/, '/p/:projectId')
}

function sanitizeUrl(value: unknown): unknown {
  if (typeof value !== 'string' || value === '$direct') return value
  try {
    const parsed = new URL(value)
    return parsed.origin + routePath(parsed.pathname)
  } catch {
    return undefined
  }
}

function sanitizeUrlProps(record: Record<string, unknown> | undefined): void {
  if (!record) return
  for (const key of URL_PROPERTY_KEYS) {
    if (key in record) record[key] = sanitizeUrl(record[key])
  }
  for (const key of ['$pathname', '$initial_pathname', '$session_entry_pathname']) {
    if (typeof record[key] === 'string') record[key] = routePath(record[key])
  }
}

export function sanitizePostHogEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event) return null
  const props = event.properties
  if (props && typeof props === 'object') {
    sanitizeUrlProps(props)
    if (common) Object.assign(props, common)
    for (const metric of ['INP', 'LCP', 'CLS', 'FCP']) {
      const detail = props['$web_vitals_' + metric + '_event']
      if (!detail || typeof detail !== 'object') continue
      sanitizeUrlProps(detail)
      if (detail.attribution) delete detail.attribution.url
    }
    if (props.$set && typeof props.$set === 'object') {
      sanitizeUrlProps(props.$set as Record<string, unknown>)
    }
    if (props.$set_once && typeof props.$set_once === 'object') {
      sanitizeUrlProps(props.$set_once as Record<string, unknown>)
    }
  }
  return event
}

function maskRecordedAttribute(name: string, value: string): string {
  if (/^(aria-label|aria-description|title|alt|placeholder|value|data-prompt)$/.test(name))
    return '*'.repeat(value.length)
  if (name === 'style') return value.replace(/url\([^)]*\)/gi, 'none')
  return value
}

function applyIdentify(instance: PostHog, user: PostHogUserIdentity): void {
  if (identifiedUserId === user.id) return
  identifiedUserId = user.id
  try {
    instance.identify(user.id)
  } catch {
    // 观测库异常不能影响业务流程。
  }
}

function applyReset(instance: PostHog, onlyIfIdentified: boolean): void {
  identifiedUserId = null
  try {
    if (onlyIfIdentified && !instance._isIdentified?.()) return
    instance.reset()
    if (common) instance.register(common)
  } catch {
    // 观测库异常不能影响登出流程。
  }
}

function applyException(instance: PostHog, item: PendingException): void {
  try {
    instance.captureException(item.error, item.properties)
  } catch {
    // 观测库异常不能影响业务流程。
  }
}

const RELAY_PROBE_TIMEOUT_MS = 3_000

/**
 * 有的浏览器会按路径拦掉转发地址，整台设备的事件就都丢了；探测到就改回直连。
 * SDK 在拼地址时就定下走哪边，重试也不会换，所以要在初始化前问清楚。
 * 只有请求根本发不出去才算被拦：有任何响应、或只是慢，都照常走转发。偶发断网再试一次排除。
 */
async function relayBlocked(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), RELAY_PROBE_TIMEOUT_MS)
    try {
      await fetch(`${bffBaseUrl()}/api/telemetry/i/v0/e/`, {
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      })
      return false
    } catch {
      if (controller.signal.aborted || !navigator.onLine) return false
    } finally {
      clearTimeout(timer)
    }
  }
  return true
}

/**
 * 在 `/api/capabilities` 返回后按需懒加载 PostHog SDK。
 * 未配置、本机开发或自动化冒烟环境直接关闭并丢弃启动期缓冲，零额外网络与包体积开销。
 */
export function initPostHog(config: Readonly<ClientPostHogConfig> | null | undefined): void {
  if (initStarted) return
  if (!config?.apiKey || !config.apiHost || shouldSkipPostHog()) {
    disabled = true
    pendingUser = null
    pendingReset = false
    pendingExceptions.length = 0
    pendingEvents.length = 0
    return
  }
  initStarted = true
  void Promise.all([import('posthog-js'), relayBlocked()])
    .then(([{ default: posthog }, direct]) => {
      if (disabled) return
      const disableRecording = hasSensitiveQuery(window.location.search)
      const release = currentRelease()
      common = {
        schema_version: 1,
        event_source: 'web',
        device_id: getDeviceId(),
        ...(config.environment ? { environment: config.environment } : {}),
        ...(release ? { app_release: release } : {}),
      }
      posthog.init(config.apiKey, {
        api_host: config.apiHost,
        rewriteRequestPath: (url) => {
          // Only event batches use the first-party relay. Scripts, flags and replay stay on their original hosts.
          if (
            direct ||
            url.origin !== config.apiHost ||
            !['/i/v0/e/', '/e/'].includes(url.pathname)
          )
            return url
          return new URL(
            bffBaseUrl() + '/api/telemetry' + url.pathname + url.search,
            window.location.origin,
          )
        },
        ui_host: 'https://us.posthog.com',
        person_profiles: 'identified_only',
        autocapture: false,
        save_campaign_params: false,
        custom_campaign_params: [],
        mask_all_text: true,
        capture_pageview: 'history_change',
        capture_pageleave: true,
        // 由 errorReporting.ts 统一去重、限流并附带 trace_id 后通过 captureException 上报。
        capture_exceptions: false,
        before_send: sanitizePostHogEvent,
        disable_session_recording: disableRecording,
        session_recording: {
          maskAllInputs: true,
          // 回放默认遮罩全部渲染文本，防止提示词详情、历史记录与 Agent 对话正文进入第三方。
          maskTextSelector: '*',
          blockSelector: 'img, picture, video, canvas, image, [data-ph-block]',
          maskAttributeFn: maskRecordedAttribute,
        },
      })
      posthog.register(common)

      client = posthog
      if (pendingReset) {
        const mode = pendingReset
        pendingReset = false
        applyReset(posthog, mode === 'if_identified')
      }
      if (pendingUser) {
        const user = pendingUser
        pendingUser = null
        applyIdentify(posthog, user)
      }
      for (const event of pendingEvents.splice(0)) trackEvent(event)
      if (pendingExceptions.length > 0) {
        const queued = pendingExceptions.splice(0)
        for (const item of queued) applyException(posthog, item)
      }
    })
    .catch(() => {
      disabled = true
      pendingUser = null
      pendingEvents.length = 0
      pendingReset = false
      pendingExceptions.length = 0
    })
}

export function productAnalyticsEnabled(): boolean {
  return initStarted && !disabled
}

export function trackEvent(input: AnalyticsEvent<'web'>): void {
  // A website CTA can be the action that starts loading capabilities.
  if (disabled) return
  if (!client) {
    if (pendingEvents.length < 50) pendingEvents.push(input)
    return
  }
  try {
    client.capture(input.event, analyticsProperties(input))
  } catch {
    // 统计不可用时仍允许创作和下载。
  }
}

export function capturePostHogException(
  error: unknown,
  properties?: Record<string, unknown>,
): void {
  if (disabled) return
  if (client) {
    applyException(client, { error, properties })
    return
  }
  if (pendingExceptions.length < MAX_PENDING_EXCEPTIONS) {
    pendingExceptions.push({ error, properties })
  }
}

export function identifyPostHogUser(user: PostHogUserIdentity): void {
  if (disabled || !user.id) return
  pendingReset = false
  if (client) {
    applyIdentify(client, user)
    return
  }
  pendingUser = user
}

export function resetPostHogUser(options?: { onlyIfIdentified?: boolean }): void {
  const onlyIfIdentified = options?.onlyIfIdentified === true
  pendingUser = null
  identifiedUserId = null
  pendingEvents.length = 0
  if (!client) {
    if (!disabled && pendingReset !== 'always') {
      pendingReset = onlyIfIdentified ? 'if_identified' : 'always'
    }
    return
  }
  applyReset(client, onlyIfIdentified)
}

/** 仅供测试。 */
export function _resetPostHogForTesting(): void {
  client = null
  initStarted = false
  common = undefined
  pendingEvents.length = 0
  disabled = false
  identifiedUserId = null
  pendingUser = null
  pendingReset = false
  pendingExceptions.length = 0
}

import type {
  ClientPostHogConfig,
  ClientProductEvent,
  ClientProductEvents,
} from '@image-playground/shared'
import type { CaptureResult, PostHog } from 'posthog-js'
import { BUILD_META_NAME } from '../boot/constants'
import { getDeviceId } from './deviceId'

interface PendingException {
  error: unknown
  properties?: Record<string, unknown>
}

export interface PostHogUserIdentity {
  id: string
  username?: string | null
  nickname?: string | null
}

type PendingResetMode = false | 'always' | 'if_identified'

const MAX_PENDING_EXCEPTIONS = 20
const MAX_PENDING_EVENTS = 50
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const SENSITIVE_QUERY_KEYS = new Set([
  'reset_token',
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
] as const

let client: PostHog | null = null
let initStarted = false
let disabled = false
let identifiedUserId: string | null = null
let pendingUser: PostHogUserIdentity | null = null
let pendingReset: PendingResetMode = false
const pendingExceptions: PendingException[] = []
const pendingEvents: { name: string; properties: Record<string, unknown> }[] = []

function shouldSkipPostHog(): boolean {
  if (typeof window === 'undefined') return true
  if (LOCAL_HOSTS.has(window.location.hostname)) return true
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

/** 剥离 URL query string，防止 `?reset_token=` / `?apiKey=` / `?code=` 等凭据外泄。 */
function stripUrlQuery(value: unknown): unknown {
  if (typeof value !== 'string' || !value.includes('?')) return value
  try {
    const parsed = new URL(value)
    return `${parsed.origin}${parsed.pathname}${parsed.hash}`
  } catch {
    return value.split('?')[0]
  }
}

function sanitizeUrlProps(record: Record<string, unknown> | undefined): void {
  if (!record) return
  for (const key of URL_PROPERTY_KEYS) {
    if (key in record) record[key] = stripUrlQuery(record[key])
  }
}

export function sanitizePostHogEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event) return null
  const props = event.properties
  if (props && typeof props === 'object') {
    sanitizeUrlProps(props)
    if (props.$set && typeof props.$set === 'object') {
      sanitizeUrlProps(props.$set as Record<string, unknown>)
    }
    if (props.$set_once && typeof props.$set_once === 'object') {
      sanitizeUrlProps(props.$set_once as Record<string, unknown>)
    }
  }
  return event
}

/** 遮文字管不到属性：提示词会出现在 aria-label、title 里，图片地址会出现在内联样式里。 */
function maskRecordedAttribute(name: string, value: string): string {
  if (/^(aria-label|aria-description|title|alt|placeholder|value|data-prompt)$/.test(name))
    return '*'.repeat(value.length)
  if (name === 'style') return value.replace(/url\([^)]*\)/gi, 'none')
  return value
}

function applyIdentify(instance: PostHog, user: PostHogUserIdentity): void {
  if (identifiedUserId === user.id) return
  identifiedUserId = user.id
  const props: Record<string, string> = {}
  if (user.username) props.username = user.username
  if (user.nickname) props.name = user.nickname
  try {
    instance.identify(user.id, props)
  } catch {
    // 观测库异常不能影响业务流程。
  }
}

function applyReset(instance: PostHog, onlyIfIdentified: boolean): void {
  identifiedUserId = null
  try {
    if (onlyIfIdentified && !instance._isIdentified?.()) return
    instance.reset()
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

function applyEvent(instance: PostHog, name: string, properties: Record<string, unknown>): void {
  try {
    instance.capture(name, properties)
  } catch {
    // 观测库异常不能影响业务流程。
  }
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
  void import('posthog-js')
    .then(({ default: posthog }) => {
      if (disabled) return
      const disableRecording = hasSensitiveQuery(window.location.search)
      posthog.init(config.apiKey, {
        api_host: config.apiHost,
        ui_host: 'https://us.posthog.com',
        person_profiles: 'identified_only',
        autocapture: true,
        // 不在 autocapture 事件里采集元素正文，避免提示词或对话内容进入事件流。
        mask_all_text: true,
        capture_pageview: true,
        capture_pageleave: true,
        // 由 errorReporting.ts 统一去重、限流并附带 trace_id 后通过 captureException 上报。
        capture_exceptions: false,
        before_send: sanitizePostHogEvent,
        disable_session_recording: disableRecording,
        session_recording: {
          maskAllInputs: true,
          // 回放默认遮罩全部渲染文本，防止提示词详情、历史记录与 Agent 对话正文进入第三方。
          maskTextSelector: '*',
          // 参考图、作品和画布是用户内容，只留占位框。
          blockSelector: 'img, picture, video, canvas, image',
          maskAttributeFn: maskRecordedAttribute,
        },
      })
      const superProps: Record<string, string> = {
        device_id: getDeviceId(),
      }
      if (config.environment) superProps.environment = config.environment
      const release = currentRelease()
      if (release) superProps.app_release = release
      posthog.register(superProps)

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
      if (pendingExceptions.length > 0) {
        const queued = pendingExceptions.splice(0)
        for (const item of queued) applyException(posthog, item)
      }
      for (const { name, properties } of pendingEvents.splice(0))
        applyEvent(posthog, name, properties)
    })
    .catch(() => {
      disabled = true
      pendingUser = null
      pendingReset = false
      pendingExceptions.length = 0
      pendingEvents.length = 0
    })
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

/** 上报一条产品事件。事件名与属性只能取自 `@image-playground/shared` 的事件表。 */
export function trackProductEvent<E extends ClientProductEvent>(
  name: E,
  properties: ClientProductEvents[E],
): void {
  if (disabled) return
  if (client) applyEvent(client, name, { ...properties })
  else if (pendingEvents.length < MAX_PENDING_EVENTS)
    pendingEvents.push({ name, properties: { ...properties } })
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
  disabled = false
  identifiedUserId = null
  pendingUser = null
  pendingReset = false
  pendingExceptions.length = 0
  pendingEvents.length = 0
}

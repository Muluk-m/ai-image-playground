import type { ClientPostHogConfig } from '@image-playground/shared'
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
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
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

function shouldSkipPostHog(): boolean {
  if (typeof window === 'undefined') return true
  if (LOCAL_HOSTS.has(window.location.hostname)) return true
  if (typeof navigator !== 'undefined' && /HeadlessChrome\//.test(navigator.userAgent)) return true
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
    return
  }
  initStarted = true
  void import('posthog-js')
    .then(({ default: posthog }) => {
      if (disabled) return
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
        session_recording: {
          maskAllInputs: true,
          // 除原生表单控件外，遮罩提示词/富文本 contenteditable 编辑器及显式标记区域。
          maskTextSelector: '[contenteditable], [contenteditable="true"], [data-ph-mask]',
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
    })
    .catch(() => {
      disabled = true
      pendingUser = null
      pendingReset = false
      pendingExceptions.length = 0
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
}

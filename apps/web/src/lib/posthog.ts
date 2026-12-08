import type { ClientPostHogConfig } from '@image-playground/shared'
import type { PostHog } from 'posthog-js'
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

const MAX_PENDING_EXCEPTIONS = 20
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

let client: PostHog | null = null
let initStarted = false
let disabled = false
let identifiedUserId: string | null = null
let pendingUser: PostHogUserIdentity | null = null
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
        capture_pageview: true,
        capture_pageleave: true,
        // 由 errorReporting.ts 统一去重、限流并附带 trace_id 后通过 captureException 上报。
        capture_exceptions: false,
        session_recording: {
          maskAllInputs: true,
          maskTextSelector: '[data-ph-mask]',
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
  if (client) {
    applyIdentify(client, user)
    return
  }
  pendingUser = user
}

export function resetPostHogUser(): void {
  pendingUser = null
  identifiedUserId = null
  if (!client) return
  try {
    client.reset()
  } catch {
    // 观测库异常不能影响登出流程。
  }
}

/** 仅供测试。 */
export function _resetPostHogForTesting(): void {
  client = null
  initStarted = false
  disabled = false
  identifiedUserId = null
  pendingUser = null
  pendingExceptions.length = 0
}

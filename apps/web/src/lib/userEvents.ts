import {
  parseUserEvent,
  USER_EVENT_TYPES,
  USER_EVENTS_PATH,
  type UserEvent,
  type UserEventType,
} from '@image-playground/shared'
import { bffBaseUrl, getRuntimeConfig } from './runtimeConfig'

type EventListener = (event: UserEvent) => void
type ReconnectListener = () => void

const BROADCAST_CHANNEL_NAME = 'muvloom:user-events'
const LEADER_LOCK_PREFIX = 'muvloom:user-events:'

interface BroadcastPayload {
  readonly userId: string
  readonly kind: 'event' | 'reconnect'
  readonly event?: UserEvent
}

const listenersByType = new Map<UserEventType, Set<EventListener>>()
const reconnectListeners = new Set<ReconnectListener>()

function dispatchEvent(event: UserEvent): void {
  const listeners = listenersByType.get(event.type)
  if (!listeners) return
  for (const listener of [...listeners]) {
    try {
      listener(event)
    } catch {
      // 单个监听失败不能影响其他订阅方
    }
  }
}

function dispatchReconnect(): void {
  for (const listener of [...reconnectListeners]) {
    try {
      listener()
    } catch {
      // best effort
    }
  }
}

/** 订阅指定类型的服务端用户事件。 */
export function subscribeUserEvent<T extends UserEventType>(
  type: T,
  listener: (event: Extract<UserEvent, { type: T }>) => void,
): () => void {
  let group = listenersByType.get(type)
  if (!group) {
    group = new Set()
    listenersByType.set(type, group)
  }
  const wrapped = listener as EventListener
  group.add(wrapped)
  return () => {
    group?.delete(wrapped)
    if (group?.size === 0) listenersByType.delete(type)
  }
}

/** 订阅 SSE 断线重连事件，用于补齐断流期间漏掉的状态变更。 */
export function subscribeUserEventReconnect(listener: ReconnectListener): () => void {
  reconnectListeners.add(listener)
  return () => {
    reconnectListeners.delete(listener)
  }
}

function openEventSource(
  userId: string,
  channel: BroadcastChannel | null,
  syncOnFirstOpen = false,
): () => void {
  const url = `${bffBaseUrl()}${USER_EVENTS_PATH}`
  const source = new EventSource(url, { withCredentials: true })

  let connectedBefore = false
  let hadError = false
  let pendingInitialSync = syncOnFirstOpen

  source.onopen = () => {
    if (connectedBefore || hadError || pendingInitialSync) {
      dispatchReconnect()
      try {
        channel?.postMessage({ userId, kind: 'reconnect' } satisfies BroadcastPayload)
      } catch {
        // BroadcastChannel 在部分隐私模式可能抛错，忽略即可
      }
    }
    connectedBefore = true
    hadError = false
    pendingInitialSync = false
  }

  source.onerror = () => {
    hadError = true
  }

  // 服务端超出单用户连接上限驱逐旧流时会先发 replaced，客户端主动停连避免多端互相挤掉死循环。
  source.addEventListener('replaced', () => {
    source.close()
  })

  for (const eventType of USER_EVENT_TYPES) {
    source.addEventListener(eventType, (raw) => {
      const data = (raw as MessageEvent<unknown>).data
      const event = parseUserEvent(data)
      if (!event) return
      dispatchEvent(event)
      try {
        channel?.postMessage({ userId, kind: 'event', event } satisfies BroadcastPayload)
      } catch {
        // BroadcastChannel 在部分隐私模式可能抛错，忽略即可
      }
    })
  }

  return () => {
    source.close()
  }
}

/**
 * 为已登录用户建立通用 SSE 事件流。
 * 浏览器支持 Web Locks + BroadcastChannel 时，同一浏览器仅由 1 个 leader 标签页维持 SSE，
 * 收到事件后广播给其他标签页（每个标签页仅处理一次，不重复建链）；不支持时退化为本页直连。
 * 返回清理函数，在登出或切换账号时断开连接。
 */
export function startUserEvents(userId: string): () => void {
  if (!userId || !getRuntimeConfig().bff.enabled || typeof EventSource === 'undefined') {
    return () => undefined
  }

  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (!locks || typeof BroadcastChannel === 'undefined') {
    return openEventSource(userId, null)
  }

  let channel: BroadcastChannel
  try {
    channel = new BroadcastChannel(BROADCAST_CHANNEL_NAME)
  } catch {
    return openEventSource(userId, null)
  }
  channel.onmessage = (message) => {
    const payload = message.data as Partial<BroadcastPayload> | null
    if (!payload || payload.userId !== userId) return
    if (payload.kind === 'reconnect') {
      dispatchReconnect()
      return
    }
    if (payload.kind === 'event') {
      const event = parseUserEvent(payload.event)
      if (event) dispatchEvent(event)
    }
  }

  let stopped = false
  let acquired = false
  let handedOff = false
  let closeSource: (() => void) | null = null
  let releaseLock: (() => void) | null = null
  const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null
  // 若未能立即拿到锁，说明已有其他 leader 标签页；后续接管锁时需在首次建链后补拉一次权威状态，避免交接窗口漏推。
  const handoffTimer = setTimeout(() => {
    if (!acquired) handedOff = true
  }, 50)

  void locks
    .request(
      `${LEADER_LOCK_PREFIX}${userId}`,
      abortController ? { signal: abortController.signal } : {},
      () =>
        new Promise<void>((resolve) => {
          acquired = true
          clearTimeout(handoffTimer)
          if (stopped) {
            resolve()
            return
          }
          releaseLock = resolve
          closeSource = openEventSource(userId, channel, handedOff)
        }),
    )
    .catch(() => {
      // AbortError（从节点在拿到锁前退出）直接忽略
    })

  return () => {
    stopped = true
    clearTimeout(handoffTimer)
    abortController?.abort()
    closeSource?.()
    closeSource = null
    releaseLock?.()
    releaseLock = null
    channel.close()
  }
}

/** 测试用：手动投递一条用户事件或重连信号。 */
export function _emitUserEventForTesting(event: UserEvent): void {
  dispatchEvent(event)
}

export function _emitUserEventReconnectForTesting(): void {
  dispatchReconnect()
}

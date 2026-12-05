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

/**
 * 为已登录用户建立通用 SSE 事件流，并通过 BroadcastChannel 同步到同浏览器其他标签页。
 * 返回清理函数，在登出或切换账号时断开连接。
 */
export function startUserEvents(userId: string): () => void {
  if (!userId || !getRuntimeConfig().bff.enabled || typeof EventSource === 'undefined') {
    return () => undefined
  }
  const url = `${bffBaseUrl()}${USER_EVENTS_PATH}`
  const source = new EventSource(url, { withCredentials: true })
  const channel =
    typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(BROADCAST_CHANNEL_NAME) : null

  let connectedBefore = false
  source.onopen = () => {
    if (connectedBefore) dispatchReconnect()
    connectedBefore = true
  }

  for (const eventType of USER_EVENT_TYPES) {
    source.addEventListener(eventType, (raw) => {
      const data = (raw as MessageEvent<unknown>).data
      const event = parseUserEvent(data)
      if (!event) return
      dispatchEvent(event)
      try {
        channel?.postMessage({ userId, event })
      } catch {
        // BroadcastChannel 在部分隐私模式可能抛错，忽略即可
      }
    })
  }

  if (channel) {
    channel.onmessage = (message) => {
      const payload = message.data as { userId?: unknown; event?: unknown } | null
      if (!payload || payload.userId !== userId) return
      const event = parseUserEvent(payload.event)
      if (event) dispatchEvent(event)
    }
  }

  return () => {
    source.close()
    channel?.close()
  }
}

/** 测试用：手动投递一条用户事件或重连信号。 */
export function _emitUserEventForTesting(event: UserEvent): void {
  dispatchEvent(event)
}

export function _emitUserEventReconnectForTesting(): void {
  dispatchReconnect()
}

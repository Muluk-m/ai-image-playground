/**
 * 通用用户事件流协议（SSE）。
 * 服务端只推轻信号（Thin Event），前端收到后按事件类型拉取权威状态并失效相关本地缓存。
 */
export const USER_EVENTS_PATH = '/api/events'

export const BILLING_CHANGE_REASONS = [
  'order_completed',
  'order_updated',
  'credits_changed',
  'subscription_changed',
] as const

export type BillingChangeReason = (typeof BILLING_CHANGE_REASONS)[number]

export type UserEvent = {
  readonly type: 'billing_changed'
  readonly reason: BillingChangeReason
  readonly orderId?: string
}

export type UserEventType = UserEvent['type']

export const USER_EVENT_TYPES: readonly UserEventType[] = ['billing_changed'] as const

const BILLING_REASON_SET = new Set<string>(BILLING_CHANGE_REASONS)

export function parseUserEvent(raw: unknown): UserEvent | null {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.type === 'billing_changed') {
    if (typeof record.reason !== 'string' || !BILLING_REASON_SET.has(record.reason)) return null
    const orderId =
      typeof record.orderId === 'string' && record.orderId.trim() ? record.orderId : undefined
    return {
      type: 'billing_changed',
      reason: record.reason as BillingChangeReason,
      ...(orderId ? { orderId } : {}),
    }
  }
  return null
}

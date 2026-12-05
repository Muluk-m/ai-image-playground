import { parseUserEvent, type UserEvent } from '@image-playground/shared'
import { sql } from 'drizzle-orm'
import postgres from 'postgres'
import { db, resolveDirectDatabaseUrl } from '../db/client'
import { log } from './logger'

const PG_CHANNEL = 'user_events'
/** 单用户同时在线的 SSE 连接上限，超出时驱逐最早一条，避免异常标签页耗尽连接。 */
const MAX_STREAMS_PER_USER = 8

export interface UserEventSubscriber {
  send(event: UserEvent): void
  close(): void
}

interface PgNotifyEnvelope {
  readonly userId: string
  readonly event: UserEvent
}

function parseEnvelope(raw: string): PgNotifyEnvelope | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const record = parsed as Record<string, unknown>
  if (typeof record.userId !== 'string' || !record.userId) return null
  const event = parseUserEvent(record.event)
  if (!event) return null
  return { userId: record.userId, event }
}

/**
 * 进程级用户事件总线：全进程共享 1 条直连 PG LISTEN（绕过事务连接池），
 * 按 userId 分发给在线的 SSE 客户端；跨 BFF 实例与滚动发布天然广播。
 */
export class UserEventsHub {
  private subscribers = new Map<string, Set<UserEventSubscriber>>()
  private listener: ReturnType<typeof postgres> | undefined
  private listening: Promise<unknown> | undefined

  private ensureListening(): Promise<unknown> {
    if (this.listening) return this.listening
    // LISTEN/NOTIFY 依赖长会话，必须经直连地址绕过 PgBouncer 事务连接池。
    const listener = postgres(resolveDirectDatabaseUrl(), {
      max: 1,
      connection: { application_name: 'bff-user-events-listener' },
    })
    this.listener = listener
    this.listening = listener
      .listen(PG_CHANNEL, (payload) => {
        const envelope = parseEnvelope(payload)
        if (!envelope) return
        this.deliverLocal(envelope.userId, envelope.event)
      })
      .catch(async (error) => {
        if (this.listener === listener) {
          this.listening = undefined
          this.listener = undefined
        }
        log.warn({ event: 'user_events.listen_failed', error }, 'user events PG LISTEN failed')
        await listener.end({ timeout: 1 }).catch(() => undefined)
        throw error
      })
    return this.listening
  }

  async subscribe(userId: string, subscriber: UserEventSubscriber): Promise<() => void> {
    await this.ensureListening()
    let group = this.subscribers.get(userId)
    if (!group) {
      group = new Set()
      this.subscribers.set(userId, group)
    }
    while (group.size >= MAX_STREAMS_PER_USER) {
      const oldest = group.values().next().value
      if (!oldest) break
      group.delete(oldest)
      oldest.close()
    }
    group.add(subscriber)
    return () => {
      const current = this.subscribers.get(userId)
      if (!current) return
      current.delete(subscriber)
      if (current.size === 0) this.subscribers.delete(userId)
    }
  }

  deliverLocal(userId: string, event: UserEvent): void {
    const group = this.subscribers.get(userId)
    if (!group) return
    for (const subscriber of [...group]) {
      try {
        subscriber.send(event)
      } catch {
        group.delete(subscriber)
        subscriber.close()
      }
    }
    if (group.size === 0) this.subscribers.delete(userId)
  }

  subscriberCount(userId?: string): number {
    if (userId !== undefined) return this.subscribers.get(userId)?.size ?? 0
    let total = 0
    for (const group of this.subscribers.values()) total += group.size
    return total
  }

  async close(): Promise<void> {
    for (const group of this.subscribers.values()) {
      for (const subscriber of group) subscriber.close()
    }
    this.subscribers.clear()
    const listener = this.listener
    this.listener = undefined
    this.listening = undefined
    if (listener) await listener.end({ timeout: 1 }).catch(() => undefined)
  }
}

export const userEventsHub = new UserEventsHub()

/**
 * 在写事务内发出用户事件通知（事务提交后才真正投递，回滚不误发）。
 * 通知失败不阻断核心业务写库，仅记录警告。
 */
export async function notifyUserEvent(
  executor: Pick<typeof db, 'execute'>,
  userId: string,
  event: UserEvent,
): Promise<void> {
  if (!userId) return
  const payload = JSON.stringify({ userId, event })
  try {
    await executor.execute(sql`SELECT pg_notify(${PG_CHANNEL}, ${payload})`)
  } catch (error) {
    log.warn({ event: 'user_events.notify_failed', userId, eventType: event.type, error })
  }
}

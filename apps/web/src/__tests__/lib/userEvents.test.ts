import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  startUserEvents,
  subscribeUserEvent,
  subscribeUserEventReconnect,
} from '../../lib/userEvents'

vi.mock('../../lib/runtimeConfig', () => ({
  bffBaseUrl: () => 'https://api.muvloom.test',
  getRuntimeConfig: () => ({ bff: { enabled: true, baseUrl: 'https://api.muvloom.test' } }),
}))

class FakeEventSource {
  static instances: FakeEventSource[] = []
  readonly url: string
  readonly init?: EventSourceInit
  onopen: (() => void) | null = null
  closed = false
  private listeners = new Map<string, Set<(event: MessageEvent) => void>>()

  constructor(url: string, init?: EventSourceInit) {
    this.url = url
    this.init = init
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  emit(type: string, data: unknown) {
    const event = { data: typeof data === 'string' ? data : JSON.stringify(data) } as MessageEvent
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  close() {
    this.closed = true
  }
}

describe('userEvents SSE client', () => {
  afterEach(() => {
    FakeEventSource.instances = []
    vi.unstubAllGlobals()
  })

  it('connects with credentials, dispatches billing_changed, and notifies on reconnect', () => {
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal('BroadcastChannel', undefined)

    const received: unknown[] = []
    let reconnects = 0
    const offEvent = subscribeUserEvent('billing_changed', (event) => received.push(event))
    const offReconnect = subscribeUserEventReconnect(() => {
      reconnects += 1
    })

    const stop = startUserEvents('user-1')
    expect(FakeEventSource.instances).toHaveLength(1)
    const es = FakeEventSource.instances[0]!
    expect(es.url).toBe('https://api.muvloom.test/api/events')
    expect(es.init).toEqual({ withCredentials: true })

    // 首次连接不触发重连补拉，断线重连后才触发。
    es.onopen?.()
    expect(reconnects).toBe(0)
    es.onopen?.()
    expect(reconnects).toBe(1)

    es.emit('billing_changed', {
      type: 'billing_changed',
      reason: 'order_completed',
      orderId: 'ord-123',
    })
    es.emit('billing_changed', '{"type":"unknown"}')

    expect(received).toEqual([
      { type: 'billing_changed', reason: 'order_completed', orderId: 'ord-123' },
    ])

    stop()
    expect(es.closed).toBe(true)
    offEvent()
    offReconnect()
  })
})

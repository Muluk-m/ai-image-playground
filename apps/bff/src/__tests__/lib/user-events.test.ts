import { describe, expect, it } from 'bun:test'
import { parseUserEvent, type UserEvent } from '@image-playground/shared'

process.env.UPSTREAM_BASE_URL ||= 'http://localhost:9999'
process.env.UPSTREAM_API_KEY ||= 'test-key'
process.env.DATABASE_URL ||= process.env.TEST_DATABASE_URL || 'postgres://localhost/test'
process.env.PORT ||= '0'

const { UserEventsHub } = await import('../../lib/user-events')

describe('parseUserEvent', () => {
  it('accepts valid billing_changed payloads and rejects unknown or malformed ones', () => {
    expect(
      parseUserEvent(
        JSON.stringify({ type: 'billing_changed', reason: 'order_completed', orderId: 'ord-1' }),
      ),
    ).toEqual({ type: 'billing_changed', reason: 'order_completed', orderId: 'ord-1' })

    expect(parseUserEvent('{"type":"billing_changed","reason":"bogus"}')).toBeNull()
    expect(parseUserEvent('not-json')).toBeNull()
  })
})

describe('UserEventsHub', () => {
  it('delivers events only to matching userId and removes failing subscribers', () => {
    const hub = new UserEventsHub()
    const gotA: UserEvent[] = []
    const gotB: UserEvent[] = []
    let closedBroken = false

    const map = (
      hub as unknown as {
        subscribers: Map<string, Set<{ send(e: UserEvent): void; close(): void }>>
      }
    ).subscribers
    map.set(
      'user-a',
      new Set([
        { send: (e: UserEvent) => gotA.push(e), close: () => undefined },
        {
          send: () => {
            throw new Error('closed stream')
          },
          close: () => {
            closedBroken = true
          },
        },
      ]),
    )
    map.set('user-b', new Set([{ send: (e: UserEvent) => gotB.push(e), close: () => undefined }]))

    hub.deliverLocal('user-a', {
      type: 'billing_changed',
      reason: 'order_completed',
      orderId: 'ord-99',
    })

    expect(gotA).toEqual([
      { type: 'billing_changed', reason: 'order_completed', orderId: 'ord-99' },
    ])
    expect(gotB).toEqual([])
    expect(closedBroken).toBe(true)
    expect(hub.subscriberCount('user-a')).toBe(1)
  })
})

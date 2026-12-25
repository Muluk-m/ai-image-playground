import { afterEach, describe, expect, it, spyOn } from 'bun:test'

process.env.DATABASE_URL ??= 'postgres://unused.invalid/unused'
process.env.POSTHOG_ENVIRONMENT = 'test'
const { captureProductEvent } = await import('../../lib/product-analytics')

const fetchSpy = spyOn(globalThis, 'fetch')
afterEach(() => {
  fetchSpy.mockReset()
  delete process.env.POSTHOG_API_KEY
})

describe('captureProductEvent', () => {
  it('没配 PostHog 或匿名用户时不发', () => {
    captureProductEvent('u1', 'order_completed', { order_id: 'o1' })
    process.env.POSTHOG_API_KEY = 'phc_test'
    captureProductEvent(null, 'order_completed', { order_id: 'o1' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('按用户上报事件与环境', () => {
    process.env.POSTHOG_API_KEY = 'phc_test'
    fetchSpy.mockResolvedValue(new Response('{}'))
    captureProductEvent('u1', 'order_completed', { order_id: 'o1' })
    const [url, init] = fetchSpy.mock.calls[0]!
    expect(url).toBe('https://us.i.posthog.com/i/v0/e/')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      event: 'order_completed',
      distinct_id: 'u1',
      properties: { order_id: 'o1', environment: 'test' },
    })
  })

  it('上报失败不抛给业务', async () => {
    process.env.POSTHOG_API_KEY = 'phc_test'
    fetchSpy.mockRejectedValue(new Error('offline'))
    expect(() => captureProductEvent('u1', 'order_completed', { order_id: 'o1' })).not.toThrow()
    await Bun.sleep(0)
  })

  it('响应体中途断开也不逸出未处理的拒绝', async () => {
    process.env.POSTHOG_API_KEY = 'phc_test'
    const broken = new Response('{}')
    const cancel = spyOn(broken.body!, 'cancel').mockRejectedValue(new Error('reset'))
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    fetchSpy.mockResolvedValue(broken)
    captureProductEvent('u1', 'order_completed', { order_id: 'o1' })
    await Bun.sleep(10)
    process.off('unhandledRejection', onUnhandled)
    expect(cancel).toHaveBeenCalled()
    expect(unhandled).toEqual([])
  })
})

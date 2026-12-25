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
})

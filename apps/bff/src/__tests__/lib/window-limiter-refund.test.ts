import { describe, expect, it } from 'bun:test'
import { createWindowLimiter } from '../../lib/rate-limit'

describe('createWindowLimiter refund', () => {
  it('refunds the hit in the same window', () => {
    let now = 0
    const limiter = createWindowLimiter(1000, 10, () => now)
    const receipt = limiter.hit('a')
    expect(limiter.retryAfter('a', 1)).toBe(1)
    limiter.refund(receipt)
    expect(limiter.retryAfter('a', 1)).toBe(0)
  })

  it('does not refund a newer window when the original request fails after the window rolled', () => {
    let now = 0
    const limiter = createWindowLimiter(1000, 10, () => now)
    const stale = limiter.hit('a')
    now = 1001
    limiter.hit('a') // 新窗口里的另一次请求
    limiter.refund(stale)
    expect(limiter.retryAfter('a', 1)).toBeGreaterThan(0)
  })

  it('does not refund an entry recreated after eviction', () => {
    let now = 0
    const limiter = createWindowLimiter(1000, 1, () => now)
    const stale = limiter.hit('a')
    limiter.hit('b') // 超出 maxEntries，淘汰 a
    limiter.hit('a') // 重新创建 a
    limiter.refund(stale)
    expect(limiter.retryAfter('a', 1)).toBeGreaterThan(0)
  })
})

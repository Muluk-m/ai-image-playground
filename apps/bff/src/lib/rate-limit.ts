interface Entry {
  failures: number
  windowStart: number
  lockedUntil: number
}

export interface RateLimiterOptions {
  maxFailures: number
  windowMs: number
  lockMs: number
  maxEntries?: number
}

export interface RateLimiter {
  recordFailure(key: string): boolean
  recordSuccess(key: string): void
  isLocked(key: string): boolean
}

/**
 * 进程内登录失败限速器。Map 的插入顺序同时充当 LRU，避免伪造 IP 让内存无界增长。
 */
export function createRateLimiter(opts: RateLimiterOptions): RateLimiter {
  const entries = new Map<string, Entry>()
  const maxEntries = opts.maxEntries ?? 1024

  /**
   * 淘汰时优先挑未锁定的条目。纯按插入顺序淘汰会开一个后门：`isLocked` 是只读的、
   * 不 touch 条目，锁定条目于是停在原插入位置慢慢变成「最老」，攻击者只要灌
   * maxEntries 个伪造 key（不同用户名或轮换 source header）就能把目标已生效的
   * lockedUntil 挤出 Map，锁定在 lockMs 到期前就失效。
   */
  function evict(now: number): void {
    // touch 每次最多让 size 超出 1，所以淘汰一个就够，不需要循环。
    if (entries.size <= maxEntries) return

    let victim: string | undefined
    let earliestLock = Number.POSITIVE_INFINITY
    for (const [key, entry] of entries) {
      if (entry.lockedUntil <= now) {
        victim = key // 插入顺序里最老的未锁定条目
        break
      }
      // 退化路径：全部条目都锁着（需要 maxFailures × maxEntries 次真实失败才能
      // 造出来）。退而淘汰最早解锁的那个，保证 Map 始终有界。
      if (entry.lockedUntil < earliestLock) {
        earliestLock = entry.lockedUntil
        victim = key
      }
    }
    if (victim !== undefined) entries.delete(victim)
  }

  function touch(key: string, entry: Entry, now: number): void {
    entries.delete(key)
    entries.set(key, entry)
    evict(now)
  }

  return {
    recordFailure(key) {
      const now = Date.now()
      let entry = entries.get(key)
      if (!entry || now - entry.windowStart > opts.windowMs) {
        entry = { failures: 0, windowStart: now, lockedUntil: 0 }
      }
      entry.failures += 1
      const locked = entry.failures > opts.maxFailures
      if (locked) entry.lockedUntil = now + opts.lockMs
      touch(key, entry, now)
      return locked
    },
    recordSuccess(key) {
      const entry = entries.get(key)
      if (!entry) return
      const now = Date.now()
      entry.failures = 0
      entry.windowStart = now
      touch(key, entry, now)
    },
    isLocked(key) {
      return (entries.get(key)?.lockedUntil ?? 0) > Date.now()
    },
  }
}

/** hit 返回的凭据，绑定当时的 key 和条目对象。 */
export interface WindowHit {
  readonly key: string
  readonly entry: object
}

export interface WindowLimiter {
  /** 记一次并回答「超了没」。`max <= 0` 关闭这一维，一律不超。 */
  over(key: string, max: number): boolean
  /** 只读：这一维已满时返回距窗口结束的秒数（至少 1），没满返回 0。不计数。 */
  retryAfter(key: string, max: number): number
  /** 记一次并返回凭据。调用方应先用 retryAfter 确认各维度都没满。 */
  hit(key: string): WindowHit
  /**
   * 退回凭据对应的那一次计数（例如这次请求最终没办成）。只在凭据所属的条目仍是当前条目、
   * 且窗口未滚动时生效：窗口滚动或条目被淘汰后重建，都不能减掉后来请求的计数。
   */
  refund(receipt: WindowHit): void
}

/**
 * 吞吐限速：固定窗口内数次数，超了就拒，不额外锁定。与上面按失败次数锁定的限速器
 * 是两件事，别把成功的请求记成 failure。
 */
export function createWindowLimiter(
  windowMs: number,
  maxEntries = 1024,
  clock: () => number = Date.now,
): WindowLimiter {
  const entries = new Map<string, { count: number; windowStart: number }>()

  function liveEntry(key: string, now: number) {
    const entry = entries.get(key)
    return entry && now - entry.windowStart <= windowMs ? entry : undefined
  }

  function hit(key: string): WindowHit {
    const now = clock()
    const live = liveEntry(key, now) ?? { count: 0, windowStart: now }
    live.count += 1
    // Map 的插入顺序即 LRU：伪造 key 灌不出无界内存。
    entries.delete(key)
    entries.set(key, live)
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value!)
    return { key, entry: live }
  }

  return {
    over(key, max) {
      if (max <= 0) return false
      if ((liveEntry(key, clock())?.count ?? 0) >= max) return true
      hit(key)
      return false
    },
    retryAfter(key, max) {
      if (max <= 0) return 0
      const now = clock()
      const live = liveEntry(key, now)
      if (!live || live.count < max) return 0
      return Math.max(1, Math.ceil((live.windowStart + windowMs - now) / 1000))
    },
    hit,
    refund(receipt) {
      const live = liveEntry(receipt.key, clock())
      if (live && live === receipt.entry && live.count > 0) live.count -= 1
    },
  }
}

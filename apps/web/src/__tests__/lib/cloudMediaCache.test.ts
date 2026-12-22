// @vitest-environment jsdom
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, type Mock, vi } from 'vitest'

/**
 * 云媒体的本机缓存。媒体身份不可变，所以命中就不回源——本机生成读 IndexedDB 是瞬时的，
 * 云端生成没有理由慢一个数量级（2026-09-22 生产实测：作品页刚加载完点复用要等 21.7s，
 * 期间 56 次取签名地址，全是这一页预览重新下的）。
 */
const ref = (n: number) => `aip-media:${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`

let fetcher: Mock

/**
 * 每次 import 都是一次新会话：内存热表随之清空，落盘的缓存留在同一个 IndexedDB 里。
 * 这里要的正是「重新加载模块」这个边界，静态 import 拿不到新的模块实例。
 */
async function newSession() {
  vi.resetModules()
  return await import('../../lib/cloudMedia')
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  fetcher = vi.fn(async (url: string) => {
    if (String(url).endsWith('/access'))
      return Response.json({
        originalUrl: 'https://media.example/original',
        previewUrl: 'https://media.example/preview',
        expiresAt: Date.now() + 60_000,
      })
    return new Response(new Blob(['pixels'], { type: 'image/png' }))
  })
  vi.stubGlobal('fetch', fetcher)
})

afterEach(async () => {
  const { setClientStorageScope } = await import('../../lib/authScope')
  setClientStorageScope(null)
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.doUnmock('../../lib/db')
})

it('刷新之后同一张图直接读本机，不再回源', async () => {
  const first = await newSession()
  const before = await first.resolveMediaSource(ref(1), 'preview')
  expect(fetcher).toHaveBeenCalled()

  fetcher.mockClear()
  const second = await newSession()
  const after = await second.resolveMediaSource(ref(1), 'preview')

  expect(after).toBe(before)
  expect(fetcher).not.toHaveBeenCalled()
})

it('原图和预览各存各的，取原图不会拿预览顶替', async () => {
  const media = await newSession()
  await media.resolveMediaSource(ref(2), 'preview')
  fetcher.mockClear()
  await media.resolveMediaSource(ref(2), 'original')

  expect(fetcher.mock.calls.map(([url]) => String(url))).toContain('https://media.example/original')
})

it('超出上限时先丢最久没用过的那张', async () => {
  const media = await newSession()
  media.setMediaDiskBudgetForTesting(12)
  await media.resolveMediaSource(ref(3), 'preview')
  await media.resolveMediaSource(ref(4), 'preview')

  // 新的一会话：热表是空的，只有还留在本机的那张能免于回源。
  const next = await newSession()
  next.setMediaDiskBudgetForTesting(12)
  fetcher.mockClear()
  await next.resolveMediaSource(ref(4), 'preview')
  expect(fetcher).not.toHaveBeenCalled()

  await next.resolveMediaSource(ref(3), 'preview')
  expect(fetcher).toHaveBeenCalled()
})

it('displays a hot original without requesting or storing a second preview', async () => {
  const media = await newSession()
  const original = await media.resolveMediaSource(ref(5), 'original')
  fetcher.mockClear()
  expect(await media.resolveMediaSource(ref(5), 'display')).toBe(original)
  expect(fetcher).not.toHaveBeenCalled()
  const { getCachedMedia } = await import('../../lib/db')
  expect(await getCachedMedia(`${ref(5).slice(10)}:preview`)).toBeUndefined()
})

it('a display retry bypasses a rejected original and retrieves a fresh preview', async () => {
  const media = await newSession()
  await media.resolveMediaSource(ref(6), 'original')
  await media.invalidateMediaPreview(ref(6))
  fetcher.mockClear()
  await media.resolveMediaSource(ref(6), 'display')
  expect(fetcher.mock.calls.map(([url]) => String(url))).toContain('https://media.example/preview')
  expect(fetcher.mock.calls.map(([url]) => String(url))).not.toContain(
    'https://media.example/original',
  )
})

it('a cold display fetches only the small preview', async () => {
  const media = await newSession()
  await media.resolveMediaSource(ref(7), 'display')
  expect(fetcher.mock.calls.map(([url]) => String(url))).toContain('https://media.example/preview')
  expect(fetcher.mock.calls.map(([url]) => String(url))).not.toContain(
    'https://media.example/original',
  )
})

it('排队落盘期间换账号，不会把旧账号的图写进新账号缓存', async () => {
  vi.resetModules()
  const { setClientStorageScope } = await import('../../lib/authScope')
  setClientStorageScope('alice')

  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let pruneCalls = 0
  vi.doMock('../../lib/db', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../lib/db')>()
    return {
      ...actual,
      pruneCachedMedia: async (budget: number) => {
        pruneCalls += 1
        if (pruneCalls === 1) await held
        return actual.pruneCachedMedia(budget)
      },
    }
  })

  const media = await import('../../lib/cloudMedia')
  const first = media.resolveMediaSource(ref(31), 'preview')
  await vi.waitFor(() => expect(pruneCalls).toBe(1))
  const second = media.resolveMediaSource(ref(32), 'preview')
  await vi.waitFor(() => expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(4))
  setClientStorageScope('bob')
  release()
  await Promise.all([first, second])

  const { getCachedMedia } = await import('../../lib/db')
  expect(await getCachedMedia(`${ref(31).slice(10)}:preview`)).toBeUndefined()
  expect(await getCachedMedia(`${ref(32).slice(10)}:preview`)).toBeUndefined()
})

it('没超上限时一个会话只扫一次缓存表，不随每张图重扫', async () => {
  const media = await newSession()
  const scan = vi.spyOn(IDBObjectStore.prototype, 'openCursor')
  await Promise.all([21, 22, 23, 24].map((n) => media.resolveMediaSource(ref(n), 'preview')))
  // 建库升级也用游标，只数缓存表的。
  const mediaScans = scan.mock.contexts.filter(
    (store) => (store as { name: string }).name === 'media',
  )
  expect(mediaScans).toHaveLength(1)
  scan.mockRestore()
})

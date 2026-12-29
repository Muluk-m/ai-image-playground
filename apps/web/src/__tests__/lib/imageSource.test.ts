// @vitest-environment jsdom
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setClientStorageScope } from '../../lib/authScope'
import { CURRENT_THUMBNAIL_VERSION, putImage, putImageThumbnail } from '../../lib/db'
import {
  refreshImageThumbnail,
  scheduleThumbnailBackfill,
  subscribeImageThumbnail,
} from '../../lib/imageCache'
import { isMediaRef, loadImageOriginal, loadImagePreview } from '../../lib/imageSource'

const THUMB = 'data:image/webp;base64,dGh1bWI='
const ORIGINAL = 'data:image/png;base64,b3JpZw=='

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  // 由测试推进空闲回调，控制排队和落盘的先后顺序。
  vi.stubGlobal('requestIdleCallback', vi.fn())
  setClientStorageScope(crypto.randomUUID())
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setClientStorageScope(null)
})

it('本机 id 读本机缩略图与原图，一次网络都不发', async () => {
  const id = `local-${crypto.randomUUID()}`
  await putImage({ id, dataUrl: ORIGINAL, createdAt: 1 })
  await putImageThumbnail({
    id,
    thumbnailDataUrl: THUMB,
    width: 1024,
    height: 1536,
    thumbnailVersion: CURRENT_THUMBNAIL_VERSION,
  })
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)

  expect(isMediaRef(id)).toBe(false)
  expect(await loadImagePreview(id)).toEqual({ url: THUMB, width: 1024, height: 1536 })
  expect(await loadImageOriginal(id)).toBe(ORIGINAL)
  expect(fetchSpy).not.toHaveBeenCalled()
})

function observeOriginalReads() {
  const ids: unknown[] = []
  const get = IDBObjectStore.prototype.get
  vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
    this: IDBObjectStore,
    key,
  ) {
    if (this.name === 'images') ids.push(key)
    return get.call(this, key)
  })
  return ids
}

it('首次预览缺图时，订阅卡片能收到排队期间写入的缩略图', async () => {
  const id = `local-${crypto.randomUUID()}`
  await putImage({ id, dataUrl: ORIGINAL, createdAt: 1, width: 512, height: 512 })
  const reads = observeOriginalReads()
  const update = vi.fn()
  const unsubscribe = subscribeImageThumbnail(id, update)
  try {
    expect(await loadImagePreview(id)).toBeNull()
    await putImageThumbnail({
      id,
      thumbnailDataUrl: THUMB,
      width: 512,
      height: 512,
      thumbnailVersion: CURRENT_THUMBNAIL_VERSION,
    })
    const [run] = vi.mocked(window.requestIdleCallback).mock.calls[0]!
    run({ didTimeout: false, timeRemaining: () => 50 })
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith({ dataUrl: THUMB, width: 512, height: 512 }),
    )
    expect(reads).toEqual([])
  } finally {
    unsubscribe()
  }
})

it('可见大图优先，只读一次原图，下一轮才读后台小图', async () => {
  const large = crypto.randomUUID()
  const small = crypto.randomUUID()
  for (const [id, size] of [
    [large, 4096],
    [small, 512],
  ] as const) {
    const legacy = {
      id,
      width: size,
      height: size,
      dataUrl: ORIGINAL,
      thumbnailDataUrl: THUMB,
      thumbnailVersion: CURRENT_THUMBNAIL_VERSION,
    }
    await putImage(legacy)
  }
  const reads = observeOriginalReads()
  scheduleThumbnailBackfill([small, large])
  expect(await loadImagePreview(large)).toBeNull()
  const ticks = vi.mocked(window.requestIdleCallback).mock.calls
  const deadline = { didTimeout: false, timeRemaining: () => 50 }
  ticks[0]![0](deadline)
  await vi.waitFor(() => expect(ticks).toHaveLength(2))
  expect(reads).toEqual([large])
  expect(await loadImagePreview(large)).toMatchObject({ url: THUMB, width: 4096 })
  ticks[1]![0](deadline)
  await vi.waitFor(async () => expect(await loadImagePreview(small)).toMatchObject({ url: THUMB }))
  expect(reads).toEqual([large, small])
})

it('同批另一张图还在解码时，保留刚同步到本机的原图刷新通知', async () => {
  const missing = crypto.randomUUID()
  const slow = crypto.randomUUID()
  let finish: (() => void) | undefined
  vi.stubGlobal(
    'Image',
    class {
      onerror?: () => void
      set src(_url: string) {
        finish = () => this.onerror?.()
      }
    },
  )
  await putImage({ id: slow, dataUrl: ORIGINAL })
  const update = vi.fn()
  const unsubscribe = subscribeImageThumbnail(missing, update)
  try {
    scheduleThumbnailBackfill([missing, slow], 'visible')
    const ticks = vi.mocked(window.requestIdleCallback).mock.calls
    const deadline = { didTimeout: false, timeRemaining: () => 50 }
    ticks[0]![0](deadline)
    await vi.waitFor(() => expect(finish).toBeDefined())
    const synced = {
      id: missing,
      dataUrl: ORIGINAL,
      thumbnailDataUrl: THUMB,
      thumbnailVersion: CURRENT_THUMBNAIL_VERSION,
    }
    await putImage(synced)
    refreshImageThumbnail(missing)
    finish?.()
    await vi.waitFor(() => expect(ticks).toHaveLength(2))
    ticks[1]![0](deadline)
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ dataUrl: THUMB })),
    )
  } finally {
    unsubscribe()
  }
})

it('aip-media 引用按变体取云媒体：预览走 preview，要像素走 original', async () => {
  const ref = `aip-media:${crypto.randomUUID()}`
  const fetched: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      fetched.push(url)
      if (url.endsWith('/access')) {
        return Response.json({
          originalUrl: 'https://media.example/original',
          previewUrl: 'https://media.example/preview',
          expiresAt: Date.now() + 600_000,
        })
      }
      const bytes = url.endsWith('/preview') ? [1, 2, 3] : [4, 5, 6]
      return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/webp' } })
    }),
  )

  expect(isMediaRef(ref)).toBe(true)
  // 云媒体只给临时 URL，宽高得等 <img> 解码，这里就是 undefined。
  expect(await loadImagePreview(ref)).toEqual({ url: 'data:image/webp;base64,AQID' })
  expect(await loadImageOriginal(ref)).toBe('data:image/webp;base64,BAUG')
  expect(fetched).toContain('https://media.example/preview')
  expect(fetched).toContain('https://media.example/original')
})

it('读不到就返回 null，不抛给调用方', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 500 })),
  )

  const missingLocal = `local-${crypto.randomUUID()}`
  expect(await loadImagePreview(missingLocal)).toBeNull()
  expect(await loadImageOriginal(missingLocal)).toBeNull()

  const missingRemote = `aip-media:${crypto.randomUUID()}`
  expect(await loadImagePreview(missingRemote)).toBeNull()
  expect(await loadImageOriginal(missingRemote)).toBeNull()
})

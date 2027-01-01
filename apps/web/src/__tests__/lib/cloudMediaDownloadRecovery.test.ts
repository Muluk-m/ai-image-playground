// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setClientStorageScope } from '../../lib/authScope'
import { resolveMediaBlob, resolveMediaSource } from '../../lib/cloudMedia'
import { putCachedMedia } from '../../lib/db'

vi.mock('../../lib/db', () => ({
  getCachedMedia: async () => undefined,
  pruneCachedMedia: async () => 0,
  putCachedMedia: vi.fn(async () => 'saved'),
}))
vi.mock('../../lib/authClient', () => ({
  authenticatedBffFetch: (url: string, init?: RequestInit) => fetch(url, init),
}))

let id = 0
const source = () => `aip-media:${String(++id).padStart(8, '0')}-1111-4111-8111-111111111111`
beforeEach(() => setClientStorageScope('download-recovery'))
afterEach(() => {
  setClientStorageScope(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  'access',
  'status',
  'body',
])('recovers the real cloud original %s failure', async (stage) => {
  let access = 0
  let reads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/access')) {
        access++
        if (stage === 'access' && access === 1)
          return Response.json({ error: 'unavailable' }, { status: 503 })
        return Response.json({
          originalUrl: 'https://storage.test/image',
          previewUrl: 'https://storage.test/preview',
        })
      }
      reads++
      if (stage === 'status' && reads === 1) return new Response('temporary', { status: 503 })
      const response = new Response('pixels', { headers: { 'content-type': 'image/png' } })
      if (stage === 'body' && reads === 1)
        vi.spyOn(response, 'arrayBuffer').mockRejectedValue(new TypeError('interrupted'))
      return response
    }),
  )
  expect(await resolveMediaSource(source(), 'original', true)).toBe(
    'data:image/png;base64,cGl4ZWxz',
  )
  expect(access).toBe(2)
  expect(reads).toBe(stage === 'access' ? 1 : 2)
})

it('stops after one retry and allows a later explicit attempt to recover', async () => {
  const ref = source()
  let reads = 0
  let failing = true
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/access'))
        return Response.json({ originalUrl: 'https://storage.test/image' })
      reads++
      return failing
        ? new Response('temporary', { status: 503 })
        : new Response('pixels', { headers: { 'content-type': 'image/png' } })
    }),
  )
  await expect(resolveMediaSource(ref, 'original', true)).rejects.toMatchObject({ status: 503 })
  expect(reads).toBe(2)
  failing = false
  expect(await resolveMediaSource(ref, 'original', true)).toBe('data:image/png;base64,cGl4ZWxz')
  expect(reads).toBe(3)
})

it('does not retry a permanent HTTP rejection', async () => {
  const fetch = vi.fn(async () => Response.json({ error: 'not_found' }, { status: 404 }))
  vi.stubGlobal('fetch', fetch)
  await expect(resolveMediaSource(source(), 'original', true)).rejects.toMatchObject({
    status: 404,
  })
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('does not retry a body failure after the account changes', async () => {
  let reads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/access'))
        return Response.json({ originalUrl: 'https://storage.test/image' })
      reads++
      const response = new Response('partial')
      vi.spyOn(response, 'arrayBuffer').mockImplementation(async () => {
        setClientStorageScope('different')
        throw new TypeError('interrupted')
      })
      return response
    }),
  )
  await expect(resolveMediaSource(source(), 'original', true)).rejects.toThrow(
    'media_scope_changed',
  )
  expect(reads).toBe(1)
})

it('lets a subscriber leave a shared download before the other viewer gets its pixels', async () => {
  const ref = source()
  const gone = new AbortController()
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  let download: AbortSignal | null | undefined
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/access')) return Response.json({ originalUrl: 'https://storage.test/image' })
    download = init.signal
    await blocked
    return new Response('pixels', { headers: { 'content-type': 'image/png' } })
  })
  vi.stubGlobal('fetch', fetcher)
  const stopped = vi.fn()
  const first = resolveMediaSource(ref, 'original', true, gone.signal).catch(stopped)
  await vi.waitFor(() => expect(download).toBeTruthy())
  const viewer = resolveMediaBlob(ref)
  gone.abort()
  try {
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledWith(gone.signal.reason))
    expect(download?.aborted).toBe(false)
  } finally {
    release()
  }
  await first
  expect((await viewer).size).toBe(6)
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it.each([
  'access',
  'body',
])('aborts the last %s subscriber and allows same-tick retry', async (stage) => {
  const ref = source()
  const gone = new AbortController()
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  let pending: AbortSignal | null | undefined
  let attempts = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/access')) {
      if (++attempts === 1 && stage === 'access') {
        pending = init.signal
        await blocked
      }
      return Response.json({ originalUrl: 'https://storage.test/image' })
    }
    const response = new Response('fresh')
    if (attempts === 1) {
      vi.spyOn(response, 'arrayBuffer').mockImplementation(async () => {
        pending = init.signal
        await blocked
        throw new TypeError('interrupted')
      })
    }
    return response
  })
  const first = resolveMediaBlob(ref, 'original', true, gone.signal)
  await vi.waitFor(() => expect(pending).toBeTruthy())
  gone.abort()
  const retry = resolveMediaBlob(ref)
  // A late response (or body failure) from the old fill must not disturb the replacement.
  release()
  await expect(first).rejects.toBe(gone.signal.reason)
  expect(pending?.aborted).toBe(true)
  expect((await retry).size).toBe(5)
  expect(await resolveMediaBlob(ref)).toBe(await retry)
  expect(attempts).toBe(2)
})

it('does not start work for an already aborted signal, even on a cache hit', async () => {
  const ref = source()
  const gone = new AbortController()
  gone.abort()
  const fetcher = vi.fn(async (url: string) =>
    url.endsWith('/access')
      ? Response.json({ previewUrl: 'https://storage.test/preview' })
      : new Response('pixels'),
  )
  vi.stubGlobal('fetch', fetcher)
  await expect(resolveMediaBlob(ref, 'preview', true, gone.signal)).rejects.toBe(gone.signal.reason)
  expect(fetcher).not.toHaveBeenCalled()
  await resolveMediaBlob(ref, 'preview')
  await expect(resolveMediaSource(ref, 'display', false, gone.signal)).rejects.toBe(
    gone.signal.reason,
  )
  expect(fetcher).toHaveBeenCalledTimes(2)
})

const fetchOriginal = async (url: string) =>
  url.endsWith('/access')
    ? Response.json({ originalUrl: 'https://storage.test/image' })
    : new Response('pixels')

it('does not hand an export the original if the account changes while saving it', async () => {
  vi.mocked(putCachedMedia).mockImplementationOnce(async (media) => {
    setClientStorageScope('another-account')
    return media.id
  })
  vi.stubGlobal('fetch', fetchOriginal)
  await expect(resolveMediaBlob(source(), 'original', true)).rejects.toThrow('media_scope_changed')
})

it('stops the original download deadline before waiting for the disk cache', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('fetch', fetchOriginal)
  vi.mocked(putCachedMedia).mockImplementationOnce(async (media) => {
    vi.advanceTimersByTime(300_001)
    return media.id
  })
  expect((await resolveMediaBlob(source())).size).toBe(6)
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearDirectSubmitMediaCache,
  DIRECT_SUBMIT_UPLOAD_MIN_BYTES,
  DIRECT_SUBMIT_UPLOAD_TIMEOUT_MS,
  evictDirectSubmitMedia,
  resolveDirectSubmitMedia,
  warmDirectSubmitMedia,
} from '../../lib/directSubmitMediaCache'

const state = vi.hoisted(() => ({
  uploadSpy: vi.fn(),
  compressSpy: vi.fn(async (urls: readonly string[]) => [...urls]),
  scopeListeners: new Set<() => void>(),
  loggedIn: true,
  directExact: true,
  syncCap: true,
  attachCap: true,
  uploadConcurrency: undefined as number | undefined,
  storageScope: 'media:user-a',
  backend: 'https://api.muvloom.online',
  scopeVersion: 0,
}))

vi.mock('../../lib/authScope', () => ({
  accountScope: () => {
    const captured = state.scopeVersion
    return () => captured === state.scopeVersion
  },
  isUserStorageScope: () => state.loggedIn,
  onClientStorageScopeChange: (listener: () => void) => {
    state.scopeListeners.add(listener)
    return () => state.scopeListeners.delete(listener)
  },
  scopedStorageName: () => state.storageScope,
}))

vi.mock('../../lib/runtimeConfig', () => ({
  bffBaseUrl: () => state.backend,
}))

vi.mock('../../lib/compressInputImage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/compressInputImage')>()
  return {
    ...actual,
    compressInputImageDataUrls: (urls: readonly string[]) => state.compressSpy(urls),
  }
})

vi.mock('../../lib/clientCapabilities', () => ({
  getAttachmentLimits: () =>
    state.uploadConcurrency !== undefined
      ? { uploadConcurrency: state.uploadConcurrency }
      : undefined,
  getMediaLimits: () => undefined,
  isClientCapabilityEnabled: (name: string) =>
    name === 'accounts:sync'
      ? state.syncCap
      : name === 'agent:attachments'
        ? state.attachCap
        : false,
  supportsDirectSubmitExactMedia: () => state.directExact,
}))

vi.mock('../../lib/mediaUpload', () => ({
  uploadMediaSource: (...args: unknown[]) => state.uploadSpy(...args),
}))

function switchScope(nextScope: string) {
  state.storageScope = nextScope
  state.scopeVersion += 1
  for (const listener of [...state.scopeListeners]) listener()
}

// Valid PNG signature + padding exceeding DIRECT_SUBMIT_UPLOAD_MIN_BYTES.
function makeLargePngDataUrl(seed: number): string {
  const byteLength = Math.ceil((DIRECT_SUBMIT_UPLOAD_MIN_BYTES * 3) / 4) + 128
  const bytes = new Uint8Array(byteLength)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes[8] = seed & 0xff
  bytes[9] = (seed >> 8) & 0xff
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return `data:image/png;base64,${btoa(binary)}`
}

const SMALL_A =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgAAIAAAUAAeImBZsAAAAASUVORK5CYII='
const SMALL_B =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAAD4v3mOAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC'

describe('directSubmitMediaCache', () => {
  beforeEach(() => {
    state.uploadSpy.mockReset()
    state.compressSpy.mockReset()
    state.compressSpy.mockImplementation(async (urls: readonly string[]) => [...urls])
    state.loggedIn = true
    state.directExact = true
    state.syncCap = true
    state.attachCap = true
    state.uploadConcurrency = undefined
    state.storageScope = 'media:user-a'
    state.backend = 'https://api.muvloom.online'
    state.scopeVersion += 1
    clearDirectSubmitMediaCache()
  })

  afterEach(() => {
    clearDirectSubmitMediaCache()
    vi.useRealTimers()
  })

  it('compresses before warming so non-mask submit hits cache with zero duplicate upload', async () => {
    const rawUrl = makeLargePngDataUrl(10)
    const compressedUrl = makeLargePngDataUrl(11)
    state.compressSpy.mockResolvedValueOnce([compressedUrl])
    let resolveUpload!: (value: { id: string; sha256: string; leaseExpiresAt: number }) => void
    state.uploadSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve
        }),
    )

    warmDirectSubmitMedia([rawUrl])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state.compressSpy).toHaveBeenCalledWith([rawUrl])
    expect(state.uploadSpy).toHaveBeenCalledTimes(1)
    expect(state.uploadSpy.mock.calls[0]?.[0]).toBe(compressedUrl)

    const pending = resolveDirectSubmitMedia(compressedUrl, { timeoutMs: 5_000 })
    expect(state.uploadSpy).toHaveBeenCalledTimes(1)

    resolveUpload({
      id: 'media-warm-1',
      sha256: 'abc',
      leaseExpiresAt: Date.now() + 60 * 60_000,
    })

    expect(await pending).toEqual({
      url: 'aip-media:media-warm-1',
      promoted: true,
      cacheHit: true,
    })

    // Second submit with the same compressed image hits memory cache immediately.
    expect(await resolveDirectSubmitMedia(compressedUrl, { timeoutMs: 5_000 })).toEqual({
      url: 'aip-media:media-warm-1',
      promoted: true,
      cacheHit: true,
    })
    expect(state.uploadSpy).toHaveBeenCalledTimes(1)
  })

  it('does not cache or reuse already-expired leaseExpiresAt and supports explicit eviction', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T12:00:00Z'))
    const expiredUrl = makeLargePngDataUrl(20)
    state.uploadSpy.mockResolvedValueOnce({
      id: 'media-already-expired',
      sha256: 'x',
      leaseExpiresAt: Date.now() - 1000,
    })

    expect(await resolveDirectSubmitMedia(expiredUrl)).toEqual({
      url: expiredUrl,
      promoted: false,
      cacheHit: false,
    })

    const validUrl = makeLargePngDataUrl(21)
    state.uploadSpy
      .mockResolvedValueOnce({
        id: 'media-1',
        sha256: 'a',
        leaseExpiresAt: Date.now() + 60 * 60_000,
      })
      .mockResolvedValueOnce({
        id: 'media-2',
        sha256: 'a',
        leaseExpiresAt: Date.now() + 60 * 60_000,
      })

    expect(await resolveDirectSubmitMedia(validUrl)).toEqual({
      url: 'aip-media:media-1',
      promoted: true,
      cacheHit: false,
    })
    evictDirectSubmitMedia([validUrl])
    expect(await resolveDirectSubmitMedia(validUrl)).toEqual({
      url: 'aip-media:media-2',
      promoted: true,
      cacheHit: false,
    })
  })

  it('cancels background warmup timer once foreground submit attaches', async () => {
    vi.useFakeTimers()
    const dataUrl = makeLargePngDataUrl(30)
    let observedSignal: AbortSignal | undefined
    let resolveUpload!: (value: { id: string; sha256: string; leaseExpiresAt: number }) => void
    state.uploadSpy.mockImplementation((_url: string, opts: { signal: AbortSignal }) => {
      observedSignal = opts.signal
      return new Promise((resolve) => {
        resolveUpload = resolve
      })
    })

    warmDirectSubmitMedia([dataUrl], { compress: false })
    vi.advanceTimersByTime(DIRECT_SUBMIT_UPLOAD_TIMEOUT_MS - 1_000)

    const pending = resolveDirectSubmitMedia(dataUrl, { timeoutMs: 20_000 })
    // Passing original background deadline must NOT abort foreground takeover.
    vi.advanceTimersByTime(5_000)
    expect(observedSignal?.aborted).toBe(false)

    resolveUpload({
      id: 'media-takeover',
      sha256: 't',
      leaseExpiresAt: Date.now() + 60 * 60_000,
    })
    expect(await pending).toEqual({
      url: 'aip-media:media-takeover',
      promoted: true,
      cacheHit: true,
    })
  })

  it('caps bulk warmups and active background uploads so foreground slots stay free', () => {
    state.uploadSpy.mockImplementation(() => new Promise(() => {}))
    const fiveUrls = [1, 2, 3, 4, 5].map((i) => makeLargePngDataUrl(40 + i))
    warmDirectSubmitMedia(fiveUrls, { compress: false })
    expect(state.uploadSpy).not.toHaveBeenCalled()

    const fourUrls = fiveUrls.slice(0, 4)
    warmDirectSubmitMedia(fourUrls, { compress: false })
    expect(state.uploadSpy).toHaveBeenCalledTimes(2)
  })

  it('actively aborts in-flight warmup and clears cache on A -> B -> A account switch', async () => {
    const dataUrl = makeLargePngDataUrl(50)
    let firstSignal: AbortSignal | undefined
    state.uploadSpy
      .mockImplementationOnce((_url: string, opts: { signal: AbortSignal }) => {
        firstSignal = opts.signal
        return new Promise(() => {})
      })
      .mockResolvedValueOnce({
        id: 'media-user-a-fresh',
        sha256: 'b',
        leaseExpiresAt: Date.now() + 60 * 60_000,
      })

    warmDirectSubmitMedia([dataUrl], { compress: false })
    expect(firstSignal?.aborted).toBe(false)

    switchScope('media:user-b')
    expect(firstSignal?.aborted).toBe(true)

    switchScope('media:user-a')
    expect(await resolveDirectSubmitMedia(dataUrl)).toEqual({
      url: 'aip-media:media-user-a-fresh',
      promoted: true,
      cacheHit: false,
    })
    expect(state.uploadSpy).toHaveBeenCalledTimes(2)
  })

  it('does not cache failed warmups so subsequent submit can retry', async () => {
    const dataUrl = makeLargePngDataUrl(60)
    state.uploadSpy.mockRejectedValueOnce(new Error('network_down')).mockResolvedValueOnce({
      id: 'media-retry-ok',
      sha256: 'c',
      leaseExpiresAt: Date.now() + 60 * 60_000,
    })

    warmDirectSubmitMedia([dataUrl], { compress: false })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(await resolveDirectSubmitMedia(dataUrl)).toEqual({
      url: 'aip-media:media-retry-ok',
      promoted: true,
      cacheHit: false,
    })
    expect(state.uploadSpy).toHaveBeenCalledTimes(2)
  })

  it('falls back and aborts signal when single caller times out', async () => {
    const dataUrl = makeLargePngDataUrl(70)
    let observedSignal: AbortSignal | undefined
    state.uploadSpy.mockImplementation((_url: string, opts: { signal: AbortSignal }) => {
      observedSignal = opts.signal
      return new Promise(() => {})
    })

    const result = await resolveDirectSubmitMedia(dataUrl, { timeoutMs: 20 })
    expect(result).toEqual({ url: dataUrl, promoted: false, cacheHit: false })
    expect(observedSignal?.aborted).toBe(true)
  })

  it('respects server uploadConcurrency budget and gates compression when full', async () => {
    state.uploadSpy.mockImplementation(() => new Promise(() => {}))
    const urls = [1, 2, 3].map((i) => makeLargePngDataUrl(80 + i))

    // uploadConcurrency = 1 disables background warmup completely (leaves the sole slot for foreground).
    state.uploadConcurrency = 1
    warmDirectSubmitMedia([urls[0]!])
    expect(state.compressSpy).not.toHaveBeenCalled()
    expect(state.uploadSpy).not.toHaveBeenCalled()

    // uploadConcurrency = 2 allows only 1 background warmup slot and skips compressing excess items.
    state.uploadConcurrency = 2
    warmDirectSubmitMedia([urls[0]!, urls[1]!])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state.compressSpy).toHaveBeenCalledTimes(1)
    expect(state.uploadSpy).toHaveBeenCalledTimes(1)

    // Subsequent warmup while full must not start extra compression.
    warmDirectSubmitMedia([urls[2]!])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state.compressSpy).toHaveBeenCalledTimes(1)
    expect(state.uploadSpy).toHaveBeenCalledTimes(1)
  })

  it('does not undercount new generation warmup budget when old aborted upload settles late', async () => {
    let rejectOld!: (err: Error) => void
    state.uploadSpy
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectOld = reject
          }),
      )
      .mockImplementation(() => new Promise(() => {}))

    const [a, b, c, d] = [1, 2, 3, 4].map((i) => makeLargePngDataUrl(90 + i))
    warmDirectSubmitMedia([a!], { compress: false })
    expect(state.uploadSpy).toHaveBeenCalledTimes(1)

    // Switch account while old warmup promise is still unsettled.
    switchScope('media:user-b')
    warmDirectSubmitMedia([b!, c!], { compress: false })
    expect(state.uploadSpy).toHaveBeenCalledTimes(3)

    // Old warmup settles late; must NOT decrement new generation's in-flight counter.
    rejectOld(new Error('aborted'))
    await new Promise((resolve) => setTimeout(resolve, 0))

    // New generation is still at MAX_WARMUP_IN_FLIGHT (2), so a 3rd warmup must be rejected.
    warmDirectSubmitMedia([d!], { compress: false })
    expect(state.uploadSpy).toHaveBeenCalledTimes(3)
  })

  it('gives background slots to large images before small ones', async () => {
    state.uploadSpy.mockImplementation(() => new Promise(() => {}))
    const largeC = makeLargePngDataUrl(99)

    // Budget is 2, batch has 3 images: the large one must not lose its slot to the small ones.
    warmDirectSubmitMedia([SMALL_A, SMALL_B, largeC])
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(state.uploadSpy).toHaveBeenCalledTimes(2)
    expect(state.uploadSpy.mock.calls[0]?.[0]).toBe(largeC)
  })

  it('reuses a warmed small image on submit', async () => {
    state.uploadSpy.mockResolvedValue({ id: 'small-1', leaseExpiresAt: Date.now() + 60 * 60_000 })
    warmDirectSubmitMedia([SMALL_A])
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(await resolveDirectSubmitMedia(SMALL_A)).toEqual({
      url: 'aip-media:small-1',
      promoted: true,
      cacheHit: true,
    })
    expect(state.uploadSpy).toHaveBeenCalledTimes(1)
  })

  it('inlines a small image without waiting, then reuses it on the next submit', async () => {
    let finish!: (value: { id: string; leaseExpiresAt: number }) => void
    state.uploadSpy.mockImplementation(() => new Promise((resolve) => (finish = resolve)))

    const inline = { url: SMALL_A, promoted: false, cacheHit: false }
    expect(await resolveDirectSubmitMedia(SMALL_A)).toEqual(inline)
    // Still uploading: a second submit neither waits nor starts another upload.
    expect(await resolveDirectSubmitMedia(SMALL_A)).toEqual(inline)
    expect(state.uploadSpy).toHaveBeenCalledTimes(1)

    finish({ id: 'small-1', leaseExpiresAt: Date.now() + 60 * 60_000 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await resolveDirectSubmitMedia(SMALL_A)).url).toBe('aip-media:small-1')
  })
})

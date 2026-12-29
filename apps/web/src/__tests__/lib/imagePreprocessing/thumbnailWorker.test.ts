import { afterEach, expect, it, vi } from 'vitest'
import { thumbnailSize } from '../../../lib/imagePreprocessing/thumbnail'

class Decoder {
  static requests: { source: Blob; finish: (thumbnail: string | null) => void }[] = []
  static closed = 0
  onmessage!: (event: { data: { thumbnailDataUrl: string } | null }) => void
  postMessage(source: Blob) {
    const receive = this.onmessage
    Decoder.requests.push({
      source,
      finish: (url) => receive({ data: url ? { thumbnailDataUrl: url } : null }),
    })
  }
  terminate() {
    Decoder.closed++
  }
}

async function setup() {
  vi.useFakeTimers()
  vi.stubGlobal('OffscreenCanvas', class {})
  vi.stubGlobal('createImageBitmap', vi.fn())
  vi.stubGlobal('Worker', Decoder)
  return import('../../../lib/imagePreprocessing/thumbnailWorker')
}

afterEach(() => {
  Decoder.requests = []
  Decoder.closed = 0
  vi.resetModules()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('does not race a large image with the next decode or mix up responses', async () => {
  const { renderThumbnailInWorker } = await setup()
  const first = renderThumbnailInWorker(new Blob(['one']))
  const second = renderThumbnailInWorker(new Blob(['two']))
  await vi.advanceTimersByTimeAsync(0)
  expect(Decoder.requests).toHaveLength(1)
  expect(await Decoder.requests[0]!.source.text()).toBe('one')
  Decoder.requests[0]!.finish(null)
  expect(await first).toBeNull()
  await vi.advanceTimersByTimeAsync(0)
  expect(await Decoder.requests[1]!.source.text()).toBe('two')
  Decoder.requests[1]!.finish('data:image/webp;base64,YQ==')
  expect(await second).toEqual({ thumbnailDataUrl: 'data:image/webp;base64,YQ==' })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(Decoder.closed).toBe(1)
})

it('releases queued images to the fallback when a worker stops responding', async () => {
  const { renderThumbnailInWorker } = await setup()
  const results = Promise.all(['a', 'b'].map((s) => renderThumbnailInWorker(new Blob([s]))))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(await results).toEqual([null, null])
  expect(Decoder.closed).toBe(1)
  Decoder.requests[0]!.finish('stale')
  expect(await renderThumbnailInWorker(new Blob(['c']))).toBeNull()
})

it('scales oriented images, keeps thin edges drawable and never enlarges small inputs', () => {
  expect(thumbnailSize(2160, 3840)).toEqual({ width: 405, height: 720 })
  expect(thumbnailSize(8192, 1)).toEqual({ width: 720, height: 1 })
  expect(thumbnailSize(11, 21)).toEqual({ width: 11, height: 21 })
})

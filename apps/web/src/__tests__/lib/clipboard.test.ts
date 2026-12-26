// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { copyDeferredImage } from '../../lib/clipboard'

it('starts clipboard write before the original has finished loading', async () => {
  let finish!: (image: Blob) => void
  const original = new Promise<Blob>((resolve) => {
    finish = resolve
  })
  const write = vi.fn(async (items: { data: Record<string, Promise<Blob>> }[]) => {
    await items[0]!.data['image/png']
  })
  vi.stubGlobal('navigator', { clipboard: { write } })
  vi.stubGlobal(
    'ClipboardItem',
    class {
      constructor(readonly data: Record<string, Promise<Blob>>) {}
    },
  )
  try {
    const copied = copyDeferredImage(() => original)
    expect(write).toHaveBeenCalledTimes(1)
    const image = new Blob(['pixels'], { type: 'image/png' })
    finish(image)
    await copied
    expect(await write.mock.calls[0]![0][0]!.data['image/png']).toBe(image)
  } finally {
    vi.unstubAllGlobals()
  }
})

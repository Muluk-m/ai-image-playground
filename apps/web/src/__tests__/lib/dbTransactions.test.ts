// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { webcrypto } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { setClientStorageScope } from '../../lib/authScope'
import {
  dbTransaction,
  getAllImages,
  getCachedMedia,
  getImageRow,
  getStoredImageThumbnail,
  putImage,
  STORE_MEDIA,
  storeImage,
} from '../../lib/db'
import {
  clearImageCaches,
  ensureImageCached,
  getCachedImage,
  peekImagePreview,
  prepareGeneratedPreview,
  storeGeneratedImages,
} from '../../lib/imageCache'
import { loadLocalOriginal } from '../../lib/imageSource'

it('persists only the downloaded range and reads both legacy and binary originals', async () => {
  setClientStorageScope('binary-output-roundtrip')
  vi.stubGlobal('crypto', webcrypto)
  // jsdom 不解码图片，显式模拟无效图片的解码失败，原始字节仍须可读。
  vi.stubGlobal(
    'Image',
    class {
      onerror?: () => void
      set src(_url: string) {
        this.onerror?.()
      }
    },
  )
  try {
    const bytes = Uint8Array.of(255, 1, 2, 3, 254).subarray(1, 4)
    const image = { bytes, mime: 'image/png' }
    const { outputIds } = await storeGeneratedImages([image, image])
    const id = outputIds[0]!
    expect(outputIds[1]).toBe(id)
    const row = await getImageRow(id)
    if (!row || !('bytes' in row)) throw new Error('binary result missing')
    expect(Array.from(new Uint8Array(row.bytes.buffer))).toEqual([1, 2, 3])
    expect(getCachedImage(id)).toBeUndefined()
    expect(await loadLocalOriginal(id)).toMatchObject({ type: 'image/png', size: 3 })
    await putImage({ id: 'old', dataUrl: 'data:image/webp;base64,BA==' })
    expect(await loadLocalOriginal('old')).toBe('data:image/webp;base64,BA==')
    expect(await getAllImages()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id, dataUrl: 'data:image/png;base64,AQID' }),
        expect.objectContaining({ id: 'old', dataUrl: 'data:image/webp;base64,BA==' }),
      ]),
    )
    expect(await ensureImageCached(id)).toBe('data:image/png;base64,AQID')
  } finally {
    clearImageCaches()
    setClientStorageScope(null)
    vi.unstubAllGlobals()
  }
})

it.each([
  'unsupported',
  'worker-error',
])('shares the first decoded thumbnail with storage after %s', async (mode) => {
  setClientStorageScope(`first-decoded-thumbnail-${mode}`)
  if (mode === 'worker-error') {
    vi.stubGlobal('OffscreenCanvas', class {})
    vi.stubGlobal('createImageBitmap', vi.fn())
    vi.stubGlobal(
      'Worker',
      class {
        onerror?: () => void
        postMessage() {
          this.onerror?.()
        }
        terminate() {}
      },
    )
  }
  vi.stubGlobal('crypto', webcrypto)
  const src = 'data:image/webp;base64,dGh1bWI='
  const revoke = vi.fn()
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:preview', revokeObjectURL: revoke })
  vi.stubGlobal(
    'Image',
    class {
      naturalWidth = 1024
      naturalHeight = 768
      onload?: () => void
      set src(_url: string) {
        this.onload?.()
      }
    },
  )
  const context = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(src)
  try {
    const image = { bytes: Uint8Array.of(1, 2), mime: 'image/png' }
    expect((await prepareGeneratedPreview(image)).thumbnailDataUrl).toBe(src)
    expect(await getAllImages()).toEqual([])
    const { outputIds } = await storeGeneratedImages([image])
    const id = outputIds[0]!
    expect(await getStoredImageThumbnail(id)).toMatchObject({ thumbnailDataUrl: src })
    expect(peekImagePreview(id)).toEqual({ url: src, width: 1024, height: 768 })
    expect(encode).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith('blob:preview')
  } finally {
    context.mockRestore()
    encode.mockRestore()
    clearImageCaches()
    setClientStorageScope(null)
    vi.unstubAllGlobals()
  }
})

it('rejects when a successful write request is followed by a transaction abort', async () => {
  setClientStorageScope('transaction-commit-before-success')
  const id = 'aborted-preview'
  let requestSucceeded = false
  try {
    await expect(
      dbTransaction(STORE_MEDIA, 'readwrite', (store) => {
        const request = store.put({ id, bytes: 3, data: Uint8Array.from([1, 2, 3]).buffer })
        request.addEventListener('success', () => {
          requestSucceeded = true
          store.transaction.abort()
        })
        return request
      }),
    ).rejects.toThrow('storage_transaction_aborted')
    expect(requestSucceeded).toBe(true)
    expect(await getCachedMedia(id)).toBeUndefined()
    await expect(
      dbTransaction(STORE_MEDIA, 'readwrite', (store) => store.put({ id })),
    ).resolves.toBe(id)
    expect(await getCachedMedia(id)).toMatchObject({ id })
  } finally {
    setClientStorageScope(null)
  }
})

it('does not store the previous account image after switching accounts during thumbnail decoding', async () => {
  const decoding: Array<{ onerror?: () => void }> = []
  vi.stubGlobal(
    'Image',
    class {
      onerror?: () => void
      src = ''
      constructor() {
        decoding.push(this)
      }
    },
  )
  setClientStorageScope('candidate-old-account')
  try {
    const storing = storeImage('data:image/png;base64,aGVsbG8=', 'generated').catch(
      (error) => error,
    )
    await vi.waitFor(() => expect(decoding).toHaveLength(1))
    setClientStorageScope('candidate-new-account')
    decoding[0]!.onerror!()
    expect((await storing).message).toBe('account_changed')
    expect(await getAllImages()).toEqual([])
    setClientStorageScope('candidate-old-account')
    expect(await getAllImages()).toEqual([])
  } finally {
    setClientStorageScope(null)
    vi.unstubAllGlobals()
  }
})

it('returns cached media without an unhandled rejection when the recency write aborts', async () => {
  setClientStorageScope('media-touch-abort')
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const media = {
      id: 'm:preview',
      data: new ArrayBuffer(1),
      contentType: 'image/png',
      bytes: 1,
      lastUsedAt: 1,
    }
    await dbTransaction(STORE_MEDIA, 'readwrite', (store) => store.put(media))
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new Error('storage_transaction_aborted')
    })
    await expect(getCachedMedia(media.id)).resolves.toMatchObject({ id: media.id })
    // 访问时间写入是 fire-and-forget，先等它真的发出（含 openDB 异步），再让已拒绝的 Promise
    // 走完 unhandledRejection 检查所在的宏任务，最后才断言没有未处理的拒绝。
    await vi.waitFor(() => expect(put).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', onUnhandled)
    vi.restoreAllMocks()
    setClientStorageScope(null)
  }
})

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import sharp from 'sharp'

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused'
process.env.PORT ||= '0'

const {
  archiveInputImages,
  archiveOutputImages,
  discardArchivedInputs,
  hydrateInputImages,
  ObjectStorageError,
  SourceImageFetchError,
} = await import('../../lib/imageArchive')
const { config } = await import('../../config')
const { durableGenerationInputs } = await import('../../lib/generationMedia')
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')
const { isRetryableError } = await import('../../lib/retry')
const { setObjectStoreForTesting } = await import('../../lib/objectStore')
const { InMemoryObjectStore } = await import('../helpers/inMemoryObjectStore')
const { forbidGlobalFetch, stubGlobalFetch } = await import('../helpers/upstreamStubs')

/** 8x8 纯色 JPEG，用来验证归档按魔数判定 mime 而不是信上游自报的字段。 */
const JPEG_8X8_BASE64 =
  '/9j/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABv/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJQBsmf/2Q=='

let store: InstanceType<typeof InMemoryObjectStore>
let restoreFetch: () => void

beforeEach(() => {
  store = new InMemoryObjectStore()
  setObjectStoreForTesting(store)
  restoreFetch = forbidGlobalFetch()
})

afterEach(() => {
  setObjectStoreForTesting()
  restoreFetch()
})

it('strips strict execution metadata instead of sending it to an upstream', async () => {
  expect(
    await hydrateInputImages({
      prompt: 'premium image',
      size: '2048x2048',
      strict_image_request: true,
    }),
  ).toEqual({ prompt: 'premium image', size: '2048x2048' })
})

describe('archiveInputImages', () => {
  it('rejects an ICO file masquerading as PNG before submitting to the model', async () => {
    const ico = Buffer.from([0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 0, 0])
    await expect(
      archiveInputImages('task-ico', {
        prompt: 'edit',
        input_images: [`data:image/png;base64,${ico.toString('base64')}`],
      }),
    ).rejects.toThrow('参考图是 ICO 格式')
    expect(store.objects.size).toBe(0)
  })

  it('uses the actual image MIME for a mislabeled reference and hydrates old references', async () => {
    const jpeg = Buffer.from(JPEG_8X8_BASE64, 'base64')
    const request = await archiveInputImages('task-jpeg', {
      prompt: 'edit',
      input_images: [`data:image/png;base64,${jpeg.toString('base64')}`],
    })
    expect(request.input_images?.[0]).toEqual({ object: 'task-jpeg/in/0', mime: 'image/jpeg' })
    expect(store.objects.get('task-jpeg/in/0')?.contentType).toBe('image/jpeg')

    const old = await hydrateInputImages({
      prompt: 'edit',
      input_images: [{ object: 'task-jpeg/in/0', mime: 'image/png' }],
    })
    expect(old.input_images?.[0]).toBe(`data:image/jpeg;base64,${JPEG_8X8_BASE64}`)
  })

  it('writes durable inputs once, in order, and reads them back from durable storage', async () => {
    const durable = Object.assign(new InMemoryObjectStore(), {
      sign: (key: string) => `https://storage.example.test/${key}`,
    })
    setDurableMediaStoreForTesting(durable)
    try {
      const images = await Promise.all(
        ['#ff0000', '#00ff00', '#0000ff', '#ffffff', '#000000'].map(async (background) => {
          const png = await sharp({ create: { width: 2, height: 2, channels: 4, background } })
            .png()
            .toBuffer()
          return `data:image/png;base64,${png.toString('base64')}`
        }),
      )
      const request = await archiveInputImages(
        'task-durable',
        { prompt: 'edit', input_images: images.slice(0, 4), mask: images[4]! },
        { durable: true },
      )
      expect(request.input_images).toEqual(
        [0, 1, 2, 3].map((index) => ({
          object: `task-durable/in/${index}`,
          mime: 'image/png',
          store: 'durable',
        })),
      )
      expect(request.mask).toEqual({
        object: 'task-durable/in/4',
        mime: 'image/png',
        store: 'durable',
      })
      expect(store.objects.size).toBe(0)
      expect(durable.objects.has('pending-inputs/task-durable')).toBe(true)

      const hydrated = await hydrateInputImages(request)
      expect(hydrated.input_images).toEqual(images.slice(0, 4))
      expect(hydrated.mask).toBe(images[4])
    } finally {
      setDurableMediaStoreForTesting()
    }
  })
})

describe('durable input lifecycle', () => {
  const image = `data:image/jpeg;base64,${JPEG_8X8_BASE64}`
  let durable: InstanceType<typeof InMemoryObjectStore>
  let syncEnabled: boolean | undefined
  let imageLimit: number | undefined
  const operator = config.operator as unknown as {
    capabilities: Record<string, boolean>
    quotas: Record<string, number>
  }

  beforeEach(() => {
    durable = new InMemoryObjectStore()
    setDurableMediaStoreForTesting(Object.assign(durable, { sign: (key: string) => key }))
    syncEnabled = operator.capabilities['accounts:sync']
    imageLimit = operator.quotas['sync:asset-image-bytes']
    operator.capabilities['accounts:sync'] = true
  })

  afterEach(() => {
    operator.capabilities['accounts:sync'] = syncEnabled ?? false
    operator.quotas['sync:asset-image-bytes'] = imageLimit ?? 0
    setDurableMediaStoreForTesting()
  })

  it('writes the recovery marker before any image', async () => {
    await archiveInputImages('t', { prompt: 'p', input_images: [image, image] }, { durable: true })
    expect(durable.events[0]).toBe('write:pending-inputs/t')
  })

  it('stores nothing when the marker cannot be written', async () => {
    durable.writeFailuresRemaining = Number.POSITIVE_INFINITY
    await expect(
      archiveInputImages('t', { prompt: 'p', input_images: [image] }, { durable: true }),
    ).rejects.toBeInstanceOf(ObjectStorageError)
    expect(durable.events.some((event) => event.startsWith('write:t/'))).toBe(false)
  })

  it('refuses an oversized input before storing or generating anything', async () => {
    operator.quotas['sync:asset-image-bytes'] = 10
    await expect(
      archiveInputImages('t', { prompt: 'p', input_images: [image] }, { durable: true }),
    ).rejects.toBeInstanceOf(TypeError)
    expect(durable.events).toEqual([])
  })

  it('waits for in-flight writes before reporting a failed one', async () => {
    const write = durable.write.bind(durable)
    let slowLanded = false
    durable.write = async (key, bytes, type) => {
      if (key === 't/in/0') throw new Error('storage down')
      if (key === 't/in/1') {
        await Bun.sleep(500)
        slowLanded = true
      }
      return write(key, bytes, type)
    }
    await expect(
      archiveInputImages('t', { prompt: 'p', input_images: [image, image] }, { durable: true }),
    ).rejects.toBeInstanceOf(ObjectStorageError)
    expect(slowLanded).toBe(true)
  })

  it('clears both stores and keeps the marker when durable deletion fails', async () => {
    await store.write('t/in/0', new Uint8Array(1), 'image/png')
    await archiveInputImages('t', { prompt: 'p', input_images: [image] }, { durable: true })
    durable.deleteFailuresRemaining = 1
    await discardArchivedInputs('t')
    expect(store.objects.size).toBe(0)
    expect(durable.objects.has('pending-inputs/t')).toBe(true)
    await discardArchivedInputs('t')
    expect(durable.objects.size).toBe(0)
  })

  it('does not touch storage again for inputs that are already durable', async () => {
    const request = await archiveInputImages(
      't',
      { prompt: 'p', input_images: [image] },
      { durable: true },
    )
    durable.events.length = 0
    expect(await durableGenerationInputs(request)).toBe(request)
    expect([...durable.events, ...store.events]).toEqual([])
  })

  it('skips pending marker and object writes when all durable inputs are pre-archived', async () => {
    const preRef = {
      store: 'durable' as const,
      object: 'objects/u1/m1/v1/original',
      mime: 'image/jpeg',
      media_id: 'm1',
    }
    const jpegBytes = Buffer.from(JPEG_8X8_BASE64, 'base64')
    await durable.write(preRef.object, new Uint8Array(jpegBytes), 'image/jpeg')
    durable.events.length = 0

    const archived = await archiveInputImages(
      'task-zc',
      { prompt: 'p', input_images: ['aip-media:m1'] },
      {
        durable: true,
        preArchivedInputs: new Map([[0, { ref: preRef, sha256: 'a'.repeat(64) }]]),
      },
    )
    expect(archived.input_images).toEqual([preRef])
    expect(durable.events).toEqual([])
    expect(store.events).toEqual([])

    const hydrated = await hydrateInputImages(archived)
    expect(hydrated.input_images).toEqual([image])
  })

  it('archives only non-pre-archived inputs in mixed requests while preserving index order', async () => {
    const preRef = {
      store: 'durable' as const,
      object: 'objects/u1/m2/v1/original',
      mime: 'image/png',
      media_id: 'm2',
    }
    const archived = await archiveInputImages(
      'task-mixed',
      { prompt: 'p', input_images: ['aip-media:m2', image] },
      {
        durable: true,
        preArchivedInputs: new Map([[0, { ref: preRef, sha256: 'b'.repeat(64) }]]),
      },
    )
    expect(archived.input_images).toEqual([
      preRef,
      { object: 'task-mixed/in/1', mime: 'image/jpeg', store: 'durable' },
    ])
    expect(durable.events).toEqual(['write:pending-inputs/task-mixed', 'write:task-mixed/in/1'])
    expect(durable.objects.has('task-mixed/in/0')).toBe(false)
  })
})

describe('archiveOutputImages openai-compat', () => {
  it('archives readable GIF bytes as GIF even when the upstream declares PNG', async () => {
    const gif = await sharp({
      create: { width: 2, height: 2, channels: 4, background: '#ff0000' },
    })
      .gif()
      .toBuffer()
    const payload = {
      output_format: 'png',
      data: [{ b64_json: gif.toString('base64'), mime: 'image/png' }],
    }
    const archived = await archiveOutputImages('task-gif', 'openai-compat', payload)
    expect(archived.data).toEqual([{ object: 'task-gif/out/0', mime: 'image/gif' }])
    const stored = store.objects.get('task-gif/out/0')!
    expect(stored.contentType).toBe('image/gif')
    expect(Buffer.from(stored.bytes).equals(gif)).toBe(true)
    expect((await sharp(stored.bytes).metadata()).format).toBe('gif')
  })

  it('Grok 的 { b64_json, mime_type } 结果直接落库，不回源取图', async () => {
    const jpeg = Buffer.from(JPEG_8X8_BASE64, 'base64')
    const payload = { data: [{ b64_json: JPEG_8X8_BASE64, mime_type: 'image/jpeg' }] }

    const archived = (await archiveOutputImages('task-grok', 'openai-compat', payload)) as {
      data: Array<Record<string, unknown>>
    }

    const item = archived.data[0]!
    expect(item.object).toBe('task-grok/out/0')
    // mime 由字节魔数判定，不信上游自报的 mime_type。
    expect(item.mime).toBe('image/jpeg')
    expect(item.b64_json).toBeUndefined()
    const stored = store.objects.get('task-grok/out/0')!
    expect(stored.contentType).toBe('image/jpeg')
    expect(Buffer.from(stored.bytes).equals(jpeg)).toBe(true)
  })
})

describe('archiveOutputImages 回源取图', () => {
  const urlPayload = () => ({ data: [{ url: 'https://imgen.example/a.png' }] })

  it('源站非 2xx 归 SourceImageFetchError，判为可重试', async () => {
    restoreFetch()
    restoreFetch = stubGlobalFetch(() => new Response('forbidden', { status: 403 }))

    const error = await archiveOutputImages('task-403', 'openai-compat', urlPayload()).catch(
      (e) => e,
    )

    expect(error).toBeInstanceOf(SourceImageFetchError)
    expect(error.message).toContain('source image HTTP 403')
    expect(isRetryableError(error)).toBe(true)
  })

  it('回源 fetch 抛网络错也归 SourceImageFetchError', async () => {
    restoreFetch()
    restoreFetch = stubGlobalFetch(() => {
      throw new TypeError('Failed to fetch')
    })

    const error = await archiveOutputImages('task-net', 'openai-compat', urlPayload()).catch(
      (e) => e,
    )

    expect(error).toBeInstanceOf(SourceImageFetchError)
    expect(isRetryableError(error)).toBe(true)
  })

  it('对象存储写入失败仍是不可重试的 ObjectStorageError', async () => {
    store.writeFailuresRemaining = 10

    const error = await archiveOutputImages('task-write', 'openai-compat', {
      data: [{ b64_json: JPEG_8X8_BASE64 }],
    }).catch((e) => e)

    expect(error).toBeInstanceOf(ObjectStorageError)
    expect(error).not.toBeInstanceOf(SourceImageFetchError)
    expect(isRetryableError(error)).toBe(false)
  })
})

describe('hydrateInputImages 的源视频', () => {
  it('把源片引用读成 data URI，其余视频字段原样保留', async () => {
    const bytes = Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
    await store.write('src/out/0', bytes, 'video/mp4')

    const hydrated = await hydrateInputImages({
      prompt: 'p',
      video: {
        duration_seconds: 3,
        aspect_ratio: '16:9',
        resolution: '720p',
        mode: 'extend',
        source_task_id: 'src',
        source_output_index: 0,
        source_video: { object: 'src/out/0', mime: 'video/mp4' },
      },
    })

    expect(hydrated.video).toEqual({
      duration_seconds: 3,
      aspect_ratio: '16:9',
      resolution: '720p',
      mode: 'extend',
      source_task_id: 'src',
      source_output_index: 0,
      source_video: `data:video/mp4;base64,${Buffer.from(bytes).toString('base64')}`,
    })
  })
})

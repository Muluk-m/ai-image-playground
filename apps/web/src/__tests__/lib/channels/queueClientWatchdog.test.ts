import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BuiltinEdgeProfile, PublicChannel } from '../../../lib/channels/types'

/**
 * 轮询与取图的超时、兜底：半死连接上的请求既不报错也不返回，不能让卡片一直转。
 * 全部用假定时器；挂住的请求用「永不 resolve、也不理会 signal」的 Promise 模拟最坏情况。
 */
const reportClientError = vi.fn()

const channel = {
  id: 'test-openai-queue',
  kind: 'openai-queue',
  label: 'test',
  bffBaseUrl: 'https://bff.example.com',
  provider: 'openai-compat',
  models: [{ id: 'gpt-image-1', label: 'gpt-image-1' }],
  defaultModel: 'gpt-image-1',
  defaults: {},
} as unknown as PublicChannel
const profile = { selectedModelId: 'gpt-image-1' } as unknown as BuiltinEdgeProfile

function storageShim(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => void store.delete(key),
    setItem: (key: string, value: string) => void store.set(key, value),
  }
}

const opts = (extra: Record<string, unknown> = {}) =>
  ({
    prompt: 'a cat',
    params: {
      size: 'auto',
      quality: 'auto',
      output_format: 'png',
      output_compression: null,
      moderation: 'auto',
      n: 1,
    },
    inputImageDataUrls: [],
    maskDataUrl: undefined,
    clientRequestId: 'req-aaaa-bbbb-cccc',
    ...extra,
  }) as never

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const hang = () => new Promise<Response>(() => {})
const completed = {
  request_id: 'rid-1',
  status: 'completed',
  result: { images: [{ index: 0, mime: 'image/png', size_bytes: 3 }] },
}
/** GET /result 的形状：images 在顶层（/status 的内联在 result 里）。 */
const resultCompleted = {
  request_id: 'rid-1',
  status: 'completed',
  images: [{ index: 0, mime: 'image/png', size_bytes: 3 }],
}
const pending = (phase: string) => ({ request_id: 'rid-1', status: 'in_progress', phase })
const imageResponse = () =>
  new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } })

type Handler = (n: number) => Promise<Response> | Response

/** 按 URL 路由 fetch，并记录每个端点被调了几次。 */
function routeFetch(routes: { status?: Handler; result?: Handler; image?: Handler }) {
  const counts = { status: 0, result: 0, image: 0 }
  const times: Record<'status' | 'result' | 'image', number[]> = {
    status: [],
    result: [],
    image: [],
  }
  const requests: { id: string | null; headers: Headers }[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const { pathname: url, searchParams } = new URL(String(input), 'https://app.example.com')
    if (url.endsWith('/submit')) return json({ request_id: 'rid-1', status: 'queued' })
    const key = url.endsWith('/status') ? 'status' : url.includes('/image/') ? 'image' : 'result'
    if (key !== 'image') {
      requests.push({ id: searchParams.get('pollRequestId'), headers: new Headers(init?.headers) })
    }
    counts[key] += 1
    times[key].push(Date.now())
    const handler = routes[key]
    if (!handler) throw new Error(`unexpected ${key} request`)
    return await handler(counts[key])
  })
  return { counts, times, requests }
}

async function load() {
  vi.doMock('../../../lib/errorReporting', () => ({ reportClientError }))
  return await import('../../../lib/channels/queueClient')
}

const stages = () => reportClientError.mock.calls.map((call) => call[2]?.stage)
const stagePostHog = () =>
  reportClientError.mock.calls.map((call) => [call[2]?.stage, call[3]?.posthog])

describe('队列轮询与取图的超时、兜底', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', storageShim())
    localStorage.setItem('image-playground.device_id', 'dev-aaaa-bbbb-cccc')
    vi.resetModules()
    reportClientError.mockReset()
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.doUnmock('../../../lib/errorReporting')
  })

  const directUrl = 'https://storage.example/output.png?signature=fixture'
  const directImage = { index: 0, mime: 'image/png', direct: { url: directUrl, bytes: 3 } }
  function directRoutes(download: () => Promise<Response> | Response, images = [directImage]) {
    const paths: string[] = []
    let directInit: RequestInit | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input) === directUrl) {
        paths.push('direct')
        directInit = init
        return download()
      }
      const url = new URL(String(input), 'https://app.example.com')
      if (url.pathname.endsWith('/submit')) return json({ request_id: 'rid-1', status: 'queued' })
      if (url.pathname.endsWith('/status') && url.searchParams.get('direct') === '1') {
        return json({ ...completed, result: { images } })
      }
      paths.push(url.pathname)
      return imageResponse()
    })
    return { paths, init: () => directInit }
  }

  function previewRoutes(
    original: () => Promise<Response> | Response,
    small: () => Promise<Response> | Response,
    proxy = small,
  ) {
    const paths: string[] = []
    const signals: AbortSignal[] = []
    const preview = { url: 'https://storage.example/preview.webp', bytes: 2 }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'https://app.example.com')
      if (url.pathname.endsWith('/submit')) return json({ request_id: 'rid-1', status: 'queued' })
      if (url.pathname.endsWith('/status'))
        return json({ ...completed, result: { images: [{ ...directImage, preview }] } })
      if (url.pathname.endsWith('/rid-1') && url.searchParams.get('direct') === '1')
        return json({ ...resultCompleted, images: [{ ...directImage, preview }] })
      paths.push(url.pathname)
      if (init?.signal) signals.push(init.signal)
      if (url.pathname === '/preview.webp') return small()
      if (url.pathname.endsWith('/preview/0')) return proxy()
      if (url.pathname.endsWith('/image/0')) return imageResponse()
      return original()
    })
    return { paths, signals }
  }
  const smallImage = () =>
    new Response(Uint8Array.of(8, 9), { headers: { 'content-type': 'image/webp' } })

  it('原图快速完成时没有额外预览流量', async () => {
    const { callQueueChannelApi } = await load()
    const { paths } = previewRoutes(imageResponse, smallImage)
    const done = callQueueChannelApi(opts({ onFirstImage: vi.fn() }), profile, channel)
    await vi.runAllTimersAsync()
    expect((await done).images).toEqual(['data:image/png;base64,AQID'])
    expect(paths).toEqual(['/output.png'])
  })

  it.each(['direct', 'proxy', 'failed'])('慢原图期间预览 %s，最终只交付原字节', async (source) => {
    const { callQueueChannelApi } = await load()
    let release!: (response: Response) => void
    const slow = new Promise<Response>((resolve) => {
      release = resolve
    })
    const { paths } = previewRoutes(
      () => slow,
      source === 'direct' ? smallImage : hang,
      source === 'failed' ? imageResponse : smallImage,
    )
    const onFirstImage = vi.fn()
    const done = callQueueChannelApi(opts({ onFirstImage }), profile, channel)
    await vi.advanceTimersByTimeAsync(3500)
    if (source === 'failed') expect(onFirstImage).not.toHaveBeenCalled()
    else
      expect(onFirstImage).toHaveBeenCalledWith({ bytes: Uint8Array.of(8, 9), mime: 'image/webp' })
    expect(paths.includes('/v1/queue/requests/rid-1/preview/0')).toBe(source !== 'direct')
    release(imageResponse())
    await vi.runAllTimersAsync()
    expect((await done).images).toEqual(['data:image/png;base64,AQID'])
    expect(onFirstImage).toHaveBeenCalledTimes(1)
  })

  it('刷新后重取已完成任务，内存无预览时先显示归档小图，再交付原件', async () => {
    const { reloadQueueImages } = await load()
    let release!: (response: Response) => void
    const slow = new Promise<Response>((resolve) => {
      release = resolve
    })
    previewRoutes(() => slow, smallImage)
    const onFirstImage = vi.fn()
    const done = reloadQueueImages('rid-1', onFirstImage)
    await vi.advanceTimersByTimeAsync(1500)
    expect(onFirstImage).toHaveBeenCalledWith({ bytes: Uint8Array.of(8, 9), mime: 'image/webp' })
    release(imageResponse())
    await vi.runAllTimersAsync()
    expect((await done).images).toEqual(['data:image/png;base64,AQID'])
    expect(onFirstImage).toHaveBeenCalledTimes(1)
  })

  it('切换账号时中止小图和原图，不用新账号代理取图', async () => {
    const { callQueueChannelApi } = await load()
    const { setClientStorageScope } = await import('../../../lib/authScope')
    const { paths, signals } = previewRoutes(hang, hang)
    const onFirstImage = vi.fn()
    const done = callQueueChannelApi(opts({ onFirstImage }), profile, channel)
    await vi.advanceTimersByTimeAsync(2200)
    const rejected = expect(done).rejects.toMatchObject({ cause: { name: 'AbortError' } })
    setClientStorageScope('next')
    await rejected
    await vi.runAllTimersAsync()
    expect(paths).toEqual(['/output.png', '/preview.webp'])
    expect(signals.map((s) => s.aborted)).toEqual([true, true])
    expect(onFirstImage).not.toHaveBeenCalled()
  })

  it('连续两次直下无进展后临时走代理，冷却结束恢复直下', async () => {
    const { callQueueChannelApi } = await load()
    const { paths } = directRoutes(hang)
    const send = async () => {
      const done = callQueueChannelApi(opts(), profile, channel)
      await vi.advanceTimersByTimeAsync(6000)
      expect((await done).images).toEqual(['data:image/png;base64,AQID'])
    }
    await send()
    await send()
    await send()
    expect(paths.filter((path) => path === 'direct')).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(45_000)
    await send()
    expect(paths.filter((path) => path === 'direct')).toHaveLength(3)
  })

  it('过半且持续进展的原图可以下载超过 12 秒而不重复取图', async () => {
    const { callQueueChannelApi } = await load()
    const { paths } = directRoutes(
      () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              for (let i = 0; i < 7; i++) {
                await new Promise((resolve) => setTimeout(resolve, 2000))
                controller.enqueue(Uint8Array.of(i))
              }
              controller.close()
            },
          }),
          { headers: { 'content-type': 'image/png' } },
        ),
      [{ ...directImage, direct: { url: directUrl, bytes: 7 } }],
    )
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.runAllTimersAsync()
    expect((await done).images).toEqual(['data:image/png;base64,AAECAwQFBg=='])
    expect(paths).toEqual(['direct'])
  })

  it.each([28_000, 40_000])('元信息耗时 %i ms，直连过半也给代理保留一半剩余时间', async (delay) => {
    const { callQueueChannelApi } = await load()
    const proxy = vi.fn(imageResponse)
    let metadataStarted = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'https://app.example.com')
      if (url.pathname.endsWith('/submit')) return json({ request_id: 'rid-1', status: 'queued' })
      if (url.pathname.endsWith('/status')) return json({ ...completed, result: undefined })
      if (url.pathname.endsWith('/rid-1')) {
        metadataStarted = performance.now()
        await new Promise((resolve) => setTimeout(resolve, delay))
        return json({
          ...resultCompleted,
          images: [{ ...directImage, direct: { url: directUrl, bytes: 100 } }],
        })
      }
      if (url.pathname.endsWith('/image/0')) return proxy()
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(50))
          const timer = setInterval(() => controller.enqueue(Uint8Array.of(1)), 2000)
          init?.signal?.addEventListener('abort', () => {
            clearInterval(timer)
            controller.close()
          })
        },
      })
      return new Response(body, { headers: { 'content-type': 'image/png' } })
    })
    const done = callQueueChannelApi(opts(), profile, {
      ...channel,
      defaults: { ...channel.defaults, timeout: 60 },
    })
    await vi.advanceTimersByTimeAsync(5000)
    const fallbackAt = metadataStarted + delay + (60_000 - delay) / 2
    await vi.advanceTimersByTimeAsync(fallbackAt - performance.now() - 100)
    expect(proxy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(proxy).toHaveBeenCalledTimes(1)
    expect((await done).images).toEqual(['data:image/png;base64,AQID'])
  })

  it('完成任务首轮代理无响应时提前重试原件', async () => {
    const { callQueueChannelApi } = await load()
    const { counts } = routeFetch({
      status: () => json(completed),
      image: (n) => (n === 1 ? hang() : imageResponse()),
    })
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(counts.image).toBe(2)
    expect((await done).images).toEqual(['data:image/png;base64,AQID'])
  })

  it('已归档原图直下不带登录凭据，不再经过队列图片接口', async () => {
    const { callQueueChannelApi } = await load()
    const { paths, init } = directRoutes(imageResponse)
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.runAllTimersAsync()
    expect((await done).images).toEqual(['data:image/png;base64,AQID'])
    expect(paths).toEqual(['direct'])
    expect(init()).toMatchObject({
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
    })
    expect(new Headers(init()?.headers).has('authorization')).toBe(false)
  })

  it.each([
    ['过期', () => json({}, 403)],
    ['断网', () => Promise.reject(new TypeError('network'))],
    ['无进展', hang],
    ['截断', () => new Response('ab', { headers: { 'content-type': 'image/png' } })],
    ['类型不符', () => new Response('abc')],
    ['超过归档长度', () => new Response('abcd', { headers: { 'content-type': 'image/png' } })],
  ] as const)('直下%s仅回退一次，不重提生成', async (_, download) => {
    const { callQueueChannelApi } = await load()
    const { paths } = directRoutes(download)
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.runAllTimersAsync()
    expect((await done).images).toEqual(['data:image/png;base64,AQID'])
    expect(paths).toEqual(['direct', '/v1/queue/requests/rid-1/image/0'])
    expect(stages()).toEqual([])
  })

  it.each([10, 600])('每 2 秒都有进展仍须给代理留时间（总期限 %i 秒）', async (timeout) => {
    const { callQueueChannelApi } = await load()
    const { paths, init } = directRoutes(() => {
      const body = new ReadableStream({
        start(controller) {
          const timer = setInterval(() => controller.enqueue(Uint8Array.of(1)), 2000)
          init()?.signal?.addEventListener('abort', () => {
            clearInterval(timer)
            controller.close()
          })
        },
      })
      return new Response(body, { headers: { 'content-type': 'image/png' } })
    }, [{ ...directImage, direct: { url: directUrl, bytes: 1000 } }])
    const done = callQueueChannelApi(opts(), profile, {
      ...channel,
      defaults: { ...channel.defaults, timeout },
    })
    await vi.advanceTimersByTimeAsync(timeout === 10 ? 6000 : 13_000)
    expect(paths).toEqual(['direct', '/v1/queue/requests/rid-1/image/0'])
    expect(init()?.signal?.aborted).toBe(true)
    expect((await done).images).toEqual(['data:image/png;base64,AQID'])
  })

  it('切换账号时终止正在直下的原图，不拿新会话回退', async () => {
    const { callQueueChannelApi } = await load()
    const { setClientStorageScope } = await import('../../../lib/authScope')
    const { paths, init } = directRoutes(hang)
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.advanceTimersByTimeAsync(1500)
    const rejected = expect(done).rejects.toMatchObject({ cause: { name: 'AbortError' } })
    setClientStorageScope('other-user')
    await rejected
    expect(init()?.signal?.aborted).toBe(true)
    expect(paths).toEqual(['direct'])
    setClientStorageScope(null)
  })

  it('第二张先下载好时立即预览一次，全部交付仍按原序', async () => {
    const { callQueueChannelApi } = await load()
    let release!: (response: Response) => void
    const slow = new Promise<Response>((resolve) => {
      release = resolve
    })
    directRoutes(
      () => slow,
      [
        directImage,
        { ...directImage, index: 1, direct: { url: 'http://unsafe.example/', bytes: 3 } },
      ],
    )
    const onFirstImage = vi.fn()
    const done = callQueueChannelApi(opts({ onFirstImage }), profile, channel)
    await vi.advanceTimersByTimeAsync(1500)
    expect(onFirstImage).toHaveBeenCalledWith({ bytes: Uint8Array.of(1, 2, 3), mime: 'image/png' })
    release(new Response('xyz', { headers: { 'content-type': 'image/png' } }))
    await vi.runAllTimersAsync()
    expect((await done).images).toEqual([
      'data:image/png;base64,eHl6',
      'data:image/png;base64,AQID',
    ])
    expect(onFirstImage).toHaveBeenCalledTimes(1)
  })

  it('多图中只有部分可直下时保留原始顺序', async () => {
    const { callQueueChannelApi } = await load()
    const { paths } = directRoutes(
      () => new Response('xyz', { headers: { 'content-type': 'image/png' } }),
      [
        directImage,
        { ...directImage, index: 1, direct: { url: 'http://unsafe.example/', bytes: 3 } },
      ],
    )
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.runAllTimersAsync()
    expect((await done).images).toEqual([
      'data:image/png;base64,eHl6',
      'data:image/png;base64,AQID',
    ])
    expect(paths).toEqual(['direct', '/v1/queue/requests/rid-1/image/1'])
  })

  it('状态请求挂住：10 s 超时后重试并完成，超时只上报一次', async () => {
    const { callQueueChannelApi } = await load()
    const { counts, times } = routeFetch({
      status: (n) => (n === 1 ? hang() : json(completed)),
      image: imageResponse,
    })
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.runAllTimersAsync()
    const result = await done

    expect(result.downloadedImages?.[0]?.bytes).toEqual(Uint8Array.of(1, 2, 3))
    expect(result.images).toEqual(['data:image/png;base64,AQID'])
    expect(counts.status).toBe(2)
    // 第二次请求发生在第一次超时（10 s）并退避之后，而不是永远等下去。
    expect(times.status[1]! - times.status[0]!).toBeGreaterThanOrEqual(10_000)
    expect(stages()).toEqual(['poll-timeout'])
    expect(reportClientError.mock.calls[0]![2]).toMatchObject({
      attempt: 1,
      headersMs: 10_000,
      failureKind: 'timeout',
      errorName: 'TimeoutError',
    })
    expect(reportClientError.mock.calls[0]![2].bodyMs).toBeUndefined()
  })

  it('连续超时不计入连续失败，不会因为超时放弃轮询', async () => {
    const { callQueueChannelApi } = await load()
    // 比 POLL_MAX_CONSECUTIVE_FAILURES（5）多：若超时被当成普通失败，这里会抛「连续失败」。
    const { counts } = routeFetch({
      status: (n) => (n <= 7 ? hang() : json(completed)),
      image: imageResponse,
    })
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.runAllTimersAsync()
    await expect(done).resolves.toMatchObject({ images: [expect.any(String)] })
    expect(counts.status).toBe(8)
  })

  it('读响应体时挂住也会超时：头已到、JSON 迟迟不来', async () => {
    const { callQueueChannelApi } = await load()
    const stuckBody = () =>
      new Response(
        new ReadableStream({
          start() {
            // 不 enqueue 也不 close：body 永远读不完。
          },
        }),
        { status: 200 },
      )
    const { counts } = routeFetch({
      status: (n) => {
        if (n !== 1) return json(completed)
        vi.advanceTimersByTime(275)
        return stuckBody()
      },
      image: imageResponse,
    })
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.runAllTimersAsync()
    await expect(done).resolves.toMatchObject({ images: [expect.any(String)] })
    expect(counts.status).toBe(2)
    expect(reportClientError.mock.calls[0]![2]).toMatchObject({
      headersMs: 275,
      bodyMs: 10_000,
      httpStatus: 200,
      failureKind: 'timeout',
    })
  })

  it.each([
    [
      'network',
      () => {
        throw new TypeError('Failed to fetch')
      },
      undefined,
      'TypeError',
    ],
    ['decode', () => new Response('{'), 200, 'SyntaxError'],
    ['http', () => json({}, 503), 503, 'Error'],
  ] as const)('区分 %s 失败和兜底查询，跨域 GET 不增加预检', async (failureKind, status, httpStatus, errorName) => {
    const { callQueueChannelApi } = await load()
    // 每例 resetModules 后要和 load() 使用同一个配置实例，静态导入会指向旧实例。
    const { getRuntimeConfig, _setRuntimeConfigForTesting } = await import(
      '../../../lib/runtimeConfig'
    )
    const config = getRuntimeConfig()
    _setRuntimeConfigForTesting({
      ...config,
      bff: { ...config.bff, baseUrl: 'https://bff.example.com' },
    })
    vi.stubGlobal('location', new URL('https://app.example.com/'))
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'hidden' }))
    const { requests } = routeFetch({
      status,
      result: () => json(resultCompleted),
      image: imageResponse,
    })
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.runAllTimersAsync()
    await done
    expect(requests).toHaveLength(4)
    expect(new Set(requests.map((r) => r.id)).size).toBe(4)
    for (const { id, headers } of requests) {
      expect(id).toMatch(/^[a-f0-9-]{36}$/)
      expect(headers.has('x-request-id')).toBe(false)
      expect(headers.has('traceparent')).toBe(false)
    }
    expect(reportClientError.mock.calls[0]![2]).toMatchObject({
      stage: 'poll-failing',
      attempt: 3,
      pollRequestId: requests[2]!.id,
      visibility: 'hidden',
      failureKind,
      httpStatus,
      errorName,
    })
    expect(reportClientError.mock.calls[1]![2]).toMatchObject({
      stage: 'watchdog-result',
      pollRequestId: requests[3]!.id,
      httpStatus: 200,
    })
  })

  it('响应头与响应体各有一个超时窗口：头慢、体也慢但各自不超 10 s，不会被误判挂住', async () => {
    const { callQueueChannelApi } = await load()
    const slow = () =>
      new Promise<Response>((resolve) =>
        setTimeout(
          () =>
            resolve(
              new Response(
                new ReadableStream({
                  start(controller) {
                    setTimeout(() => {
                      controller.enqueue(new TextEncoder().encode(JSON.stringify(completed)))
                      controller.close()
                    }, 8000)
                  },
                }),
                { status: 200 },
              ),
            ),
          6000,
        ),
      )
    const { counts } = routeFetch({ status: slow, image: imageResponse })
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.runAllTimersAsync()
    await expect(done).resolves.toMatchObject({ images: [expect.any(String)] })
    expect(counts.status).toBe(1)
    expect(reportClientError).not.toHaveBeenCalled()
  })

  it('取图挂住：60 s 无进展后重试并拿到图', async () => {
    const { fetchImageDataUrl } = await load()
    const { counts, times } = routeFetch({ image: (n) => (n === 1 ? hang() : imageResponse()) })
    const done = fetchImageDataUrl('https://bff.example.com', 'rid-1', 0, 'image/png')
    await vi.runAllTimersAsync()

    // No Content-Length: the unused tail of the download buffer must never reach storage.
    await expect(done).resolves.toBe('data:image/png;base64,AQID')
    expect(counts.image).toBe(2)
    expect(times.image[1]! - times.image[0]!).toBeGreaterThanOrEqual(60_000)
    expect(stagePostHog()).toEqual([['image-timeout', false]])
  })

  it('取图一直有数据进来就不算停滞：慢但持续的下载不会被超时打断', async () => {
    const { fetchImageDataUrl } = await load()
    const slowBody = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            for (let i = 0; i < 4; i += 1) {
              await new Promise((resolve) => setTimeout(resolve, 40_000))
              controller.enqueue(new Uint8Array([i]))
            }
            controller.close()
          },
        }),
        { status: 200, headers: { 'content-type': 'image/png' } },
      )
    const { counts } = routeFetch({ image: slowBody })
    const done = fetchImageDataUrl('https://bff.example.com', 'rid-1', 0, 'image/png')
    await vi.runAllTimersAsync()

    await expect(done).resolves.toMatch(/^data:image\/png;base64,/)
    expect(counts.image).toBe(1)
  })

  it('取图分片拼接：有无 content-length、超过初始缓冲，字节都完整', async () => {
    const { fetchImageDataUrl } = await load()
    const chunk = (fill: number) => new Uint8Array(600 * 1024).fill(fill)
    const body = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const fill of [1, 2, 3]) controller.enqueue(chunk(fill))
          controller.close()
        },
      })
    const total = 3 * 600 * 1024
    const decode = (url: string) => Buffer.from(url.split(',')[1]!, 'base64')
    const variants: Record<string, string>[] = [
      { 'content-type': 'image/png' },
      { 'content-type': 'image/png', 'content-length': String(total) },
      // 声明的长度小于实际（例如压缩前后不一致）也不能截断。
      { 'content-type': 'image/png', 'content-length': '10' },
      // 超过预分配上限（64 MiB）但仍在字节上限内的声明：不预分配，按实际读到的增长。
      { 'content-type': 'image/png', 'content-length': String(200 * 1024 * 1024) },
    ]
    for (const headers of variants) {
      vi.restoreAllMocks()
      routeFetch({ image: () => new Response(body(), { status: 200, headers }) })
      const bytes = decode(
        await fetchImageDataUrl('https://bff.example.com', 'rid-1', 0, 'image/png'),
      )
      expect(bytes.byteLength).toBe(total)
      expect([bytes[0], bytes[600 * 1024], bytes[total - 1]]).toEqual([1, 2, 3])
    }
  })

  it('取图超过字节上限（含声明偏小的 content-length）：中止读取并报错，不重试', async () => {
    const { fetchImageDataUrl } = await load()
    const body = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 3; i += 1) controller.enqueue(new Uint8Array(600))
          controller.close()
        },
      })
    const variants: Record<string, string>[] = [
      { 'content-type': 'image/png' },
      { 'content-type': 'image/png', 'content-length': '10' },
      { 'content-type': 'image/png', 'content-length': '999999' },
    ]
    for (const headers of variants) {
      vi.restoreAllMocks()
      const { counts } = routeFetch({
        image: () => new Response(body(), { status: 200, headers }),
      })
      await expect(
        fetchImageDataUrl('https://bff.example.com', 'rid-1', 0, 'image/png', undefined, {
          maxBytes: 1000,
        }),
      ).rejects.toThrow()
      expect(counts.image).toBe(1)
    }
  })

  it('取图重试退避期间调用方取消：立即停止，不再多发一轮请求', async () => {
    const { fetchImageDataUrl } = await load()
    const { counts } = routeFetch({
      image: () => {
        throw new TypeError('Failed to fetch')
      },
    })
    const controller = new AbortController()
    const done = expect(
      fetchImageDataUrl('https://bff.example.com', 'rid-1', 0, 'image/png', controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(100) // 已进入 500 ms 退避
    expect(counts.image).toBe(1)
    controller.abort()
    await vi.advanceTimersByTimeAsync(0)
    await done
    expect(counts.image).toBe(1)
  })

  it('取图服务端明确回错不重试；重试次数用尽后抛出', async () => {
    const { fetchImageDataUrl } = await load()
    const notFound = routeFetch({ image: () => json({ error: 'not_ready' }, 404) })
    await expect(
      fetchImageDataUrl('https://bff.example.com', 'rid-1', 0, 'image/png'),
    ).rejects.toThrow()
    expect(notFound.counts.image).toBe(1)
    expect(stagePostHog()).toEqual([['image-exhausted', true]])
    expect(reportClientError.mock.calls[0]?.[2]).toMatchObject({
      stage: 'image-exhausted',
      httpStatus: 404,
      failureKind: 'http',
    })

    vi.restoreAllMocks()
    reportClientError.mockReset()
    const timeoutThenHttp = routeFetch({
      image: (n) => (n === 1 ? hang() : json({ error: 'unavailable' }, 503)),
    })
    const failedAfterRetry = expect(
      fetchImageDataUrl('https://bff.example.com', 'rid-1', 0, 'image/png'),
    ).rejects.toThrow()
    await vi.runAllTimersAsync()
    await failedAfterRetry
    expect(timeoutThenHttp.counts.image).toBe(2)
    expect(stagePostHog()).toEqual([
      ['image-timeout', false],
      ['image-exhausted', true],
    ])
    expect(reportClientError.mock.calls[1]?.[2]).toMatchObject({
      stage: 'image-exhausted',
      attempt: 2,
      httpStatus: 503,
      failureKind: 'http',
    })

    vi.restoreAllMocks()
    reportClientError.mockReset()
    const hung = routeFetch({ image: hang })
    const done = expect(
      fetchImageDataUrl('https://bff.example.com', 'rid-1', 0, 'image/png', undefined, {
        attempts: 2,
      }),
    ).rejects.toThrow()
    await vi.runAllTimersAsync()
    await done
    expect(hung.counts.image).toBe(2)
    expect(stagePostHog()).toEqual([
      ['image-timeout', false],
      ['image-exhausted', true],
    ])
  })

  it('确认中停滞超过 30 s：兜底直接取 /result 并渲染完成', async () => {
    const { callQueueChannelApi } = await load()
    const phases: string[] = []
    const { counts, times } = routeFetch({
      // /status 一直回「确认中」，永远不给 completed。
      status: () => json(pending('confirming')),
      result: () => json(resultCompleted),
      image: imageResponse,
    })
    const done = callQueueChannelApi(
      opts({ onQueueStatus: (phase: string) => phases.push(phase) }),
      profile,
      channel,
    )
    await vi.runAllTimersAsync()
    const result = await done

    expect(result.images).toHaveLength(1)
    expect(counts.result).toBe(1)
    expect(phases[phases.length - 1]).toBe('confirming')
    // 第一次回「确认中」之后至少过了 30 s 才探测 /result。
    expect(times.result[0]! - times.status[0]!).toBeGreaterThanOrEqual(30_000)
    expect(stagePostHog()).toEqual([['watchdog-result', false]])
  })

  it('/status 一直挂住、生成中远超正常耗时：兜底 /result 仍能完成；没好（425）时继续轮询', async () => {
    const { callQueueChannelApi } = await load()
    const { counts } = routeFetch({
      status: hang,
      result: (n) => (n < 3 ? json({ error: 'task_not_ready' }, 425) : json(resultCompleted)),
      image: imageResponse,
    })
    const done = callQueueChannelApi(opts(), profile, channel)
    await vi.runAllTimersAsync()

    await expect(done).resolves.toMatchObject({ images: [expect.any(String)] })
    expect(counts.result).toBe(3)
  })

  it('兜底拿到失败终态时按失败抛出，不当成还在生成', async () => {
    const { callQueueChannelApi } = await load()
    routeFetch({
      status: () => json(pending('confirming')),
      result: () =>
        json({
          request_id: 'rid-1',
          status: 'failed',
          error: { message: 'upstream-broke', type: 'unknown' },
        }),
    })
    const done = expect(callQueueChannelApi(opts(), profile, channel)).rejects.toThrow(
      'upstream-broke',
    )
    await vi.runAllTimersAsync()
    await done
  })

  describe('状态轮询的网络层失败不判任务失败', () => {
    const blocked = () => {
      // DevTools 拦截请求：fetch 立刻以 TypeError（ERR_BLOCKED_BY_CLIENT）失败，不是挂住。
      throw new TypeError('Failed to fetch')
    }

    it('状态请求立刻失败很多次：卡片不失败，提示重连，第 3 次失败起就去取 /result 并完成', async () => {
      const { callQueueChannelApi } = await load()
      const phases: string[] = []
      const startedAt = Date.now()
      const { counts, times } = routeFetch({
        status: blocked,
        result: () => json(resultCompleted),
        image: imageResponse,
      })
      const done = callQueueChannelApi(
        opts({ onQueueStatus: (phase: string) => phases.push(phase) }),
        profile,
        channel,
      )
      await vi.runAllTimersAsync()
      const result = await done

      expect(result.images).toHaveLength(1)
      expect(counts.result).toBe(1)
      // 不是等 30 s / 3 min 的时间阈值：状态请求接连失败 3 次（0.5 + 1 + 2 s 退避）就探测。
      expect(times.result[0]! - startedAt).toBeLessThan(10_000)
      expect(counts.status).toBeGreaterThanOrEqual(3)
      expect(phases).toEqual(['reconnecting'])
      expect(stages()).toContain('poll-failing')
    })

    it('状态请求持续失败超过原先的 5 次上限：不判失败，/result 没好（425）就继续退避重试直到好', async () => {
      const { callQueueChannelApi } = await load()
      const { counts } = routeFetch({
        status: blocked,
        result: (n) => (n < 4 ? json({ error: 'task_not_ready' }, 425) : json(resultCompleted)),
        image: imageResponse,
      })
      const done = callQueueChannelApi(opts(), profile, channel)
      await vi.runAllTimersAsync()

      await expect(done).resolves.toMatchObject({ images: [expect.any(String)] })
      // 原先第 5 次失败就抛「连不上生成服务」；现在远不止 5 次。
      expect(counts.status).toBeGreaterThan(5)
      expect(counts.result).toBe(4)
    })

    it('5xx / 502 / 503 / 504 / 425 / 429 的状态响应都是短暂错误，恢复后照常完成', async () => {
      const { callQueueChannelApi } = await load()
      const codes = [500, 502, 503, 504, 425, 429, 408, 503]
      const { counts } = routeFetch({
        status: (n) =>
          n <= codes.length ? json({ error: 'boom' }, codes[n - 1]) : json(completed),
        result: () => json({ error: 'task_not_ready' }, 425),
        image: imageResponse,
      })
      const done = callQueueChannelApi(opts(), profile, channel)
      await vi.runAllTimersAsync()

      await expect(done).resolves.toMatchObject({ images: [expect.any(String)] })
      expect(counts.status).toBe(codes.length + 1)
    })

    it('回到「有进展」后重置：之后再失败从头计数，提示可再次出现', async () => {
      const { callQueueChannelApi } = await load()
      const phases: string[] = []
      const script = ['fail', 'fail', 'fail', 'pending', 'fail', 'fail', 'fail', 'done']
      routeFetch({
        status: (n) => {
          const step = script[n - 1]
          if (step === 'fail') return blocked()
          return json(step === 'pending' ? pending('generating') : completed)
        },
        result: () => json({ error: 'task_not_ready' }, 425),
        image: imageResponse,
      })
      const done = callQueueChannelApi(
        opts({ onQueueStatus: (phase: string) => phases.push(phase) }),
        profile,
        channel,
      )
      await vi.runAllTimersAsync()
      await done
      expect(phases).toEqual(['reconnecting', 'generating', 'reconnecting'])
    })

    it('服务端明确给了失败终态仍然失败：来自 /status', async () => {
      const { callQueueChannelApi } = await load()
      routeFetch({
        status: (n) =>
          n < 3
            ? blocked()
            : json({
                request_id: 'rid-1',
                status: 'failed',
                error: { message: 'upstream-broke', type: 'unknown' },
              }),
      })
      const done = expect(callQueueChannelApi(opts(), profile, channel)).rejects.toThrow(
        'upstream-broke',
      )
      await vi.runAllTimersAsync()
      await done
    })

    it('服务端明确给了失败终态仍然失败：状态一直连不上、终态来自兜底的 /result', async () => {
      const { callQueueChannelApi } = await load()
      routeFetch({
        status: blocked,
        result: () =>
          json({
            request_id: 'rid-1',
            status: 'failed',
            error: { message: 'upstream-broke', type: 'unknown' },
          }),
      })
      const done = expect(callQueueChannelApi(opts(), profile, channel)).rejects.toThrow(
        'upstream-broke',
      )
      await vi.runAllTimersAsync()
      await done
    })

    it('取消终态同样生效', async () => {
      const { callQueueChannelApi } = await load()
      const { isTaskCancelled } = await import('../../../lib/taskError')
      routeFetch({
        status: blocked,
        result: () => json({ request_id: 'rid-1', status: 'cancelled' }),
      })
      const done = callQueueChannelApi(opts(), profile, channel).then(
        () => undefined,
        (error: unknown) => error,
      )
      await vi.runAllTimersAsync()
      expect(isTaskCancelled(await done)).toBe(true)
    })

    it('明确的 404 / 403（任务不存在、无权限）立即失败，不重试', async () => {
      const { callQueueChannelApi } = await load()
      for (const code of [404, 403]) {
        vi.restoreAllMocks()
        const { counts } = routeFetch({ status: () => json({ error: 'nope' }, code) })
        const done = expect(callQueueChannelApi(opts(), profile, channel)).rejects.toThrow()
        await vi.runAllTimersAsync()
        await done
        expect(counts.status).toBe(1)
      }
    })

    it('一直连不上直到整体上限才放弃：不会提前失败，/result 探测间隔不低于 30 s', async () => {
      const { callQueueChannelApi } = await load()
      const { counts, times } = routeFetch({
        status: blocked,
        result: () => json({ error: 'task_not_ready' }, 425),
      })
      const startedAt = Date.now()
      const done = expect(callQueueChannelApi(opts(), profile, channel)).rejects.toThrow()
      await vi.runAllTimersAsync()
      await done

      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(30 * 60 * 1000)
      const gaps = times.result.slice(1).map((at, index) => at - times.result[index]!)
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(30_000)
      expect(counts.result).toBeLessThanOrEqual(62)
      expect(stagePostHog()).toEqual([
        ['poll-failing', false],
        ['poll-exhausted', true],
      ])
    })
  })

  describe('页面回到前台 / 恢复联网', () => {
    let doc: EventTarget & { visibilityState: string }
    let win: EventTarget
    beforeEach(() => {
      doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
      win = new EventTarget()
      vi.stubGlobal('document', doc)
      vi.stubGlobal('window', win)
    })

    it('回到前台立刻中止挂住的请求并重新查询，不必等 10 s 超时，也不当成超时上报', async () => {
      const { callQueueChannelApi } = await load()
      const { counts, times } = routeFetch({
        status: (n) => (n === 1 ? hang() : json(completed)),
        image: imageResponse,
      })
      const done = callQueueChannelApi(opts(), profile, channel)
      await vi.advanceTimersByTimeAsync(3000)
      expect(counts.status).toBe(1)

      doc.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
      await vi.runAllTimersAsync()
      await expect(done).resolves.toMatchObject({ images: [expect.any(String)] })

      expect(counts.status).toBe(2)
      expect(times.status[1]! - times.status[0]!).toBeLessThan(10_000)
      expect(reportClientError).not.toHaveBeenCalled()
    })

    it('恢复联网同样立刻重新查询，打断退避等待', async () => {
      const { callQueueChannelApi } = await load()
      const { counts, times } = routeFetch({
        status: (n) => (n <= 5 ? json(pending('generating')) : json(completed)),
        image: imageResponse,
      })
      const done = callQueueChannelApi(opts(), profile, channel)
      // 前 5 轮后退避已涨到 5 s；在等待中途联网恢复。
      await vi.advanceTimersByTimeAsync(500 + 1000 + 2000 + 3000)
      expect(counts.status).toBe(4)
      await vi.advanceTimersByTimeAsync(1000)
      win.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(counts.status).toBe(5)
      await vi.runAllTimersAsync()
      await done
      expect(times.status[4]! - times.status[3]!).toBeLessThan(5000)
    })

    it('轮询结束后移除监听，不残留', async () => {
      const { callQueueChannelApi } = await load()
      routeFetch({ status: () => json(completed), image: imageResponse })
      const add = vi.spyOn(doc, 'addEventListener')
      const remove = vi.spyOn(doc, 'removeEventListener')
      const done = callQueueChannelApi(opts(), profile, channel)
      await vi.runAllTimersAsync()
      await done
      expect(add).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
      expect(remove).toHaveBeenCalledWith('visibilitychange', add.mock.calls[0]![1])
    })

    it('后台隐藏标签页期间状态请求超时：不计入失败，也不上报 poll-timeout', async () => {
      const { callQueueChannelApi } = await load()
      const phases: string[] = []
      doc.visibilityState = 'hidden'
      const { counts } = routeFetch({
        status: (n) => (n <= 4 ? hang() : json(completed)),
        image: imageResponse,
      })
      const done = callQueueChannelApi(
        opts({ onQueueStatus: (phase: string) => phases.push(phase) }),
        profile,
        channel,
      )
      // 在后台经历 4 次 10 s 超时，既不报 poll-timeout，也不进入 reconnecting。
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(16_000)
      }
      expect(counts.status).toBeGreaterThanOrEqual(4)
      expect(phases).not.toContain('reconnecting')
      expect(reportClientError).not.toHaveBeenCalled()

      doc.visibilityState = 'visible'
      doc.dispatchEvent(new Event('visibilitychange'))
      await vi.runAllTimersAsync()
      await expect(done).resolves.toMatchObject({ images: [expect.any(String)] })
      expect(reportClientError).not.toHaveBeenCalled()
    })

    it('请求发出后切入后台导致超时：同样豁免，不上报 poll-timeout', async () => {
      const { callQueueChannelApi } = await load()
      routeFetch({
        status: (n) => (n === 1 ? hang() : json(completed)),
        image: imageResponse,
      })
      const done = callQueueChannelApi(opts(), profile, channel)
      await vi.advanceTimersByTimeAsync(3000)
      doc.visibilityState = 'hidden'
      doc.dispatchEvent(new Event('visibilitychange'))
      await vi.runAllTimersAsync()
      await expect(done).resolves.toMatchObject({ images: [expect.any(String)] })
      expect(reportClientError).not.toHaveBeenCalled()
    })
  })
})

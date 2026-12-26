import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { callQueueChannelApi } from '../../../lib/channels/queueClient'
import type { BuiltinEdgeProfile, PublicChannel } from '../../../lib/channels/types'
import { generationFailure } from '../../../lib/generationJob'
import { isTaskCancelled, taskErrorTypeOf } from '../../../lib/taskError'

const STORAGE_KEY = 'image-playground.device_id'

/**
 * Vitest 默认跑在 node env，无 DOM。手动塞个最小 localStorage shim，
 * 行为对齐 Web Storage（同步、错误时抛）。
 */
function makeLocalStorageShim(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      store.set(key, value)
    },
  }
}

type MockQueueProvider = 'openai-compat' | 'gemini'

const MODEL_ID_BY_PROVIDER: Record<MockQueueProvider, string> = {
  'openai-compat': 'gpt-image-1',
  gemini: 'gemini-3-pro-image-preview',
}

function mockChannel(provider: MockQueueProvider = 'openai-compat'): PublicChannel {
  const modelId = MODEL_ID_BY_PROVIDER[provider]
  return {
    id: `test-${provider}-queue`,
    kind: provider === 'gemini' ? 'gemini-queue' : 'openai-queue',
    label: 'test',
    bffBaseUrl: 'https://bff.example.com',
    provider,
    models: [{ id: modelId, label: modelId }],
    defaultModel: modelId,
    defaults: {},
  } as unknown as PublicChannel
}

function mockProfile(provider: MockQueueProvider = 'openai-compat'): BuiltinEdgeProfile {
  return {
    selectedModelId: MODEL_ID_BY_PROVIDER[provider],
  } as unknown as BuiltinEdgeProfile
}

function mockOpts(params: Partial<Parameters<typeof callQueueChannelApi>[0]['params']> = {}) {
  return {
    prompt: 'a cat',
    params: {
      size: 'auto',
      quality: 'auto',
      output_format: 'png',
      output_compression: null,
      moderation: 'auto',
      n: 1,
      ...params,
    },
    inputImageDataUrls: [],
    maskDataUrl: undefined,
    clientRequestId: 'req-aaaa-bbbb-cccc',
  } as unknown as Parameters<typeof callQueueChannelApi>[0]
}

/** deviceId 有模块级缓存，必须在 vi.resetModules() 后重新加载被测模块。 */
async function loadCallQueueChannelApi() {
  return (await import('../../../lib/channels/queueClient')).callQueueChannelApi
}

/** 按顺序给 fetch 排队若干个 200 JSON 响应；返回 spy 以便继续追加非 JSON 响应。 */
function mockFetchJson(...payloads: unknown[]) {
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  for (const payload of payloads) {
    fetchSpy.mockImplementationOnce(
      async () => new Response(JSON.stringify(payload), { status: 200 }),
    )
  }
  return fetchSpy
}

async function captureSubmitBody(
  provider: MockQueueProvider,
  params: Partial<Parameters<typeof callQueueChannelApi>[0]['params']> = {},
  outputRetention?: 'candidate',
) {
  const call = await loadCallQueueChannelApi()
  const fetchSpy = mockFetchJson(
    { request_id: 'rid-1', status: 'queued' },
    {
      request_id: 'rid-1',
      status: 'failed',
      submitted_at: Date.now(),
      error: { message: 'test-stop', type: 'unknown' },
    },
  )

  await expect(
    call({ ...mockOpts(params), outputRetention }, mockProfile(provider), mockChannel(provider)),
  ).rejects.toThrow('test-stop')

  const firstCall = fetchSpy.mock.calls[0]!
  const init = firstCall[1] as RequestInit
  return {
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
    url: String(firstCall[0]),
    credentials: init.credentials,
  }
}

describe('callQueueChannelApi submit body', () => {
  beforeEach(() => {
    const shim = makeLocalStorageShim()
    vi.stubGlobal('localStorage', shim)
    localStorage.setItem(STORAGE_KEY, 'dev-aaaa-bbbb-cccc')
    vi.resetModules()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('only canvas submissions opt into temporary candidate retention', async () => {
    expect((await captureSubmitBody('openai-compat', {}, 'candidate')).body.output_retention).toBe(
      'candidate',
    )
    vi.restoreAllMocks()
    expect((await captureSubmitBody('openai-compat')).body).not.toHaveProperty('output_retention')
  })

  it('submit body 包含 device_id 字段', async () => {
    const { body, url, credentials } = await captureSubmitBody('openai-compat')

    expect(url).toContain('/v1/queue/openai-compat/gpt-image-1/submit')
    expect(body.device_id).toBe('dev-aaaa-bbbb-cccc')
    // 认证部署下 session cookie 必须跟着 submit 走，否则 BFF 认不出账号。
    expect(credentials).toBe('include')
  })

  it('openai-compat 透传非 PNG 输出参数', async () => {
    const { body } = await captureSubmitBody('openai-compat', {
      output_format: 'webp',
      output_compression: 72,
      moderation: 'low',
    })

    expect(body).toMatchObject({
      output_format: 'webp',
      output_compression: 72,
      moderation: 'low',
    })
  })

  it('先设置自定义尺寸 816，再切 GIF 选 768，提交的 size 是 768x768', async () => {
    const { body } = await captureSubmitBody('openai-compat', {
      size: '768x768',
      quality: 'medium',
      output_format: 'gif',
      frame_count: 6,
      frame_duration_ms: 200,
      n: 1,
    })
    expect(body.size).toBe('768x768')
    expect(body.quality).toBe('medium')
    expect(body.output_format).toBe('gif')

    vi.restoreAllMocks()
    const stale = await captureSubmitBody('openai-compat', {
      size: '816x816',
      quality: 'low',
      output_format: 'gif',
      frame_count: 6,
      frame_duration_ms: 200,
    })
    expect(stale.body.size).toBe('768x768')
    expect(stale.body.quality).toBe('medium')
  })

  it('GIF 没写帧数时按设置卡显示的 6 帧、200ms 提交', async () => {
    const { body } = await captureSubmitBody('openai-compat', {
      size: '768x768',
      output_format: 'gif',
      quality: 'low',
    })
    expect(body).toMatchObject({
      size: '768x768',
      output_format: 'gif',
      quality: 'medium',
      frame_count: 6,
      frame_duration_ms: 200,
      n: 1,
    })
  })

  it('openai-compat 的 PNG 输出不发送压缩率', async () => {
    const { body } = await captureSubmitBody('openai-compat', {
      output_format: 'png',
      output_compression: 72,
      moderation: 'auto',
    })

    expect(body).toMatchObject({ output_format: 'png', moderation: 'auto' })
    expect(body).not.toHaveProperty('output_compression')
  })

  it('gemini 发送派生比例和 Gemini 专属参数，不发送 OpenAI 专属参数', async () => {
    const { body } = await captureSubmitBody('gemini', {
      size: '1792x1024',
      gemini_image_size: '2K',
      gemini_thinking_level: 'high',
      output_format: 'webp',
      output_compression: 72,
      moderation: 'low',
    })

    expect(body).toMatchObject({
      aspect_ratio: '16:9',
      image_size: '2K',
      thinking_level: 'high',
    })
    expect(body).not.toHaveProperty('output_format')
    expect(body).not.toHaveProperty('output_compression')
    expect(body).not.toHaveProperty('moderation')
  })

  it('completed result 透传合法的实际输出格式', async () => {
    const call = await loadCallQueueChannelApi()
    const fetchSpy = mockFetchJson(
      { request_id: 'rid-1', status: 'queued' },
      {
        request_id: 'rid-1',
        status: 'completed',
        submitted_at: Date.now(),
        result: {
          images: [{ index: 0, mime: 'image/webp', size_bytes: 2 }],
          actual_params: { output_format: 'webp' },
        },
      },
    )
    fetchSpy.mockImplementationOnce(
      async () => new Response('ok', { status: 200, headers: { 'content-type': 'image/webp' } }),
    )

    const result = await call(mockOpts(), mockProfile(), mockChannel())

    expect(result.actualParams).toEqual({ output_format: 'webp' })
  })

  it('同样内容的重复提交被服务端拦下时，接着等已受理的那条任务', async () => {
    const call = await loadCallQueueChannelApi()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    fetchSpy.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ error: 'duplicate_submission', request_id: 'rid-first' }), {
          status: 409,
        }),
    )
    fetchSpy.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            request_id: 'rid-first',
            status: 'completed',
            submitted_at: Date.now(),
            result: { images: [{ index: 0, mime: 'image/png', size_bytes: 2 }] },
          }),
          { status: 200 },
        ),
    )
    fetchSpy.mockImplementationOnce(
      async () => new Response('ok', { status: 200, headers: { 'content-type': 'image/png' } }),
    )

    const result = await call(mockOpts(), mockProfile(), mockChannel())

    expect(result.images).toHaveLength(1)
    expect(String(fetchSpy.mock.calls[1]![0])).toContain('rid-first')
  })

  it('提交遇到断网时自动重试，并沿用同一个幂等键', async () => {
    const call = await loadCallQueueChannelApi()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    fetchSpy.mockImplementationOnce(async () => {
      throw new TypeError('Failed to fetch')
    })
    fetchSpy.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ request_id: 'rid-1', status: 'queued' }), { status: 200 }),
    )
    fetchSpy.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            request_id: 'rid-1',
            status: 'failed',
            submitted_at: Date.now(),
            error: { message: 'test-stop', type: 'unknown' },
          }),
          { status: 200 },
        ),
    )

    await expect(call(mockOpts(), mockProfile(), mockChannel())).rejects.toThrow('test-stop')

    const first = JSON.parse(String((fetchSpy.mock.calls[0]![1] as RequestInit).body))
    const second = JSON.parse(String((fetchSpy.mock.calls[1]![1] as RequestInit).body))
    expect(first.client_request_id).toBe('req-aaaa-bbbb-cccc')
    expect(second.client_request_id).toBe(first.client_request_id)
  })

  it('reports the durable queue phase while polling', async () => {
    const call = await loadCallQueueChannelApi()
    mockFetchJson(
      { request_id: 'rid-1', status: 'queued' },
      {
        request_id: 'rid-1',
        status: 'in_progress',
        phase: 'reconnecting',
        submitted_at: Date.now(),
      },
      {
        request_id: 'rid-1',
        status: 'failed',
        submitted_at: Date.now(),
        error: { message: 'test-stop', type: 'unknown' },
      },
    )
    const phases: string[] = []
    await expect(
      call(
        { ...mockOpts(), onQueueStatus: (phase) => phases.push(phase) },
        mockProfile(),
        mockChannel(),
      ),
    ).rejects.toThrow('test-stop')
    expect(phases).toEqual(['reconnecting'])
  })

  it('结果确认中不按长退避等：退避已到 5 s 时也 1 s 后再看', async () => {
    vi.useFakeTimers()
    try {
      const call = await loadCallQueueChannelApi()
      const pending = (phase: string) => ({
        request_id: 'rid-1',
        status: 'in_progress',
        phase,
        submitted_at: Date.now(),
      })
      const responses: unknown[] = [
        { request_id: 'rid-1', status: 'queued' },
        ...Array.from({ length: 5 }, () => pending('generating')),
        pending('confirming'),
        pending('confirming'),
        {
          request_id: 'rid-1',
          status: 'failed',
          submitted_at: Date.now(),
          error: { message: 'test-stop', type: 'unknown' },
        },
      ]
      const calledAt: number[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        calledAt.push(Date.now())
        return new Response(JSON.stringify(responses.shift()), { status: 200 })
      })
      const outcome = expect(call(mockOpts(), mockProfile(), mockChannel())).rejects.toThrow(
        'test-stop',
      )
      await vi.runAllTimersAsync()
      await outcome
      const gaps = calledAt.slice(1).map((at, index) => at - calledAt[index]!)
      // 生成中照旧 0.5→1→2→3→5 s 退避；转入确认后每 1 s 一轮。
      expect(gaps).toEqual([500, 1000, 2000, 3000, 5000, 5000, 1000, 1000])
    } finally {
      vi.useRealTimers()
    }
  })

  it('服务端推来这条任务的终态就立刻查状态，别的任务不叫醒', async () => {
    vi.useFakeTimers()
    try {
      const call = await loadCallQueueChannelApi()
      const { _emitUserEventForTesting } = await import('../../../lib/userEvents')
      const pending = { request_id: 'rid-1', status: 'in_progress', submitted_at: Date.now() }
      const responses: unknown[] = [
        { request_id: 'rid-1', status: 'queued' },
        ...Array.from({ length: 5 }, () => pending),
        {
          request_id: 'rid-1',
          status: 'failed',
          submitted_at: Date.now(),
          error: { message: 'test-stop', type: 'unknown' },
        },
      ]
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () => new Response(JSON.stringify(responses.shift()), { status: 200 }),
      )
      const outcome = expect(call(mockOpts(), mockProfile(), mockChannel())).rejects.toThrow(
        'test-stop',
      )
      // 0.5 + 1 + 2 + 3 + 5 s 之后正处在下一段 5 s 等待里。
      await vi.advanceTimersByTimeAsync(11_600)
      expect(responses).toHaveLength(1)
      _emitUserEventForTesting({ type: 'task_settled', taskId: 'someone-else' })
      await vi.advanceTimersByTimeAsync(50)
      expect(responses).toHaveLength(1)
      _emitUserEventForTesting({ type: 'task_settled', taskId: 'rid-1' })
      await vi.advanceTimersByTimeAsync(50)
      expect(responses).toHaveLength(0)
      await outcome
    } finally {
      vi.useRealTimers()
    }
  })

  it('确认中遇到连不上照常退避，1 s 只给成功拿到「确认中」之后的那一下', async () => {
    vi.useFakeTimers()
    try {
      const call = await loadCallQueueChannelApi()
      const pending = (phase: string) => ({
        request_id: 'rid-1',
        status: 'in_progress',
        phase,
        submitted_at: Date.now(),
      })
      const responses: (unknown | 503)[] = [
        { request_id: 'rid-1', status: 'queued' },
        ...Array.from({ length: 5 }, () => pending('generating')),
        pending('confirming'),
        503,
        503,
        pending('confirming'),
        {
          request_id: 'rid-1',
          status: 'failed',
          submitted_at: Date.now(),
          error: { message: 'test-stop', type: 'unknown' },
        },
      ]
      const calledAt: number[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        calledAt.push(Date.now())
        const next = responses.shift()
        return next === 503
          ? new Response('', { status: 503 })
          : new Response(JSON.stringify(next), { status: 200 })
      })
      const outcome = expect(call(mockOpts(), mockProfile(), mockChannel())).rejects.toThrow(
        'test-stop',
      )
      await vi.runAllTimersAsync()
      await outcome
      const gaps = calledAt.slice(1).map((at, index) => at - calledAt[index]!)
      expect(gaps).toEqual([500, 1000, 2000, 3000, 5000, 5000, 1000, 5000, 5000, 1000])
    } finally {
      vi.useRealTimers()
    }
  })

  it('把失败分类带出轮询，界面才能按码出文案', async () => {
    const call = await loadCallQueueChannelApi()
    // taskError 是纯函数模块，不参与 loadCallQueueChannelApi 的 resetModules 重载。
    mockFetchJson(
      { request_id: 'rid-1', status: 'queued' },
      {
        request_id: 'rid-1',
        status: 'failed',
        submitted_at: Date.now(),
        error: {
          message: 'Your request was rejected by the safety system.',
          type: 'content_policy',
        },
      },
    )
    const failure = await call(mockOpts(), mockProfile(), mockChannel()).catch(
      (err: unknown) => err,
    )
    expect(taskErrorTypeOf(failure)).toBe('content_policy')
  })

  it('排队中被取消：轮询带出「已取消」标记，不当成失败', async () => {
    const call = await loadCallQueueChannelApi()
    mockFetchJson(
      { request_id: 'rid-1', status: 'queued' },
      { request_id: 'rid-1', status: 'cancelled', submitted_at: Date.now() },
    )
    const failure = await call(mockOpts(), mockProfile(), mockChannel()).catch(
      (err: unknown) => err,
    )
    expect(isTaskCancelled(failure)).toBe(true)
    expect(generationFailure(failure).cancelled).toBe(true)
  })

  it('429 daily_quota_exceeded 抛中文错误且 quotaExceeded=true', async () => {
    const call = await loadCallQueueChannelApi()
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            error: 'daily_quota_exceeded',
            quota: 50,
            used: 50,
            reset_at: '2026-05-16T00:00:00.000Z',
          }),
          { status: 429 },
        ),
    )

    try {
      await call(mockOpts(), mockProfile(), mockChannel())
      throw new Error('did not throw')
    } catch (err) {
      const e = err as Error & { quotaExceeded?: boolean; resetAt?: string }
      expect(e.message).toContain('今日 50 张已用完')
      expect(e.quotaExceeded).toBe(true)
      expect(e.resetAt).toBe('2026-05-16T00:00:00.000Z')
    }
  })

  it('402 insufficient_credits exposes the recharge recovery metadata', async () => {
    const call = await loadCallQueueChannelApi()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json(
        { error: 'insufficient_credits', required: 400, available: 250 },
        { status: 402 },
      ),
    )

    try {
      await call(mockOpts({ n: 4 }), mockProfile(), mockChannel())
      throw new Error('did not throw')
    } catch (error) {
      const billingError = error as Error & {
        insufficientCredits?: boolean
        required?: number
        available?: number
      }
      expect(billingError.message).toContain('积分不足')
      expect(billingError.insufficientCredits).toBe(true)
      expect(billingError.required).toBe(400)
      expect(billingError.available).toBe(250)
    }
  })
})

/**
 * BFF 的 400 响应里 `message` 是中文的。前端按稳定的 `error` 码取译文，认不出来的码才退回
 * 服务端原文——否则英文用户会看到 `Submit failed: 该模型不支持视频生成`。
 *
 * 两个 import 都走动态 import：上面的 describe 会 `vi.resetModules()`，静态 import 拿到的
 * i18next 与被测模块里的可能不是同一个实例，语言就切不动了。
 */
describe('提交失败时的 BFF 错误码文案', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function submitAgainst(body: unknown): Promise<string> {
    const call = await loadCallQueueChannelApi()
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      async () => new Response(JSON.stringify(body), { status: 400 }),
    )
    try {
      await call(mockOpts(), mockProfile('openai-compat'), mockChannel('openai-compat'))
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
    throw new Error('expected the submit to reject')
  }

  it('认得的码在英文下给英文，不漏服务端中文', async () => {
    const { setLocale } = await import('../../../i18n')
    await setLocale('en')

    const message = await submitAgainst({
      error: 'video_not_supported',
      message: '该模型不支持视频生成',
    })

    expect(message).toContain('This model cannot generate video')
    expect(message).not.toContain('该模型不支持视频生成')

    await setLocale('zh-CN')
  })

  it('invalid_request 带上错误分类，详情复制不会再是 null', async () => {
    const call = await loadCallQueueChannelApi()
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ error: 'invalid_request', fields: ['frame_count'] }), {
          status: 400,
        }),
    )
    const error = await call(
      mockOpts(),
      mockProfile('openai-compat'),
      mockChannel('openai-compat'),
    ).catch((caught: unknown) => caught)
    expect(taskErrorTypeOf(error)).toBe('invalid_request')
    const failure = generationFailure(error)
    expect(failure.code).toBe('invalid_request')
    expect(failure.text).toContain('参数不符合要求')
  })

  it('认不得的码退回 getApiErrorMessage 的结果', async () => {
    // getApiErrorMessage 对字符串形式的 `error` 优先级高于 `message`，所以这里回吐的是码本身。
    // 这是既有行为，不是本次引入的：好处是 BFF 新增错误码时也不会把中文 message 漏给英文用户，
    // 代价是用户看到一个机器码。真要给它一句人话，就把码加进 BFF_SUBMIT_ERROR_KEYS。
    const message = await submitAgainst({ error: 'some_new_code', message: '服务端说了句新话' })

    expect(message).toContain('some_new_code')
    expect(message).not.toContain('服务端说了句新话')
  })
})

describe('预签名直传输入图（PR-5.5）', () => {
  // 带合法 PNG 魔数（89 50 4E 47 0D 0A 1A 0A -> iVBORw0KGgoA）且长度为 4 的倍数的标准 base64
  const largeDataUrl = `data:image/png;base64,iVBORw0KGgoA${'A'.repeat(70 * 1024)}`
  const mismatchedMimeDataUrl = `data:image/jpeg;base64,iVBORw0KGgoA${'A'.repeat(70 * 1024)}`
  const smallDataUrl = 'data:image/png;base64,iVBORw0KGgo='

  beforeEach(() => {
    const shim = makeLocalStorageShim()
    vi.stubGlobal('localStorage', shim)
    localStorage.setItem(STORAGE_KEY, 'dev-aaaa-bbbb-cccc')
    vi.resetModules()
  })

  afterEach(() => {
    vi.doUnmock('../../../lib/mediaUpload')
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function enableDirectUpload(
    uploadSpy: ReturnType<typeof vi.fn>,
    options: {
      loggedIn?: boolean
      attachments?: boolean
      directSubmitExactMedia?: boolean
      mediaLimits?: { imageBytes: number; imagePixels: number }
    } = {},
  ) {
    vi.doMock('../../../lib/mediaUpload', () => ({ uploadMediaSource: uploadSpy }))
    const { setClientStorageScope } = await import('../../../lib/authScope')
    const { bootstrapClientCapabilities } = await import('../../../lib/clientCapabilities')
    setClientStorageScope(options.loggedIn === false ? null : 'user-direct-1')
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            'accounts:sync': true,
            'agent:attachments': options.attachments !== false,
            directSubmitExactMedia: options.directSubmitExactMedia !== false,
            mediaLimits: options.mediaLimits,
          }),
          { status: 200 },
        ),
    )
    await bootstrapClientCapabilities(true, 'https://bff.example.com')
    return await import('../../../lib/channels/queueClient')
  }

  it('登录后开启附件直传与精确透传握手时，大图转成 aip-media:<id>、仅标记提升下标、既有云图与小图不标记', async () => {
    const uploadSpy = vi.fn().mockResolvedValue({
      id: '11111111-2222-4333-8444-555555555555',
      sha256: 'abc',
    })
    const existingCloudRef = 'aip-media:99999999-aaaa-4bbb-8ccc-dddddddddddd'
    const { callQueueChannelApi } = await enableDirectUpload(uploadSpy)
    const fetchSpy = mockFetchJson(
      { request_id: 'rid-direct-1', status: 'queued' },
      {
        request_id: 'rid-direct-1',
        status: 'failed',
        submitted_at: Date.now(),
        error: { message: 'stop-after-submit', type: 'unknown' },
      },
    )

    await expect(
      callQueueChannelApi(
        {
          ...mockOpts(),
          inputImageDataUrls: [existingCloudRef, largeDataUrl, smallDataUrl, largeDataUrl],
        },
        mockProfile('openai-compat'),
        mockChannel('openai-compat'),
      ),
    ).rejects.toThrow('stop-after-submit')

    // 同一请求内重复的大图只直传一次，并使用带租约的 conversation-attachment 通道避免额度泄漏。
    expect(uploadSpy).toHaveBeenCalledTimes(1)
    expect(uploadSpy).toHaveBeenCalledWith(
      largeDataUrl,
      expect.objectContaining({ purpose: 'conversation-attachment' }),
    )
    const submitCall = fetchSpy.mock.calls.find(([url]) => String(url).includes('/submit'))!
    const body = JSON.parse(String((submitCall[1] as RequestInit).body)) as Record<string, unknown>
    expect(body.input_images).toEqual([
      existingCloudRef,
      'aip-media:11111111-2222-4333-8444-555555555555',
      smallDataUrl,
      'aip-media:11111111-2222-4333-8444-555555555555',
    ])
    // 仅本次提升的本地大图下标 1、3 进入 exact_input_indices，下标 0 既有云图继续走服务端压缩。
    expect(body.exact_input_indices).toEqual([1, 3])
  })

  it('submitVideoRequest 同样将大首尾帧直传为 aip-media:<id>、带 exact_input_indices 并保留帧下标顺序', async () => {
    const uploadSpy = vi.fn().mockResolvedValue({
      id: '22222222-3333-4444-8555-666666666666',
      sha256: 'def',
    })
    const { submitVideoRequest } = await enableDirectUpload(uploadSpy)
    const fetchSpy = mockFetchJson({ request_id: 'rid-video-1', status: 'queued' })

    const requestId = await submitVideoRequest({
      channel: mockChannel('openai-compat'),
      model: 'veo-3',
      prompt: 'pan across scene',
      video: {
        duration_seconds: 4,
        aspect_ratio: '16:9',
        resolution: '720p',
        first_frame_index: 1,
      },
      inputImageDataUrls: [smallDataUrl, largeDataUrl],
      clientRequestId: 'req-video-1111',
    })

    expect(requestId).toBe('rid-video-1')
    expect(uploadSpy).toHaveBeenCalledTimes(1)
    const submitCall = fetchSpy.mock.calls.find(([url]) => String(url).includes('/submit'))!
    const body = JSON.parse(String((submitCall[1] as RequestInit).body)) as Record<string, unknown>
    expect(body.input_images).toEqual([
      smallDataUrl,
      'aip-media:22222222-3333-4444-8555-666666666666',
    ])
    expect(body.exact_input_indices).toEqual([1])
  })

  it('直传失败时静默回退原始内联 data URL 且不带 exact_input_indices，不中断提交', async () => {
    const uploadSpy = vi.fn().mockRejectedValue(new Error('media_quota_exceeded'))
    const { callQueueChannelApi } = await enableDirectUpload(uploadSpy)
    const fetchSpy = mockFetchJson(
      { request_id: 'rid-fallback-1', status: 'queued' },
      {
        request_id: 'rid-fallback-1',
        status: 'failed',
        submitted_at: Date.now(),
        error: { message: 'stop-fallback', type: 'unknown' },
      },
    )

    await expect(
      callQueueChannelApi(
        { ...mockOpts(), inputImageDataUrls: [largeDataUrl] },
        mockProfile('openai-compat'),
        mockChannel('openai-compat'),
      ),
    ).rejects.toThrow('stop-fallback')

    expect(uploadSpy).toHaveBeenCalledTimes(1)
    const submitCall = fetchSpy.mock.calls.find(([url]) => String(url).includes('/submit'))!
    const body = JSON.parse(String((submitCall[1] as RequestInit).body)) as Record<string, unknown>
    expect(body.input_images).toEqual([largeDataUrl])
    expect(body.exact_input_indices).toBeUndefined()
  })

  it('未登录、缺少握手能力、声明 MIME 与魔数不符或超出 mediaLimits 上限时跳过直传', async () => {
    const uploadSpy = vi.fn()
    const { prepareDirectSubmitInputs } = await enableDirectUpload(uploadSpy, { loggedIn: false })
    expect(await prepareDirectSubmitInputs([largeDataUrl])).toEqual({
      inputs: [largeDataUrl],
      exactIndices: [],
    })
    expect(uploadSpy).not.toHaveBeenCalled()

    vi.resetModules()
    const { prepareDirectSubmitInputs: prepareNoCap } = await enableDirectUpload(uploadSpy, {
      loggedIn: true,
      attachments: false,
    })
    expect(await prepareNoCap([largeDataUrl])).toEqual({
      inputs: [largeDataUrl],
      exactIndices: [],
    })
    expect(uploadSpy).not.toHaveBeenCalled()

    // 旧 BFF 未声明 directSubmitExactMedia 时绝不提升，避免跨版发布触发二次压缩与 409 冲突
    vi.resetModules()
    const { prepareDirectSubmitInputs: prepareOldBff } = await enableDirectUpload(uploadSpy, {
      loggedIn: true,
      directSubmitExactMedia: false,
    })
    expect(await prepareOldBff([largeDataUrl])).toEqual({
      inputs: [largeDataUrl],
      exactIndices: [],
    })
    expect(uploadSpy).not.toHaveBeenCalled()

    // 声明 MIME 与魔数不一致，或超出 mediaLimits.imageBytes 回退上限时直接内联跳过直传
    vi.resetModules()
    const { prepareDirectSubmitInputs: prepareLimited } = await enableDirectUpload(uploadSpy, {
      loggedIn: true,
      mediaLimits: { imageBytes: 1024, imagePixels: 1_000_000 },
    })
    expect(await prepareLimited([mismatchedMimeDataUrl, largeDataUrl])).toEqual({
      inputs: [mismatchedMimeDataUrl, largeDataUrl],
      exactIndices: [],
    })
    expect(uploadSpy).not.toHaveBeenCalled()
  })

  it('直传挂起超时后立即回退原始内联 data URL 并中止 signal，不无限等待并发槽位', async () => {
    let observedSignal: AbortSignal | undefined
    const uploadSpy = vi.fn().mockImplementation(
      (_url: string, options?: { signal?: AbortSignal }) =>
        new Promise(() => {
          observedSignal = options?.signal
        }),
    )
    const { prepareDirectSubmitInputs } = await enableDirectUpload(uploadSpy)

    const result = await prepareDirectSubmitInputs([largeDataUrl], { timeoutMs: 25 })
    expect(result).toEqual({ inputs: [largeDataUrl], exactIndices: [] })
    expect(observedSignal?.aborted).toBe(true)
  })

  it('缓存命中的 aip-media 遇 BFF 400 invalid_input_image 时淘汰缓存并沿用原幂等键内联重试一次', async () => {
    const uploadSpy = vi.fn().mockResolvedValue({
      id: '33333333-4444-4555-8666-777777777777',
      sha256: 'ghi',
    })
    const { callQueueChannelApi, prepareDirectSubmitInputs } = await enableDirectUpload(uploadSpy)
    // 先预热写入会话缓存，使随后提交命中缓存（uploadCacheHits = 1）。
    await prepareDirectSubmitInputs([largeDataUrl])
    expect(uploadSpy).toHaveBeenCalledTimes(1)

    let submitCount = 0
    const submitBodies: Record<string, unknown>[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/submit')) {
        submitCount += 1
        submitBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        if (submitCount === 1) {
          return new Response(
            JSON.stringify({ error: 'invalid_input_image', message: '输入图片不存在' }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ request_id: 'rid-retried-1', status: 'queued' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          request_id: 'rid-retried-1',
          status: 'failed',
          submitted_at: Date.now(),
          error: { message: 'stop-after-retry', type: 'unknown' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    await expect(
      callQueueChannelApi(
        {
          ...mockOpts(),
          clientRequestId: 'req-cache-400-1',
          inputImageDataUrls: [largeDataUrl],
        },
        mockProfile('openai-compat'),
        mockChannel('openai-compat'),
      ),
    ).rejects.toThrow('stop-after-retry')

    expect(submitCount).toBe(2)
    expect(submitBodies[0]?.input_images).toEqual([
      'aip-media:33333333-4444-4555-8666-777777777777',
    ])
    expect(submitBodies[0]?.exact_input_indices).toEqual([0])
    expect(submitBodies[1]?.client_request_id).toBe('req-cache-400-1')
    expect(submitBodies[1]?.input_images).toEqual([largeDataUrl])
    expect(submitBodies[1]?.exact_input_indices).toBeUndefined()

    // 缓存已被淘汰：再次准备同一张图会重新触发上传。
    await prepareDirectSubmitInputs([largeDataUrl])
    expect(uploadSpy).toHaveBeenCalledTimes(2)
  })

  it('非缓存命中直传遇 BFF 400 invalid_input_image 时直接抛错不重复内联重试', async () => {
    const uploadSpy = vi.fn().mockResolvedValue({
      id: '44444444-5555-4666-8777-888888888888',
      sha256: 'jkl',
    })
    const { callQueueChannelApi } = await enableDirectUpload(uploadSpy)
    let submitCount = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/submit')) submitCount += 1
      return new Response(
        JSON.stringify({ error: 'invalid_input_image', message: '输入图片无效' }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    })

    await expect(
      callQueueChannelApi(
        {
          ...mockOpts(),
          clientRequestId: 'req-fresh-400-1',
          inputImageDataUrls: [largeDataUrl],
        },
        mockProfile('openai-compat'),
        mockChannel('openai-compat'),
      ),
    ).rejects.toThrow()

    expect(submitCount).toBe(1)
  })

  it('缓存命中提交遇 400 期间若已切账号则中止，禁止将旧账号图片重发到新账号', async () => {
    const uploadSpy = vi.fn().mockResolvedValue({
      id: '55555555-6666-4777-8888-999999999999',
      sha256: 'mno',
    })
    const { callQueueChannelApi, prepareDirectSubmitInputs } = await enableDirectUpload(uploadSpy)
    const { setClientStorageScope } = await import('../../../lib/authScope')
    await prepareDirectSubmitInputs([largeDataUrl])

    let submitCount = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/submit')) {
        submitCount += 1
        setClientStorageScope('other-user-after-submit')
      }
      return new Response(JSON.stringify({ error: 'invalid_input_image', message: '无权访问' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    })

    await expect(
      callQueueChannelApi(
        {
          ...mockOpts(),
          clientRequestId: 'req-scope-400-1',
          inputImageDataUrls: [largeDataUrl],
        },
        mockProfile('openai-compat'),
        mockChannel('openai-compat'),
      ),
    ).rejects.toThrow('media_scope_changed')

    expect(submitCount).toBe(1)
  })
})

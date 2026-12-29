import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as PrivateOverlay from '../../lib/privateOverlay'

// 结算通知是这条链路的出站口：它有没有被发出去就是「余额刷不刷新」本身。
// 账号门禁与 callImageApi 用真的；单测扇出时可单独放行没有余额 fixture 的计费门禁。
const overlay = vi.hoisted(() => ({
  accepted: vi.fn(),
  errored: vi.fn(),
  settled: vi.fn(),
  bypassBillingGuard: false,
}))
vi.mock('../../lib/privateOverlay', async (importOriginal) => {
  const original = await importOriginal<typeof PrivateOverlay>()
  return {
    ...original,
    getPrivateSubmissionGuard: (input: PrivateOverlay.PrivateSubmissionInput) =>
      overlay.bypassBillingGuard ? { blocked: false } : original.getPrivateSubmissionGuard(input),
    notifyPrivateSubmissionAccepted: overlay.accepted,
    notifyPrivateSubmissionError: overlay.errored,
    notifyPrivateSubmissionSettled: overlay.settled,
  }
})

const track = vi.hoisted(() => vi.fn())
vi.mock('../../lib/posthog', () => ({
  trackEvent: track,
  productAnalyticsEnabled: () => true,
  capturePostHogException: vi.fn(),
}))

import { setSignedIn, subscribeLoginPrompt } from '../../auth/loginPrompt'
import { UserFacingError } from '../../i18n'
import { DEFAULT_SETTINGS, getActiveApiProfile, normalizeSettings } from '../../lib/apiProfiles'
import { setChannels } from '../../lib/channels/channelStore'
import type { ChannelCapability, PublicChannel } from '../../lib/channels/types'
import { bootstrapClientCapabilities } from '../../lib/clientCapabilities'
import {
  type GenerationFailure,
  type GenerationReference,
  type GenerationSink,
  type GenerationUnit,
  resumeGeneration,
  startGeneration,
} from '../../lib/generationJob'
import { type AppSettings, DEFAULT_PARAMS } from '../../types'
import { allCapabilitiesOff } from '../fixtures/capabilities'

/** builtin-edge 队列的一整轮：submit → status → result meta → 二进制。 */
function stubQueueFlow(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    if (url.endsWith('/submit'))
      return Response.json({ request_id: 'rid-1', status: 'queued', submitted_at: 0 })
    if (new URL(url, 'https://example.test').pathname.endsWith('/status'))
      return Response.json({ request_id: 'rid-1', status: 'completed', submitted_at: 0 })
    if (/\/image\/\d+$/.test(url))
      return new Response(Uint8Array.from([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } })
    if (url.includes('/v1/queue/requests/'))
      return Response.json({
        request_id: 'rid-1',
        status: 'completed',
        images: [{ index: 0, mime: 'image/png' }],
      })
    throw new Error(`unexpected fetch in test: ${url}`)
  })
}

/**
 * 发出去就不回来的队列。扇出只看「开了几条、每条带什么」，这些断言在第一个 await 之前
 * 就成立；让请求悬着，用例之间不会互相灌结算通知。
 */
function stubHangingQueue(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}))
}

function channelWith(capabilities: ChannelCapability[]): PublicChannel {
  return {
    id: 'queue-channel',
    kind: 'openai-queue',
    label: 'Queue',
    models: [{ id: 'gpt-image-2', label: 'GPT Image 2', capabilities }],
    defaults: { apiMode: 'images', timeout: 600 },
  }
}

function builtinSettings(channel: PublicChannel): AppSettings {
  setChannels([channel])
  return normalizeSettings({
    ...DEFAULT_SETTINGS,
    profiles: [
      {
        id: channel.id,
        source: 'builtin-edge',
        channelId: channel.id,
        selectedModelId: channel.models[0]!.id,
      },
    ],
    activeProfileId: channel.id,
  })
}

/** 宿主替身：只记下 module 隔着 seam 说了什么。 */
function recordingSink() {
  const opened: GenerationUnit<string>[] = []
  const references: GenerationReference[] = []
  const delivered: string[][] = []
  const failures: GenerationFailure[] = []
  const sink: GenerationSink<number, string> = {
    open(unit) {
      opened.push(unit)
      return opened.length - 1
    },
    accepted(_handle, reference) {
      references.push(reference)
    },
    progress() {},
    delivered(_handle, result) {
      delivered.push(result.images)
      return true
    },
    failed(_handle, failure) {
      failures.push(failure)
    },
  }
  return { sink, opened, references, delivered, failures }
}

beforeEach(async () => {
  await bootstrapClientCapabilities(false, '')
  setSignedIn(true)
  track.mockClear()
  overlay.accepted.mockClear()
  overlay.errored.mockClear()
  overlay.settled.mockClear()
})

afterEach(async () => {
  overlay.bypassBillingGuard = false
  vi.restoreAllMocks()
  setChannels([])
  await bootstrapClientCapabilities(false, '')
})

it('把云媒体里的参考图按身份交给 BFF，不在本机下载再内联上传', async () => {
  const settings = builtinSettings(channelWith(['generate', 'edit']))
  const bodies: unknown[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).includes('/submit')) bodies.push(JSON.parse(String(init?.body)))
    return new Promise<Response>(() => {})
  })
  const media = 'aip-media:6f1c2c55-0a43-4c1b-9d4f-2f3e9c1d7a10'

  startGeneration(
    {
      settings,
      profile: getActiveApiProfile(settings),
      params: { ...DEFAULT_PARAMS, n: 1 },
      variants: [{ prompt: '换成木色背景', inputImageDataUrls: [media], context: 'a' }],
    },
    recordingSink().sink,
  )

  await vi.waitFor(() => expect(bodies).toHaveLength(1))
  expect(bodies[0]).toMatchObject({ input_images: [media] })
})

describe('扇出规则只有一份', () => {
  it('模型声明了原生 n：整批交给上游一条请求', async () => {
    const settings = builtinSettings(channelWith(['generate', 'n']))
    stubHangingQueue()
    const { sink, opened } = recordingSink()

    startGeneration(
      {
        settings,
        profile: getActiveApiProfile(settings),
        params: { ...DEFAULT_PARAMS, n: 4 },
        variants: [{ prompt: '一只猫', inputImageDataUrls: [], context: 'a' }],
      },
      sink,
    )

    expect(opened).toHaveLength(1)
    expect(opened[0]!.params.n).toBe(4)
  })

  it('模型没声明原生 n：按份拆成多条，每条 n=1、幂等键各自唯一', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    stubHangingQueue()
    const { sink, opened } = recordingSink()

    startGeneration(
      {
        settings,
        profile: getActiveApiProfile(settings),
        outputRetention: 'candidate',
        params: { ...DEFAULT_PARAMS, n: 3 },
        variants: [{ prompt: '一只猫', inputImageDataUrls: [], context: 'a' }],
      },
      sink,
    )

    expect(opened.map((unit) => unit.params.n)).toEqual([1, 1, 1])
    expect(opened.map((unit) => unit.outputRetention)).toEqual([
      'candidate',
      'candidate',
      'candidate',
    ])
    expect(new Set(opened.map((unit) => unit.clientRequestId)).size).toBe(3)
  })

  it('计费内置渠道：整批合成一条 BFF 任务，让积分预留覆盖整批', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ ...allCapabilitiesOff(), 'billing:credits': true }))
    await bootstrapClientCapabilities(true, '')
    fetchMock.mockRestore()
    overlay.bypassBillingGuard = true
    const settings = builtinSettings(channelWith(['generate']))
    stubHangingQueue()
    const { sink, opened } = recordingSink()

    startGeneration(
      {
        settings,
        profile: getActiveApiProfile(settings),
        params: { ...DEFAULT_PARAMS, n: 3 },
        variants: [{ prompt: '一只猫', inputImageDataUrls: [], context: 'a' }],
      },
      sink,
    )

    expect(opened).toHaveLength(1)
    expect(opened[0]!.params.n).toBe(3)
  })
})

describe('产品事件', () => {
  const start = (settings: AppSettings, sink = recordingSink().sink) =>
    startGeneration(
      {
        settings,
        profile: getActiveApiProfile(settings),
        params: { ...DEFAULT_PARAMS, n: 1 },
        variants: [{ prompt: '不能进事件的提示词', inputImageDataUrls: [], context: 'a' }],
        surface: 'canvas',
      },
      sink,
    )

  it('任务已删除时不把媒体拉取成功计为交付', async () => {
    const settings = builtinSettings(channelWith(['generate', 'n']))
    stubQueueFlow()
    const delivered = vi.fn(async () => false)
    start(settings, { ...recordingSink().sink, delivered })
    await vi.waitFor(() => expect(overlay.settled).toHaveBeenCalled())
    expect(delivered).toHaveBeenCalled()
    expect(track.mock.calls.map(([item]) => item.event)).not.toContain('generation_delivered')
  })

  it('受理与到手各报一次，用同一个任务号关联，且不带提示词', async () => {
    const settings = builtinSettings(channelWith(['generate', 'n']))
    stubQueueFlow()
    start(settings)

    await vi.waitFor(() =>
      expect(track).toHaveBeenCalledWith({
        event: 'generation_delivered',
        properties: expect.objectContaining({ task_id: 'rid-1', surface: 'canvas' }),
      }),
    )
    expect(track.mock.calls.map(([item]) => item.event)).toEqual([
      'composer_submitted',
      'generation_requested',
      'generation_accepted',
      'generation_media_fetched',
      'generation_delivered',
    ])
    expect(track).toHaveBeenCalledWith({
      event: 'generation_accepted',
      properties: expect.objectContaining({ task_id: 'rid-1', surface: 'canvas' }),
    })
    expect(JSON.stringify(track.mock.calls)).not.toContain('提示词')
  })

  it('没受理就失败只报提交失败', async () => {
    const settings = builtinSettings(channelWith(['generate', 'n']))
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'))
    start(settings)

    await vi.waitFor(() =>
      expect(track.mock.calls.map(([item]) => item.event)).toEqual([
        'composer_submitted',
        'generation_requested',
        'generation_unacknowledged',
      ]),
    )
    expect(track).toHaveBeenLastCalledWith({
      event: 'generation_unacknowledged',
      properties: expect.objectContaining({ reason_code: 'network' }),
    })
  })
})

describe('受理与结算通知', () => {
  it('submit 被受理：队列号交给宿主落盘，顶栏跟着知道有一次预扣', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    stubQueueFlow()
    const { sink, references, delivered } = recordingSink()

    startGeneration(
      {
        settings,
        profile: getActiveApiProfile(settings),
        params: { ...DEFAULT_PARAMS, n: 1 },
        variants: [{ prompt: '一只猫', inputImageDataUrls: [], context: 'a' }],
      },
      sink,
    )
    await vi.waitFor(() => expect(delivered).toHaveLength(1))

    expect(references).toEqual([{ kind: 'queue', requestId: 'rid-1' }])
    expect(overlay.accepted).toHaveBeenCalledTimes(1)
    expect(overlay.settled).toHaveBeenCalledTimes(1)
  })
  it('多图中一张下载失败时保留队列号，余额刷新但不报成提交失败', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.endsWith('/submit'))
        return Response.json({ request_id: 'rid-multi', status: 'queued' })
      const requestUrl = new URL(url, 'https://test.example')
      if (requestUrl.pathname.endsWith('/status')) {
        expect(requestUrl.searchParams.get('pollRequestId')).toBeTruthy()
        return Response.json({
          status: 'completed',
          result: { images: [0, 1, 2, 3].map((index) => ({ index, mime: 'image/png' })) },
        })
      }
      if (!/\/image\/[0-3]$/.test(url)) throw new Error(`unexpected request: ${url}`)
      return new Response('pixels', { status: url.endsWith('/image/2') ? 503 : 200 })
    })
    const { sink, failures, references, delivered } = recordingSink()
    startGeneration(
      {
        settings,
        profile: getActiveApiProfile(settings),
        params: { ...DEFAULT_PARAMS, n: 1 },
        variants: [{ prompt: 'test', inputImageDataUrls: [], context: 'a' }],
      },
      sink,
    )
    await vi.waitFor(() => expect(failures[0]?.deliveryStatus).toBe('retryable'))
    expect(references).toEqual([{ kind: 'queue', requestId: 'rid-multi' }])
    expect(delivered).toEqual([])
    expect(overlay.errored).not.toHaveBeenCalled()
    expect(overlay.settled).toHaveBeenCalledTimes(1)
  })

  it('任务行落盘失败：不发请求，标错并发出结算通知', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const { sink, failures } = recordingSink()
    sink.persisted = async () => {
      throw new DOMException('IndexedDB is full', 'QuotaExceededError')
    }

    startGeneration(
      {
        settings,
        profile: getActiveApiProfile(settings),
        params: { ...DEFAULT_PARAMS, n: 1 },
        variants: [{ prompt: '一只猫', inputImageDataUrls: [], context: 'a' }],
      },
      sink,
    )
    await vi.waitFor(() => expect(failures).toHaveLength(1))

    expect(failures[0]!.text).toBe('浏览器存储空间不足，请清理后重试')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(overlay.errored).toHaveBeenCalledTimes(1)
    expect(overlay.settled).toHaveBeenCalledTimes(1)
  })

  it('服务端受理后就决议 onAcknowledged，不等出图结束', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    let ack: Promise<void> | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.endsWith('/submit'))
        return Response.json({ request_id: 'rid-1', status: 'queued', submitted_at: 0 })
      return new Promise<Response>(() => {})
    })

    startGeneration(
      {
        settings,
        profile: getActiveApiProfile(settings),
        params: { ...DEFAULT_PARAMS, n: 1 },
        variants: [{ prompt: '一只猫', inputImageDataUrls: [], context: 'a' }],
        onAcknowledged: (promise) => {
          ack = promise
        },
      },
      recordingSink().sink,
    )

    await vi.waitFor(() => expect(ack).toBeDefined())
    await ack
  })

  it('提交失败时也会决议 onAcknowledged', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    let ack: Promise<void> | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.endsWith('/submit')) return new Response('submit failed', { status: 500 })
      throw new Error(`unexpected fetch in test: ${url}`)
    })

    startGeneration(
      {
        settings,
        profile: getActiveApiProfile(settings),
        params: { ...DEFAULT_PARAMS, n: 1 },
        variants: [{ prompt: '一只猫', inputImageDataUrls: [], context: 'a' }],
        onAcknowledged: (promise) => {
          ack = promise
        },
      },
      recordingSink().sink,
    )

    await vi.waitFor(() => expect(ack).toBeDefined())
    await ack
  })

  it('调度器决定不发时也会决议 onAcknowledged，提交按钮不会一直锁着', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    let ack: Promise<void> | undefined
    const { sink } = recordingSink()
    sink.schedule = (_handle, _send, acknowledge) => {
      acknowledge()
    }

    startGeneration(
      {
        settings,
        profile: getActiveApiProfile(settings),
        params: { ...DEFAULT_PARAMS, n: 1 },
        variants: [{ prompt: '一只猫', inputImageDataUrls: [], context: 'a' }],
        onAcknowledged: (promise) => {
          ack = promise
        },
      },
      sink,
    )

    await vi.waitFor(() => expect(ack).toBeDefined())
    await ack
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('刷新后续跑与首次提交同一套收尾', () => {
  /** 续跑这一条只会走 status，成功与失败都在那一响里定。 */
  function stubResumeStatus(status: Record<string, unknown>): void {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (new URL(url, 'https://example.test').pathname.endsWith('/status'))
        return Response.json({ request_id: 'rid-1', ...status })
      throw new Error(`unexpected fetch in test: ${url}`)
    })
  }

  it('内容安全拒绝：交给宿主的是可行动的那句，不是上游原文', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    stubResumeStatus({
      status: 'failed',
      submitted_at: 0,
      error: { message: 'rejected by our safety system', type: 'content_policy' },
    })
    const { sink, failures } = recordingSink()

    await resumeGeneration(
      { settings, prompt: '一只猫', params: { ...DEFAULT_PARAMS }, requestId: 'rid-1' },
      0,
      sink,
    )

    expect(failures[0]!.code).toBe('content_policy')
    expect(failures[0]!.text).toContain('内容审核')
    expect(failures[0]!.text).not.toContain('safety system')
  })

  it('restored model-unavailable failures ask for another model without upstream details', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    stubResumeStatus({
      status: 'failed',
      submitted_at: 0,
      error: {
        message: 'Grok model channel is temporarily unavailable. Please try again later.',
        type: 'model_unavailable',
      },
    })
    const { sink, failures } = recordingSink()
    await resumeGeneration(
      { settings, prompt: '一只猫', params: { ...DEFAULT_PARAMS }, requestId: 'rid-1' },
      0,
      sink,
    )
    expect(failures[0]!.text).toBe('该模型暂不可用，请换其他模型')
    expect(failures[0]!.code).toBe('model_unavailable')
  })

  it('续跑落地也结算：出错与结束的通知都要发，否则余额停在续跑之前那一份', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    stubResumeStatus({
      status: 'failed',
      submitted_at: 0,
      error: { message: '上游炸了', type: 'upstream_error' },
    })
    const { sink } = recordingSink()

    await resumeGeneration(
      { settings, prompt: '一只猫', params: { ...DEFAULT_PARAMS }, requestId: 'rid-1' },
      0,
      sink,
    )

    expect(overlay.errored).toHaveBeenCalledTimes(1)
    expect(overlay.settled).toHaveBeenCalledTimes(1)
  })

  /**
   * 重发要带的输入图不在记录里（工作台只存 id，位图在 IndexedDB），刷新后那一行可能已经没了。
   * 取不到也是这一次提交失败：必须与请求失败走同一条标错 + 结算通知，
   * 在 module 外面自己 catch 掉就会留下一条永远 running 的任务、余额也停在发起之前那一份。
   */
  it('重发要现取的输入图取不到：不发请求，标错并发出结算通知', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const { sink, failures } = recordingSink()

    await resumeGeneration(
      {
        settings,
        prompt: '一只猫',
        params: { ...DEFAULT_PARAMS },
        clientRequestId: 'request-1',
        resend: async () => {
          throw new UserFacingError('输入图已丢失')
        },
      },
      0,
      sink,
    )

    expect(failures[0]!.text).toBe('输入图已丢失')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(overlay.errored).toHaveBeenCalledTimes(1)
    expect(overlay.settled).toHaveBeenCalledTimes(1)
  })

  it('续跑没有队列号时沿用原来的幂等键重提交', async () => {
    const settings = builtinSettings(channelWith(['generate']))
    const bodies: unknown[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.endsWith('/submit')) {
        bodies.push(JSON.parse(String(init?.body)))
        return Response.json({ request_id: 'rid-1', status: 'queued', submitted_at: 0 })
      }
      return new Promise<Response>(() => {})
    })
    const { sink } = recordingSink()

    void resumeGeneration(
      {
        settings,
        prompt: '一只猫',
        params: { ...DEFAULT_PARAMS, n: 1 },
        clientRequestId: 'same-key',
      },
      0,
      sink,
    )

    await vi.waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ client_request_id: 'same-key' })
  })
})

describe('门禁', () => {
  it('内置渠道没账号：一条也不开，只弹登录框', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ ...allCapabilitiesOff(), 'accounts:login': true }))
    await bootstrapClientCapabilities(true, '')
    fetchMock.mockRestore()
    setSignedIn(false)
    const settings = builtinSettings(channelWith(['generate']))
    stubHangingQueue()
    const { sink, opened } = recordingSink()
    // 这个文件跑在 node 环境里，登录框事件要有个 window 才发得出去。
    vi.stubGlobal('window', new EventTarget())
    const prompted = vi.fn()
    const unsubscribe = subscribeLoginPrompt(prompted)

    try {
      startGeneration(
        {
          settings,
          profile: getActiveApiProfile(settings),
          params: { ...DEFAULT_PARAMS, n: 1 },
          variants: [{ prompt: '一只猫', inputImageDataUrls: [], context: 'a' }],
        },
        sink,
      )
    } finally {
      unsubscribe()
      vi.unstubAllGlobals()
    }

    expect(prompted.mock.calls).toEqual([['gated-action']])
    expect(opened).toEqual([])
  })
})

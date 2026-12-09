import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

// Inject before importing config, which captures process environment at module initialization.
process.env.UPSTREAM_BASE_URL = 'http://localhost:9999'
process.env.UPSTREAM_API_KEY = 'gateway-key'
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? ''
process.env.PORT = '0'

const { callUpstream, setUpstreamFetchForTesting } = await import('../../lib/upstream')
const { _setChannelsForTesting } = await import('../../lib/channels')
const { extractMeta, resolveImageBytesRef } = await import('../../lib/extractImages')
const {
  VERTEX_MAX_INPUT_IMAGES,
  VERTEX_RATE_LIMIT_BACKOFF_MS,
  parseVertexRateLimitBackoff,
  setVertexRateLimitBackoffForTesting,
  withVertexRateLimitRetry,
} = await import('../../lib/upstream/vertex')
const { acquireChannelSlot, channelSlotStateForTesting } = await import(
  '../../lib/upstream/concurrency'
)
const { extractUpstreamFailure, UpstreamResultUnknownError } = await import(
  '../../lib/upstream/errors'
)
const { isRetryableError } = await import('../../lib/retry')
const { partialFailureOf } = await import('../../lib/upstream/partial')
const { defaultChannelsPath } = await import('../../lib/channels')
type InternalChannel = import('../../lib/channels').InternalChannel
type TestFetch = NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>
type FetchCall = { url: string; init: Parameters<TestFetch>[1] }

const BASE = 'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google'
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgAAIAAAUAAeImBZsAAAAASUVORK5CYII='

const vertexChannel: InternalChannel = {
  id: 'vertex-images',
  kind: 'gemini-queue',
  label: 'Vertex AI',
  baseUrl: BASE,
  auth: { type: 'bearer', secretRef: 'VERTEX_API_KEY', secret: 'vertex-test-key' },
  allowedPaths: ['models/gemini-nano-banana-2.1:generateContent'],
  models: [
    { id: 'gemini-nano-banana-2.1', imageSizes: ['1K', '2K'] as const },
    { id: 'gemini-3-pro-image', imageSizes: ['1K', '2K'] as const },
    { id: 'gemini-3.1-flash-lite-image', imageSizes: ['1K'] as const },
  ].map(({ id, imageSizes }) => ({
    id,
    label: id,
    capabilities: ['generate', 'edit', 'size'],
    imageSizes: [...imageSizes],
  })),
  defaults: { apiMode: 'images', timeout: 600 },
  modelMaxConcurrency: {
    'gemini-nano-banana-2.1': 2,
    'gemini-3-pro-image': 2,
    'gemini-3.1-flash-lite-image': 2,
  },
}

const PRO_GATE = 'vertex-images/gemini-3-pro-image'

/** 与 2026-10-22 global 端点实测响应同形：图片 part 旁带一大段 thoughtSignature。 */
function vertexResponse(mimeType = 'image/png') {
  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ inlineData: { mimeType, data: TINY_PNG_B64 }, thoughtSignature: 'sig' }],
        },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: { promptTokenCount: 34, candidatesTokenCount: 1120 },
    modelVersion: 'gemini-nano-banana-2.1',
  }
}

describe('callUpstream Vertex AI direct channel', () => {
  let calls: FetchCall[] = []

  beforeEach(() => {
    calls = []
    _setChannelsForTesting([vertexChannel])
    setUpstreamFetchForTesting((async (
      input: Parameters<TestFetch>[0],
      init: Parameters<TestFetch>[1],
    ) => {
      calls.push({ url: typeof input === 'string' ? input : input.toString(), init })
      return new Response(JSON.stringify(vertexResponse()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as TestFetch)
  })

  afterEach(() => {
    setUpstreamFetchForTesting()
    _setChannelsForTesting([])
  })

  it('posts generateContent to the global publisher root with x-goog-api-key only', async () => {
    await callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-2.1',
      request: { prompt: '街角咖啡店，招牌写「晨光」', aspect_ratio: '16:9', image_size: '2K' },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`${BASE}/models/gemini-nano-banana-2.1:generateContent`)
    const headers = new Headers(calls[0]!.init?.headers as HeadersInit)
    expect(headers.get('x-goog-api-key')).toBe('vertex-test-key')
    expect(headers.get('x-api-key')).toBeNull()
    expect(headers.get('authorization')).toBeNull()
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({
      contents: [{ role: 'user', parts: [{ text: '街角咖啡店，招牌写「晨光」' }] }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        imageConfig: { aspectRatio: '16:9', imageSize: '2K' },
        thinkingConfig: { thinkingLevel: 'minimal' },
      },
    })
  })

  it('sends reference images as inlineData parts after the prompt', async () => {
    await callUpstream({
      provider: 'gemini',
      model: 'gemini-3-pro-image',
      request: {
        prompt: '把杯子换成蓝色',
        input_images: [`data:image/png;base64,${TINY_PNG_B64}`, 'data:image/jpeg;base64,AAAA'],
      },
    })
    const body = JSON.parse(calls[0]!.init?.body as string)
    expect(body.contents[0].parts).toEqual([
      { text: '把杯子换成蓝色' },
      { inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } },
      { inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } },
    ])
  })

  it('raises the shared 512 tier to 1K on models whose smallest size is 1K', async () => {
    await callUpstream({
      provider: 'gemini',
      model: 'gemini-3-pro-image',
      request: {
        prompt: 'a cup',
        extra: { generationConfig: { imageConfig: { imageSize: '512', aspectRatio: '1:1' } } },
      },
    })
    const body = JSON.parse(calls[0]!.init?.body as string)
    expect(body.generationConfig.imageConfig).toEqual({ imageSize: '1K', aspectRatio: '1:1' })
  })

  it.each([
    ['gemini-3.1-flash-lite-image', '2K', '1K'],
    ['gemini-3.1-flash-lite-image', '512', '1K'],
    ['gemini-3-pro-image', '4K', '2K'],
    ['gemini-nano-banana-2.1', '512', '1K'],
    ['gemini-3.1-flash-lite-image', '8K', '1K'],
  ])('sends %s the nearest declared size instead of %s: %s', async (model, asked, sent) => {
    await callUpstream({
      provider: 'gemini',
      model,
      request: { prompt: 'a cup', image_size: asked },
    })
    const body = JSON.parse(calls[0]!.init?.body as string)
    expect(body.generationConfig.imageConfig.imageSize).toBe(sent)
  })

  it.each([
    ['an unsupported extra override', { generationConfig: { imageConfig: { imageSize: '2K' } } }],
    ['a non-string extra override', { generationConfig: { imageConfig: { imageSize: 2 } } }],
  ])('lowers %s the upstream finally receives to a declared size', async (_case, extra) => {
    await callUpstream({
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite-image',
      request: { prompt: 'a cup', image_size: '1K', extra },
    })
    const body = JSON.parse(calls[0]!.init?.body as string)
    expect(body.generationConfig.imageConfig.imageSize).toBe('1K')
  })

  it.each([
    ['a null imageConfig override', { generationConfig: { imageConfig: null } }],
    ['a string imageConfig override', { generationConfig: { imageConfig: '2K' } }],
  ])('still refuses %s as a malformed config', async (_case, extra) => {
    const failure = await callUpstream({
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite-image',
      request: { prompt: 'a cup', image_size: '1K', extra },
    }).catch((error: unknown) => error)
    expect((failure as Error).message).toContain('分辨率配置无效')
    expect((failure as { upstreamStatus?: number }).upstreamStatus).toBe(400)
    expect(calls).toEqual([])
  })

  it('accepts a flat size the extra override replaces with a supported one', async () => {
    await callUpstream({
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite-image',
      request: {
        prompt: 'a cup',
        image_size: '2K',
        extra: { generationConfig: { imageConfig: { imageSize: '1K', aspectRatio: '1:1' } } },
      },
    })
    const body = JSON.parse(calls[0]!.init?.body as string)
    expect(body.generationConfig.imageConfig).toEqual({ imageSize: '1K', aspectRatio: '1:1' })
  })

  it(`refuses more than ${VERTEX_MAX_INPUT_IMAGES} reference images before calling upstream`, async () => {
    const input_images = Array.from(
      { length: VERTEX_MAX_INPUT_IMAGES + 1 },
      () => `data:image/png;base64,${TINY_PNG_B64}`,
    )
    await expect(
      callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup', input_images },
      }),
    ).rejects.toThrow(`${VERTEX_MAX_INPUT_IMAGES} 张参考图`)
    expect(calls).toEqual([])
  })

  it('fans out n requests and merges every candidate image', async () => {
    const result = await callUpstream({
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite-image',
      request: { prompt: 'a cup', n: 3 },
    })
    expect(calls).toHaveLength(3)
    expect(extractMeta('gemini', result.payload).images.map((image) => image.index)).toEqual([
      0, 1, 2,
    ])
  })

  describe('multi-image requests', () => {
    let inFlight = 0
    let peak = 0
    let bodies: Array<Record<string, unknown>> = []
    let inFlightByModel = new Map<string, number>()
    let peakByModel = new Map<string, number>()

    /** 每条请求在途一小段时间再回，峰值只取决于渠道上限，与计时快慢无关。 */
    function useSlowUpstream(hold: (signal?: AbortSignal | null) => Promise<void>) {
      inFlight = 0
      peak = 0
      bodies = []
      inFlightByModel = new Map()
      peakByModel = new Map()
      setUpstreamFetchForTesting((async (
        input: Parameters<TestFetch>[0],
        init: Parameters<TestFetch>[1],
      ) => {
        const model = String(input).match(/models\/([^:]+):/)![1]!
        bodies.push(JSON.parse(init?.body as string))
        inFlight += 1
        peak = Math.max(peak, inFlight)
        const mine = (inFlightByModel.get(model) ?? 0) + 1
        inFlightByModel.set(model, mine)
        peakByModel.set(model, Math.max(peakByModel.get(model) ?? 0, mine))
        try {
          await hold(init?.signal)
        } finally {
          inFlight -= 1
          inFlightByModel.set(model, inFlightByModel.get(model)! - 1)
        }
        return new Response(JSON.stringify(vertexResponse()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as unknown as TestFetch)
    }

    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5))
    async function waitUntil(ready: () => boolean) {
      for (let attempt = 0; attempt < 400 && !ready(); attempt++) await tick()
    }

    it('splits n into single-image requests with at most two in flight', async () => {
      useSlowUpstream(tick)
      const result = await callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup', n: 5 },
      })
      expect(bodies).toHaveLength(5)
      for (const body of bodies) {
        expect(body.generationConfig).not.toHaveProperty('candidateCount')
      }
      expect(peak).toBe(2)
      expect(extractMeta('gemini', result.payload).images).toHaveLength(5)
      expect(channelSlotStateForTesting(PRO_GATE)).toEqual({ active: 0, waiting: 0 })
    })

    it('shares two slots per model across tasks, each model on its own gate', async () => {
      useSlowUpstream(tick)
      await Promise.all([
        callUpstream({
          provider: 'gemini',
          model: 'gemini-3-pro-image',
          request: { prompt: 'a', n: 2 },
        }),
        callUpstream({
          provider: 'gemini',
          model: 'gemini-3-pro-image',
          request: { prompt: 'b', n: 2 },
        }),
        callUpstream({
          provider: 'gemini',
          model: 'gemini-nano-banana-2.1',
          request: { prompt: 'c', n: 3 },
        }),
      ])
      expect(bodies).toHaveLength(7)
      expect(peakByModel.get('gemini-3-pro-image')).toBe(2)
      expect(peakByModel.get('gemini-nano-banana-2.1')).toBe(2)
      // 按模型各算各的：Pro 排满时 2.1 照样能发。
      expect(peak).toBe(4)
      expect(channelSlotStateForTesting(PRO_GATE)).toEqual({ active: 0, waiting: 0 })
      expect(channelSlotStateForTesting('vertex-images')).toEqual({ active: 0, waiting: 0 })
    })

    it('gives a queued request up on cancel without taking a slot', async () => {
      let releaseFirst = () => {}
      const held = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      useSlowUpstream(() => held)
      const running = callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a', n: 2 },
      })
      const controller = new AbortController()
      const queued = callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'b' },
        signal: controller.signal,
      }).catch((error: unknown) => error)
      await waitUntil(() => inFlight === 2 && channelSlotStateForTesting(PRO_GATE).waiting === 1)
      expect(channelSlotStateForTesting(PRO_GATE)).toEqual({ active: 2, waiting: 1 })
      controller.abort()
      expect(await queued).toBeInstanceOf(Error)
      expect(channelSlotStateForTesting(PRO_GATE)).toEqual({ active: 2, waiting: 0 })
      releaseFirst()
      await running
      expect(bodies).toHaveLength(2)
      expect(channelSlotStateForTesting(PRO_GATE)).toEqual({ active: 0, waiting: 0 })
    })

    it('refuses a candidateCount override, which Vertex answers with 400', async () => {
      const failure = await callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup', extra: { generationConfig: { candidateCount: 2 } } },
      }).catch((error: unknown) => error)
      expect((failure as { upstreamStatus?: number }).upstreamStatus).toBe(400)
      expect(calls).toEqual([])
    })
  })

  describe('rate limiting (429)', () => {
    let attempts: string[] = []

    /** 按顺序回放状态码；放完一律 200。429 体与 2026-10-22 实测同形。 */
    function useStatuses(statuses: number[]) {
      attempts = []
      const queue = [...statuses]
      setUpstreamFetchForTesting((async (input: Parameters<TestFetch>[0]) => {
        attempts.push(String(input))
        const status = queue.shift() ?? 200
        if (status === 200)
          return new Response(JSON.stringify(vertexResponse()), {
            status,
            headers: { 'content-type': 'application/json' },
          })
        return new Response(
          JSON.stringify({
            error: {
              code: status,
              message:
                status === 429
                  ? 'Resource has been exhausted (e.g. check quota).'
                  : 'Request contains an invalid argument.',
              status: status === 429 ? 'RESOURCE_EXHAUSTED' : 'INVALID_ARGUMENT',
            },
          }),
          { status, headers: { 'content-type': 'application/json' } },
        )
      }) as unknown as TestFetch)
    }

    beforeEach(() => setVertexRateLimitBackoffForTesting([1, 1, 1]))
    afterEach(() => setVertexRateLimitBackoffForTesting())

    it('backs off and resends inside the request until Vertex accepts it', async () => {
      useStatuses([429, 429])
      const result = await callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup' },
      })
      expect(attempts).toHaveLength(3)
      expect(extractMeta('gemini', result.payload).images).toHaveLength(1)
      expect(channelSlotStateForTesting(PRO_GATE)).toEqual({ active: 0, waiting: 0 })
    })

    it('keeps the images that already came back when one fan-out request is throttled', async () => {
      useStatuses([200, 429])
      const result = await callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup', n: 2 },
      })
      // 两条各发一次，只有被 429 的那条重发：已出的图不重做。
      expect(attempts).toHaveLength(3)
      expect(extractMeta('gemini', result.payload).images).toHaveLength(2)
    })

    it('gives up after the backoff with a plainly worded 429 the task retry does not rerun', async () => {
      useStatuses([429, 429, 429, 429, 429])
      const failure = (await callUpstream({
        provider: 'gemini',
        model: 'gemini-3.1-flash-lite-image',
        request: { prompt: 'a cup' },
      }).catch((error: unknown) => error)) as Error & { upstreamStatus?: number }
      expect(attempts).toHaveLength(1 + VERTEX_RATE_LIMIT_BACKOFF_MS.length)
      expect(failure.upstreamStatus).toBe(429)
      // 整单重跑只会把同样的 n 条请求再撞一遍同一个按模型的限流（2026-10-29 Lite 事故）。
      expect(isRetryableError(failure)).toBe(false)
      expect(failure.message).toContain('上游限流')
      expect(failure.message).not.toContain('check quota')
      expect(extractUpstreamFailure(failure)).toEqual({
        status: 429,
        body: expect.stringContaining('RESOURCE_EXHAUSTED'),
      })
    })

    it('delivers the images that came back and records the throttled rest', async () => {
      // 一条出图，另一条首发 + 3 次退避全是 429：交付那一张，缺口记在结果里供按张结算。
      useStatuses([200, 429, 429, 429, 429])
      const result = await callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup', n: 2 },
      })
      expect(attempts).toHaveLength(2 + VERTEX_RATE_LIMIT_BACKOFF_MS.length)
      expect(extractMeta('gemini', result.payload).images).toHaveLength(1)
      expect(partialFailureOf(result.payload)).toEqual({
        requested: 2,
        failed: 1,
        type: 'rate_limited',
      })
      expect(channelSlotStateForTesting(PRO_GATE)).toEqual({ active: 0, waiting: 0 })
    })

    it('keeps the whole order for reconciliation when one fan-out request has an unknown result', async () => {
      // 一条出图，另一条连接中途断开：那条可能已经出图计费，不能按“没出图”部分交付再退钱。
      attempts = []
      let call = 0
      setUpstreamFetchForTesting((async (input: Parameters<TestFetch>[0]) => {
        attempts.push(String(input))
        if (call++ === 1) throw new TypeError('socket hang up')
        return new Response(JSON.stringify(vertexResponse()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as unknown as TestFetch)
      const failure = await callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup', n: 2 },
      }).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(UpstreamResultUnknownError)
      // task-runner 只认这个标记才把任务交给核查，不走失败退款。
      expect(
        (failure as InstanceType<typeof UpstreamResultUnknownError>).requiresReconciliation,
      ).toBe(true)
      expect(attempts).toHaveLength(2)
      expect(channelSlotStateForTesting(PRO_GATE)).toEqual({ active: 0, waiting: 0 })
    })

    it('rethrows a cancelled order as is instead of turning it into a reconciliation', async () => {
      const controller = new AbortController()
      let call = 0
      setUpstreamFetchForTesting((async () => {
        if (call++ === 1) {
          setTimeout(() => controller.abort(), 1)
          throw new TypeError('socket hang up')
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
        return new Response(JSON.stringify(vertexResponse()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as unknown as TestFetch)
      const failure = (await callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup', n: 2 },
        signal: controller.signal,
      }).catch((error: unknown) => error)) as { requiresReconciliation?: boolean }
      expect(failure).toBeDefined()
      expect(failure.requiresReconciliation).not.toBe(true)
      expect(channelSlotStateForTesting(PRO_GATE)).toEqual({ active: 0, waiting: 0 })
    })

    it('does not hand an order whose every image was throttled back to the task retry', async () => {
      useStatuses(Array.from({ length: 2 * (1 + VERTEX_RATE_LIMIT_BACKOFF_MS.length) }, () => 429))
      const failure = (await callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup', n: 2 },
      }).catch((error: unknown) => error)) as Error & { upstreamStatus?: number }
      expect(failure.upstreamStatus).toBe(429)
      expect(isRetryableError(failure)).toBe(false)
    })

    describe('falling back to another Vertex model', () => {
      const LITE = 'gemini-3.1-flash-lite-image'
      const FALLBACK = 'gemini-nano-banana-2.1'

      /** 原模型一律 429；回落模型按顺序回放状态码，放完一律 200。 */
      let bodies: string[] = []
      function throttle(model: string, fallbackStatuses: number[] = []) {
        attempts = []
        bodies = []
        const queue = [...fallbackStatuses]
        setUpstreamFetchForTesting((async (
          input: Parameters<TestFetch>[0],
          init: Parameters<TestFetch>[1],
        ) => {
          const url = String(input)
          attempts.push(url)
          bodies.push(String(init?.body ?? ''))
          const status = url.includes(`/models/${model}:`) ? 429 : (queue.shift() ?? 200)
          if (status === 200)
            return new Response(JSON.stringify(vertexResponse()), {
              status,
              headers: { 'content-type': 'application/json' },
            })
          return new Response(
            JSON.stringify({
              error: { code: status, message: 'Resource exhausted.', status: 'RESOURCE_EXHAUSTED' },
            }),
            { status, headers: { 'content-type': 'application/json' } },
          )
        }) as unknown as TestFetch)
      }
      const onModel = (model: string) =>
        attempts.filter((url) => url.includes(`/models/${model}:`)).length

      it('fills every throttled image of an 8-image order from the fallback model', async () => {
        throttle(LITE)
        const result = await callUpstream({
          provider: 'gemini',
          model: LITE,
          request: { prompt: 'a cup', n: 8 },
          rateLimitFallbackModel: FALLBACK,
        })
        expect(extractMeta('gemini', result.payload).images).toHaveLength(8)
        expect(onModel(LITE)).toBe(8 * (1 + VERTEX_RATE_LIMIT_BACKOFF_MS.length))
        expect(onModel(FALLBACK)).toBe(8)
        expect((result.payload as Record<string, unknown>).model_fallback).toEqual({
          requested_model: LITE,
          model: FALLBACK,
          images: 8,
        })
        expect(channelSlotStateForTesting(`vertex-images/${LITE}`)).toEqual({
          active: 0,
          waiting: 0,
        })
        expect(channelSlotStateForTesting(`vertex-images/${FALLBACK}`)).toEqual({
          active: 0,
          waiting: 0,
        })
      })

      it('records the fallback on a single-image order too', async () => {
        throttle(LITE)
        const result = await callUpstream({
          provider: 'gemini',
          model: LITE,
          request: { prompt: 'a cup' },
          rateLimitFallbackModel: FALLBACK,
        })
        expect(extractMeta('gemini', result.payload).images).toHaveLength(1)
        expect((result.payload as Record<string, unknown>).model_fallback).toEqual({
          requested_model: LITE,
          model: FALLBACK,
          images: 1,
        })
      })

      it('sends the fallback with sizes the fallback model accepts', async () => {
        throttle(FALLBACK)
        await callUpstream({
          provider: 'gemini',
          model: FALLBACK,
          request: { prompt: 'a cup', image_size: '2K' },
          rateLimitFallbackModel: LITE,
        })
        // Lite 只声明了 1K：回落请求按 Lite 自己的档位收口，原模型的请求仍是 2K。
        expect(attempts.at(-1)).toContain(`/models/${LITE}:`)
        expect(bodies[0]).toContain('"imageSize":"2K"')
        expect(bodies.at(-1)).toContain('"imageSize":"1K"')
      })

      it('the fallback request carries the same default thinking level', async () => {
        throttle(LITE)
        await callUpstream({
          provider: 'gemini',
          model: LITE,
          request: { prompt: 'a cup' },
          rateLimitFallbackModel: FALLBACK,
        })
        expect(attempts.at(-1)).toContain(`/models/${FALLBACK}:`)
        expect(bodies[0]).toContain('"thinkingConfig":{"thinkingLevel":"minimal"}')
        expect(bodies.at(-1)).toContain('"thinkingConfig":{"thinkingLevel":"minimal"}')
      })

      it('fails without a task retry when the fallback is throttled as well', async () => {
        throttle(
          LITE,
          Array.from({ length: 1 + VERTEX_RATE_LIMIT_BACKOFF_MS.length }, () => 429),
        )
        const failure = (await callUpstream({
          provider: 'gemini',
          model: LITE,
          request: { prompt: 'a cup' },
          rateLimitFallbackModel: FALLBACK,
        }).catch((error: unknown) => error)) as Error & { upstreamStatus?: number }
        expect(failure.upstreamStatus).toBe(429)
        expect(isRetryableError(failure)).toBe(false)
        expect(onModel(FALLBACK)).toBe(1 + VERTEX_RATE_LIMIT_BACKOFF_MS.length)
      })

      it('does not fall back on errors other than 429', async () => {
        useStatuses([400])
        const failure = (await callUpstream({
          provider: 'gemini',
          model: LITE,
          request: { prompt: 'a cup' },
          rateLimitFallbackModel: FALLBACK,
        }).catch((error: unknown) => error)) as Error & { upstreamStatus?: number }
        expect(failure.upstreamStatus).toBe(400)
        expect(attempts).toHaveLength(1)
      })

      describe('total duration cap from submission', () => {
        it('sends straight to the fallback once the order is already past the cap', async () => {
          throttle(LITE)
          const result = await callUpstream({
            provider: 'gemini',
            model: LITE,
            request: { prompt: 'a cup', n: 2 },
            rateLimitFallbackModel: FALLBACK,
            rateLimitFallbackAt: Date.now() - 1,
          })
          expect(extractMeta('gemini', result.payload).images).toHaveLength(2)
          expect(onModel(LITE)).toBe(0)
          expect(onModel(FALLBACK)).toBe(2)
          expect((result.payload as Record<string, unknown>).model_fallback).toEqual({
            requested_model: LITE,
            model: FALLBACK,
            images: 2,
          })
        })

        it('skips a backoff wait that would run past the cap', async () => {
          setVertexRateLimitBackoffForTesting([60_000, 60_000, 60_000])
          throttle(LITE)
          const started = Date.now()
          const result = await callUpstream({
            provider: 'gemini',
            model: LITE,
            request: { prompt: 'a cup' },
            rateLimitFallbackModel: FALLBACK,
            rateLimitFallbackAt: Date.now() + 1_000,
          })
          expect(Date.now() - started).toBeLessThan(30_000)
          expect(extractMeta('gemini', result.payload).images).toHaveLength(1)
          expect(onModel(LITE)).toBe(1)
          expect(onModel(FALLBACK)).toBe(1)
        })

        it('does not resend to the original model when the backoff wakes up past the cap', async () => {
          setVertexRateLimitBackoffForTesting([20])
          const capAt = Date.now() + 50
          let sends = 0
          const failure = (await withVertexRateLimitRetry(
            async () => {
              sends += 1
              // 退避期间事件循环被占住，定时器醒来时已过总时限。
              setTimeout(() => {
                while (Date.now() < capAt + 5) {}
              }, 1)
              throw Object.assign(new Error('throttled'), { upstreamStatus: 429 })
            },
            new AbortController().signal,
            () => false,
            capAt,
          ).catch((error: unknown) => error)) as Error & { upstreamStatus?: number }
          expect(failure.upstreamStatus).toBe(429)
          expect(sends).toBe(1)
        })

        it('stops queueing for the original model when the cap arrives', async () => {
          throttle(LITE)
          // 原模型的两个排队位都被别的任务占着，这一张只能排队等。
          const held = [
            await acquireChannelSlot(`vertex-images/${LITE}`, 2),
            await acquireChannelSlot(`vertex-images/${LITE}`, 2),
          ]
          try {
            const result = await callUpstream({
              provider: 'gemini',
              model: LITE,
              request: { prompt: 'a cup' },
              rateLimitFallbackModel: FALLBACK,
              rateLimitFallbackAt: Date.now() + 50,
            })
            expect(extractMeta('gemini', result.payload).images).toHaveLength(1)
            expect(onModel(LITE)).toBe(0)
            expect(onModel(FALLBACK)).toBe(1)
            expect(channelSlotStateForTesting(`vertex-images/${LITE}`)).toEqual({
              active: 2,
              waiting: 0,
            })
          } finally {
            for (const release of held) release()
          }
        })

        it('fails the image when the fallback fails after the cap', async () => {
          throttle(LITE, [400])
          const failure = (await callUpstream({
            provider: 'gemini',
            model: LITE,
            request: { prompt: 'a cup' },
            rateLimitFallbackModel: FALLBACK,
            rateLimitFallbackAt: Date.now() - 1,
          }).catch((error: unknown) => error)) as Error & { upstreamStatus?: number }
          expect(failure.upstreamStatus).toBe(400)
          expect(onModel(LITE)).toBe(0)
          expect(onModel(FALLBACK)).toBe(1)
        })

        it('leaves the original model alone when there is no fallback', async () => {
          useStatuses([])
          const result = await callUpstream({
            provider: 'gemini',
            model: 'gemini-3-pro-image',
            request: { prompt: 'a cup' },
            rateLimitFallbackAt: Date.now() - 1,
          })
          expect(extractMeta('gemini', result.payload).images).toHaveLength(1)
          expect(attempts).toHaveLength(1)
        })
      })

      it('ignores a fallback that is the same model or not on the Vertex channel', async () => {
        for (const fallback of [LITE, 'gemini-3.1-flash-image', 'missing-model']) {
          throttle(LITE)
          const failure = (await callUpstream({
            provider: 'gemini',
            model: LITE,
            request: { prompt: 'a cup' },
            rateLimitFallbackModel: fallback,
          }).catch((error: unknown) => error)) as Error & { upstreamStatus?: number }
          expect(failure.upstreamStatus).toBe(429)
          expect(attempts.every((url) => url.includes(`/models/${LITE}:`))).toBe(true)
        }
      })
    })

    it('does not resend other upstream errors', async () => {
      useStatuses([400])
      const failure = (await callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup' },
      }).catch((error: unknown) => error)) as Error & { upstreamStatus?: number }
      expect(attempts).toHaveLength(1)
      expect(failure.upstreamStatus).toBe(400)
    })

    it('stops backing off on cancel and reports the cancel, not a 429', async () => {
      setVertexRateLimitBackoffForTesting([60_000])
      useStatuses([429])
      const controller = new AbortController()
      const pending = callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'a cup' },
        signal: controller.signal,
      }).catch((error: unknown) => error)
      for (let i = 0; i < 200 && attempts.length === 0; i++)
        await new Promise((resolve) => setTimeout(resolve, 5))
      controller.abort()
      const failure = (await pending) as Error & { upstreamStatus?: number }
      expect(failure).toBeInstanceOf(Error)
      expect(failure.upstreamStatus).toBeUndefined()
      expect(attempts).toHaveLength(1)
      expect(channelSlotStateForTesting(PRO_GATE)).toEqual({ active: 0, waiting: 0 })
    })
  })

  it('leaves non-Vertex Gemini models on the gateway with its own header', async () => {
    await callUpstream({
      provider: 'gemini',
      model: 'gemini-3.1-flash-image',
      request: { prompt: 'a cup', image_size: '512' },
    })
    expect(calls[0]!.url).toBe(
      'http://localhost:9999/v1beta/models/gemini-3.1-flash-image:generateContent',
    )
    const headers = new Headers(calls[0]!.init?.headers as HeadersInit)
    expect(headers.get('x-api-key')).toBe('gateway-key')
    expect(headers.get('x-goog-api-key')).toBeNull()
    expect(JSON.parse(calls[0]!.init?.body as string).generationConfig.imageConfig).toEqual({
      imageSize: '512',
    })
  })
})

describe('Vertex AI response parsing', () => {
  it('reads the image from candidates[].content.parts[].inlineData and ignores thoughtSignature', () => {
    const payload = vertexResponse('image/jpeg')
    expect(extractMeta('gemini', payload).images).toEqual([
      { index: 0, mime: 'image/jpeg', revised_prompt: undefined },
    ])
    expect(resolveImageBytesRef('gemini', payload, 0)).toEqual({
      kind: 'b64',
      data: TINY_PNG_B64,
      mime: 'image/jpeg',
    })
    expect(resolveImageBytesRef('gemini', payload, 1)).toBeNull()
  })
})

describe('Vertex AI size declarations', () => {
  it('declares the sizes each shipped Vertex model renders, without 512 or the unpriced 4K', () => {
    const shipped = JSON.parse(readFileSync(defaultChannelsPath(), 'utf8')) as {
      channels: { id: string; models: { id: string; imageSizes?: string[] }[] }[]
    }
    const vertex = shipped.channels.find((channel) => channel.id === 'vertex-images')
    // 2026-10-22 global 端点实测：512 三个模型都 400，Lite 只出 1K；Nano Banana 3 开放 1K / 2K。
    expect(Object.fromEntries(vertex!.models.map((model) => [model.id, model.imageSizes]))).toEqual(
      {
        'gemini-nano-banana-3': ['1K', '2K'],
        'gemini-nano-banana-2.1': ['1K', '2K'],
        'gemini-3-pro-image': ['1K', '2K'],
        'gemini-3.1-flash-lite-image': ['1K'],
      },
    )
  })
})

describe('VERTEX_RATE_LIMIT_BACKOFF_MS 配置', () => {
  it('defaults to minute-level steps and accepts a comma-separated override', () => {
    expect(parseVertexRateLimitBackoff(undefined)).toEqual([30_000, 60_000, 120_000])
    expect(parseVertexRateLimitBackoff(' ')).toEqual(VERTEX_RATE_LIMIT_BACKOFF_MS)
    expect(parseVertexRateLimitBackoff('20000, 45000,90000')).toEqual([20_000, 45_000, 90_000])
  })

  it('rejects malformed values instead of silently falling back', () => {
    for (const raw of ['abc', '1000,,2000', '-5', '0', '1.5', '700000'])
      expect(() => parseVertexRateLimitBackoff(raw)).toThrow(/VERTEX_RATE_LIMIT_BACKOFF_MS/)
  })
})

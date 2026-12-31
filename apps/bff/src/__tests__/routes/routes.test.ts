import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { resolve } from 'node:path'
import { insertTestTasks, resetTestDatabase, selectTestTasks } from '@image-playground/db/testing'
import { QUEUE_MAX_INPUT_IMAGES, QUEUE_PROMPT_MAX_CHARS } from '@image-playground/shared'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import {
  _setPrivateBffOverlayForTesting,
  EMPTY_PRIVATE_BFF_OVERLAY,
} from '../../lib/private-overlay'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'

const TEST_DB = await resetTestDatabase('bff_routes')

process.env.PORT = '0'
_setPrivateBffOverlayForTesting(EMPTY_PRIVATE_BFF_OVERLAY)
process.env.UPSTREAM_BASE_URL = 'http://localhost:9999'
process.env.UPSTREAM_API_KEY = 'test'
process.env.DATABASE_URL = TEST_DB
process.env.CORS_ALLOWED_ORIGINS = '*'
process.env.INTERNAL_API_TOKEN = 'fixture-service-credential-alpha'
process.env.OPERATOR_CONFIG_FILE = resolve(import.meta.dir, '../quota-operator-config.json')

// Dynamic import keeps environment setup ahead of configuration module evaluation in this route test.
const { app } = await import('../../app')
const { close: closeDb, db, schema } = await import('../../db/client')
const { runTask } = await import('../../workers/task-runner')
const { setUpstreamFetchForTesting } = await import('../../lib/upstream')
const { setObjectStoreForTesting } = await import('../../lib/objectStore')
type TestFetch = NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>
let storage: InMemoryObjectStore

beforeEach(() => {
  storage = new InMemoryObjectStore()
  setObjectStoreForTesting(storage)
})

afterEach(() => {
  setObjectStoreForTesting()
})
afterAll(async () => {
  await closeDb()
})

async function resetDb() {
  await db.delete(schema.tasks)
  await db.delete(schema.daily_quota)
  await db.delete(schema.user_sessions)
  await db.delete(schema.users)
}

async function jsonReq(
  method: string,
  path: string,
  body?: unknown,
  requestHeaders: Record<string, string> = {},
): Promise<{ status: number; json: unknown; headers: Headers }> {
  const headers = { ...requestHeaders }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  )
  return { status: res.status, json: await res.json(), headers: res.headers }
}

function submitBody(overrides: Record<string, unknown> = {}) {
  return {
    prompt: 'a cat',
    n: 1,
    device_id: 'test-device-aaaa-bbbb-cccc',
    client_request_id: crypto.randomUUID(),
    ...overrides,
  }
}

function responseRequestId(value: unknown): string {
  if (
    !value ||
    typeof value !== 'object' ||
    !('request_id' in value) ||
    typeof value.request_id !== 'string'
  ) {
    throw new Error('response did not contain request_id')
  }
  return value.request_id
}

describe('BFF queue routes', () => {
  beforeEach(async () => {
    await resetDb()
  })

  afterEach(() => {
    setUpstreamFetchForTesting()
    mock.restore()
  })

  it('GET /health returns ok', async () => {
    const { status, json } = await jsonReq('GET', '/health')
    expect(status).toBe(200)
    expect(json).toMatchObject({ ok: true })
  })

  it('GET /health reports where the running configuration came from', async () => {
    const saved = [process.env.DEPLOY_CONFIG_SOURCE, process.env.DEPLOY_CONFIG_DIGEST]
    process.env.DEPLOY_CONFIG_SOURCE = 'rendered'
    process.env.DEPLOY_CONFIG_DIGEST = '123-456'
    try {
      const { json } = await jsonReq('GET', '/health')
      expect(json).toMatchObject({ config: { source: 'rendered', digest: '123-456' } })
      delete process.env.DEPLOY_CONFIG_SOURCE
      delete process.env.DEPLOY_CONFIG_DIGEST
      const unknown = await jsonReq('GET', '/health')
      expect(unknown.json).toMatchObject({ config: { source: 'unknown', digest: null } })
    } finally {
      if (saved[0] === undefined) delete process.env.DEPLOY_CONFIG_SOURCE
      else process.env.DEPLOY_CONFIG_SOURCE = saved[0]
      if (saved[1] === undefined) delete process.env.DEPLOY_CONFIG_DIGEST
      else process.env.DEPLOY_CONFIG_DIGEST = saved[1]
    }
  })

  it('GET /health reports the commit the running image was built from', async () => {
    const previous = process.env.APP_VERSION
    process.env.APP_VERSION = `${'a'.repeat(40)}+${'b'.repeat(40)}`
    try {
      const { status, json } = await jsonReq('GET', '/health')
      expect(status).toBe(200)
      expect(json).toEqual({
        ok: true,
        version: `${'a'.repeat(40)}+${'b'.repeat(40)}`,
        release: 'unknown',
        config: {
          source: 'unknown',
          digest: null,
        },
      })
    } finally {
      if (previous === undefined) delete process.env.APP_VERSION
      else process.env.APP_VERSION = previous
    }
  })

  it('POST submit only creates a queued task; worker execution stays outside the API process', async () => {
    let upstreamCalls = 0
    setUpstreamFetchForTesting(
      mock(async () => {
        upstreamCalls += 1
        return new Response(JSON.stringify({ data: [{ b64_json: 'fake' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as unknown as TestFetch,
    )

    const { status, json } = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody({ prompt: 'a cat', size: '1024x1024' }),
    )
    expect(status).toBe(200)
    expect(json).toMatchObject({ status: 'queued' })
    const id = (json as { request_id: string }).request_id

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(upstreamCalls).toBe(0)
    const taskStatus = await jsonReq('GET', `/v1/queue/requests/${id}/status`)
    expect(taskStatus.json).toMatchObject({ status: 'queued' })
  })

  it('rejects a 25ms GIF frame duration at submit validation', async () => {
    const { status, json } = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2.6-flare/submit',
      submitBody({
        output_format: 'gif',
        size: '768x768',
        frame_count: 6,
        frame_duration_ms: 25,
      }),
    )
    expect(status).toBe(400)
    expect(json).toMatchObject({ error: 'invalid_request', fields: ['frame_duration_ms'] })
  })

  it('returns 400 when the model path has a malformed percent escape', async () => {
    const { status, json } = await jsonReq('POST', '/v1/queue/openai-compat/%ZZ/submit', {})
    expect(status).toBe(400)
    expect(json).toMatchObject({ error: 'invalid_request' })
  })

  it('POST submit drops client extra so it cannot override the billed count or model', async () => {
    const bodies: Array<Record<string, unknown>> = []
    setUpstreamFetchForTesting(
      mock(async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ data: [{ b64_json: 'fake' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as unknown as TestFetch,
    )

    const { status, json } = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody({ n: 1, extra: { n: 8, model: 'some-pricier-model' } }),
    )
    expect(status).toBe(200)
    const id = responseRequestId(json)
    const [stored] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
    expect(stored?.request_payload).not.toHaveProperty('extra')

    await runTask(id)
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toMatchObject({ model: 'gpt-image-2', n: 1 })
  })

  it('POST submit with input_images routes to /v1/images/edits as multipart', async () => {
    const calls: Array<{ url: string; init: Parameters<TestFetch>[1] }> = []
    setUpstreamFetchForTesting(
      mock(async (input, init) => {
        calls.push({ url: typeof input === 'string' ? input : input.toString(), init })
        return new Response(JSON.stringify({ data: [{ b64_json: 'fake' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as unknown as TestFetch,
    )

    // 1x1 透明 PNG 的 base64
    const TINY_PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgAAIAAAUAAeImBZsAAAAASUVORK5CYII=`

    const { status, json } = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody({ prompt: 'turn cat into dog', size: '1024x1024', input_images: [TINY_PNG] }),
    )
    expect(status).toBe(200)
    const id = responseRequestId(json)
    const [storedTask] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
    expect(storedTask?.request_payload.input_images).toEqual([
      { object: `${id}/in/0`, mime: 'image/png' },
    ])
    expect(JSON.stringify(storedTask?.request_payload)).not.toContain('iVBORw0KGgo')
    expect(storage.objects.has(`${id}/in/0`)).toBe(true)

    const archivedInput = await app.handle(
      new Request(`http://localhost/v1/queue/requests/${id}/input-image/0`),
    )
    expect(archivedInput.status).toBe(200)
    expect(await archivedInput.arrayBuffer()).toEqual(
      storage.objects.get(`${id}/in/0`)!.bytes.buffer,
    )
    await runTask(id)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toMatch(/\/v1\/images\/edits$/)
    const form = calls[0]!.init?.body as {
      get(name: string): unknown
      getAll(name: string): unknown[]
    }
    expect(form.get('prompt')).toBe('turn cat into dog')
    expect(form.getAll('image[]')).toHaveLength(1)
  })

  it.each([
    1024, 2048,
  ])('POST submit with mask uses the final image coordinates at width %i', async (width) => {
    const height = width === 1024 ? 768 : 2048
    const x = width / 2,
      y = height / 2
    const calls: Array<{ url: string; init: Parameters<TestFetch>[1] }> = []
    setUpstreamFetchForTesting(
      mock(async (input, init) => {
        calls.push({ url: typeof input === 'string' ? input : input.toString(), init })
        return new Response(JSON.stringify({ data: [{ b64_json: 'fake' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as unknown as TestFetch,
    )

    // 现在所有带 mask 的提交都走严格局部编辑，尺寸下限对非智能体路径同样生效：
    // 原图要过 minPixels，选区还得真有一块透明区域，否则提交会被判成 invalid_input_image。
    const url = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`
    const SOURCE = url(
      await sharp({ create: { width, height, channels: 4, background: '#6386a3' } })
        .png()
        .toBuffer(),
    )
    const selection = Buffer.alloc(width * height * 4, 255)
    selection[(y * width + x) * 4 + 3] = 0
    const MASK = url(
      await sharp(selection, { raw: { width, height, channels: 4 } })
        .png()
        .toBuffer(),
    )

    const { status, json } = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody({ prompt: 'mask edit', input_images: [SOURCE], mask: MASK }),
    )
    expect(status).toBe(200)
    const id = responseRequestId(json)
    const [storedTask] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
    expect(storedTask?.request_payload.mask).toEqual({
      object: `${id}/in/1`,
      mime: 'image/png',
    })
    expect(storage.objects.has(`${id}/in/1`)).toBe(true)
    await runTask(id)

    expect(calls[0]!.url).toMatch(/\/v1\/images\/edits$/)
    const form = calls[0]!.init?.body as {
      get(name: string): unknown
      getAll(name: string): unknown[]
    }
    expect(form.getAll('image[]')).toHaveLength(1)
    expect(form.get('mask')).toBeDefined()
    expect(form.get('prompt')).toContain('mask edit')
    const prompt = String(form.get('prompt'))
    const crop = storedTask?.request_payload.masked_crop as
      | { left: number; top: number }
      | undefined
    if (width === 2048) {
      expect(crop?.left).toBeGreaterThan(0)
      expect(crop?.top).toBeGreaterThan(0)
      expect(prompt.indexOf('像素坐标减去')).toBeGreaterThan(0)
      expect(prompt.indexOf('蒙版透明区位于')).toBeGreaterThan(prompt.indexOf('像素坐标减去'))
    } else expect(crop).toBeUndefined()
    expect(prompt).toContain(`(${x - (crop?.left ?? 0)},${y - (crop?.top ?? 0)})`)
    expect(form.get('prompt')).toContain('除非用户另有要求，延续周围背景')
    const [executed] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
    expect(executed?.request_payload.prompt).toBe('mask edit')
  })

  it('archives output bytes and serves object references without retaining base64', async () => {
    setUpstreamFetchForTesting(
      mock(async () => {
        return new Response(
          JSON.stringify({
            data: [{ b64_json: Buffer.from('OUTPUT').toString('base64'), revised_prompt: 'done' }],
            output_format: 'png',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as unknown as TestFetch,
    )

    const submitted = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody(),
    )
    const id = responseRequestId(submitted.json)
    await runTask(id)

    const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
    expect(task?.status).toBe('completed')
    expect(task?.result_payload).toMatchObject({
      data: [{ object: `${id}/out/0`, mime: 'image/png', revised_prompt: 'done' }],
    })
    expect(JSON.stringify(task?.result_payload)).not.toContain('T1VUUFVU')
    const image = await app.handle(new Request(`http://localhost/v1/queue/requests/${id}/image/0`))
    expect(image.status).toBe(200)
    expect(await image.text()).toBe('OUTPUT')
    storage.readFailuresRemaining = 1
    const failedRead = await jsonReq('GET', `/v1/queue/requests/${id}/image/0`)
    expect(failedRead.status).toBe(502)
    expect(failedRead.json).toEqual({ error: 'object_storage_error' })
  })

  it('serves detected WebP bytes as WebP when upstream labels them as PNG', async () => {
    const webpBytes = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    ])
    setUpstreamFetchForTesting(
      mock(async () => {
        return new Response(
          JSON.stringify({
            data: [{ b64_json: webpBytes.toString('base64') }],
            output_format: 'png',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as unknown as TestFetch,
    )

    const submitted = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody(),
    )
    const id = responseRequestId(submitted.json)
    await runTask(id)

    const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
    expect(task?.result_payload).toMatchObject({
      data: [{ object: `${id}/out/0`, mime: 'image/webp' }],
    })
    const image = await app.handle(new Request(`http://localhost/v1/queue/requests/${id}/image/0`))
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toBe('image/webp')
    expect(Buffer.from(await image.arrayBuffer()).equals(webpBytes)).toBe(true)
  })

  it('archives Gemini inline output and preserves its MIME metadata', async () => {
    const outputBase64 = Buffer.from('GEMINI-OUTPUT').toString('base64')
    setUpstreamFetchForTesting(
      mock(async () => {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'image/jpeg',
                        data: outputBase64,
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as unknown as TestFetch,
    )
    const submitted = await jsonReq('POST', '/v1/queue/gemini/gemini-3-pro/submit', submitBody())
    const id = responseRequestId(submitted.json)
    await runTask(id)

    const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
    expect(task?.result_payload).toMatchObject({
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: 'image/jpeg', object: `${id}/out/0` } }],
          },
        },
      ],
    })
    expect(JSON.stringify(task?.result_payload)).not.toContain(outputBase64)
    const image = await app.handle(new Request(`http://localhost/v1/queue/requests/${id}/image/0`))
    expect(image.headers.get('content-type')).toBe('image/jpeg')
    expect(await image.text()).toBe('GEMINI-OUTPUT')
  })

  it('archives URL outputs once and serves the stored copy', async () => {
    const originalFetch = globalThis.fetch
    let sourceReads = 0
    globalThis.fetch = mock(async () => {
      sourceReads++
      return new Response('URL-OUTPUT', {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      })
    }) as unknown as typeof fetch
    try {
      setUpstreamFetchForTesting(
        mock(async () => {
          return new Response(
            JSON.stringify({ data: [{ url: 'https://images.example/result' }] }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          )
        }) as unknown as TestFetch,
      )
      const submitted = await jsonReq(
        'POST',
        '/v1/queue/openai-compat/gpt-image-2/submit',
        submitBody(),
      )
      const id = responseRequestId(submitted.json)
      await runTask(id)

      const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
      expect(task?.result_payload).toMatchObject({
        data: [
          {
            object: `${id}/out/0`,
            mime: 'image/webp',
            source_url: 'https://images.example/result',
          },
        ],
      })
      const image = await app.handle(
        new Request(`http://localhost/v1/queue/requests/${id}/image/0`),
      )
      expect(await image.text()).toBe('URL-OUTPUT')
      expect(sourceReads).toBe(1)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('hydrates the same archived input before every worker retry', async () => {
    const input = `data:image/png;base64,${Buffer.from('INPUT').toString('base64')}`
    let attempts = 0
    setUpstreamFetchForTesting(
      mock(async () => {
        attempts++
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: { message: 'temporary' } }), { status: 503 })
        }
        return new Response(
          JSON.stringify({ data: [{ b64_json: Buffer.from('OUTPUT').toString('base64') }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as unknown as TestFetch,
    )
    const submitted = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody({ input_images: [input] }),
    )
    const id = responseRequestId(submitted.json)

    await runTask(id)
    await db
      .update(schema.tasks)
      .set({ next_retry_at: Date.now() - 1 })
      .where(eq(schema.tasks.id, id))
    await runTask(id)

    expect(attempts).toBe(2)
    expect(storage.events.filter((event) => event === `read:${id}/in/0`)).toHaveLength(2)
    expect(storage.objects.has(`${id}/in/0`)).toBe(true)
    const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
    expect(task).toMatchObject({ status: 'completed', attempt_count: 1 })
  })

  it('does not double-charge or retain losing objects during an idempotency race', async () => {
    const body = submitBody({
      client_request_id: 'same-request-race-alpha',
      device_id: 'same-device-race-alpha',
      input_images: [`data:image/png;base64,${Buffer.from('INPUT').toString('base64')}`],
    })
    const [first, second] = await Promise.all([
      jsonReq('POST', '/v1/queue/openai-compat/gpt-image-2/submit', body),
      jsonReq('POST', '/v1/queue/openai-compat/gpt-image-2/submit', body),
    ])

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(responseRequestId(first.json)).toBe(responseRequestId(second.json))
    expect(await selectTestTasks(db)).toHaveLength(1)
    expect(await db.select().from(schema.daily_quota)).toMatchObject([{ count: 1 }])
    expect(storage.objects.size).toBe(1)
  })

  it('returns observable storage failures without inserting or completing corrupt tasks', async () => {
    storage.writeFailuresRemaining = 3
    const failedSubmit = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody({
        input_images: [`data:image/png;base64,${Buffer.from('INPUT').toString('base64')}`],
      }),
    )
    expect(failedSubmit.status).toBe(503)
    expect(failedSubmit.json).toMatchObject({ error: 'object_storage_error' })
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(storage.events.filter((event) => event.startsWith('write:'))).toHaveLength(3)

    setUpstreamFetchForTesting(
      mock(async () => {
        return new Response(
          JSON.stringify({ data: [{ b64_json: Buffer.from('OUTPUT').toString('base64') }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as unknown as TestFetch,
    )
    const submitted = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody(),
    )
    const id = responseRequestId(submitted.json)
    storage.writeFailuresRemaining = 3
    await runTask(id)
    const status = await jsonReq('GET', `/v1/queue/requests/${id}/status`)
    expect(status.json).toMatchObject({
      status: 'failed',
      error: {
        type: 'object_storage_error',
        message: expect.stringContaining('Object storage write failed'),
      },
    })
    expect(storage.events.filter((event) => event.startsWith('write:'))).toHaveLength(6)
  })

  it('worker captures upstream non-2xx as failed task with error message', async () => {
    setUpstreamFetchForTesting(
      mock(async () => {
        return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
          status: 401,
        })
      }) as unknown as TestFetch,
    )

    const { json } = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody({ prompt: 'x' }),
    )
    const id = (json as { request_id: string }).request_id
    await runTask(id)

    const status = await jsonReq('GET', `/v1/queue/requests/${id}/status`)
    expect(status.json).toMatchObject({
      status: 'failed',
      error: { message: 'invalid api key' },
    })

    // admin 排查要的是「上游到底回了什么」：状态码 + 原始 envelope 一并落库，
    // 否则只剩 extractErrorMessage 抽出来的那一句，error.code 之类全丢。
    const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
    expect(task).toMatchObject({
      upstream_status: 401,
      upstream_body: '{"error":{"message":"invalid api key"}}',
    })
  })

  it('worker marks a transport disconnect as unknown and does not queue a retry', async () => {
    setUpstreamFetchForTesting(
      mock(async () => {
        throw new Error('socket closed')
      }) as unknown as TestFetch,
    )

    const { json } = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-2/submit',
      submitBody({ prompt: 'slow edit' }),
    )
    const id = (json as { request_id: string }).request_id
    await runTask(id)

    const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
    expect(task).toMatchObject({
      status: 'failed',
      error_type: 'upstream_result_unknown',
      next_retry_at: null,
      // 压根没拿到 HTTP 响应，两个诊断列必须留空而不是瞎猜一个状态码
      upstream_status: null,
      upstream_body: null,
    })
  })

  it('GET status returns 404 for unknown id', async () => {
    const { status } = await jsonReq('GET', '/v1/queue/requests/nope/status')
    expect(status).toBe(404)
  })

  it('GET result returns 425 while task still queued', async () => {
    // 不替换 fetch；worker 会真去 connect 9999 失败。但我们抢在 worker 完成前测。
    // 用直接插入数据库的方式构造 queued 但 worker 未跑的状态。
    const id = 'pending-test-id'
    await insertTestTasks(db, {
      id,
      provider: 'openai-compat',
      model: 'x',
      status: 'queued',
      request_payload: { prompt: 'x' },
      submitted_at: Date.now(),
    })

    const { status } = await jsonReq('GET', `/v1/queue/requests/${id}`)
    expect(status).toBe(425)
  })

  it('PUT cancel marks queued task as cancelled', async () => {
    const id = 'cancel-test-id'
    await insertTestTasks(db, {
      id,
      provider: 'openai-compat',
      model: 'x',
      status: 'queued',
      request_payload: { prompt: 'x' },
      submitted_at: Date.now(),
    })

    const { status, json } = await jsonReq('PUT', `/v1/queue/requests/${id}/cancel`)
    expect(status).toBe(200)
    expect(json).toMatchObject({ status: 'cancelled' })
  })

  it('POST submit rejects invalid provider', async () => {
    const { status, json } = await jsonReq(
      'POST',
      '/v1/queue/unknown-provider/some-model/submit',
      submitBody({ prompt: 'x' }),
    )
    expect(status).toBe(400)
    expect(json).toMatchObject({ error: expect.stringContaining('unsupported provider') })
  })

  it('submit 缺失 device_id 返回 400', async () => {
    const { status } = await jsonReq('POST', '/v1/queue/openai-compat/gpt-image-1/submit', {
      prompt: 'a cat',
      n: 1,
    })
    expect(status).toBe(400)
  })

  it('submit device_id 太短返回 400', async () => {
    const { status } = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-1/submit',
      submitBody({ device_id: 'short' }),
    )
    expect(status).toBe(400)
  })

  it('rejects submits outside the input bounds before writing anything', async () => {
    const TINY_PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgAAIAAAUAAeImBZsAAAAASUVORK5CYII=`
    const path = '/v1/queue/openai-compat/gpt-image-2/submit'
    const rejected = [
      submitBody({ input_images: Array(QUEUE_MAX_INPUT_IMAGES + 1).fill(TINY_PNG) }),
      submitBody({ input_images: ['https://example.com/cat.png'] }),
      submitBody({ mask: 'not-a-data-url' }),
      submitBody({ prompt: 'x'.repeat(QUEUE_PROMPT_MAX_CHARS + 1) }),
    ]
    for (const body of rejected) {
      expect((await jsonReq('POST', path, body)).status).toBe(400)
    }
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(storage.objects.size).toBe(0)

    const atLimit = await jsonReq(
      'POST',
      path,
      submitBody({
        prompt: 'x'.repeat(QUEUE_PROMPT_MAX_CHARS),
        input_images: Array(QUEUE_MAX_INPUT_IMAGES).fill(TINY_PNG),
      }),
    )
    expect(atLimit.status).toBe(200)
  })

  it('uses the configured quota instead of the historical constant', async () => {
    const device_id = 'quota-dev-aaaa-bbbb-cccc'
    for (let i = 0; i < 3; i++) {
      const { status } = await jsonReq(
        'POST',
        '/v1/queue/openai-compat/gpt-image-1/submit',
        submitBody({ device_id, n: 1, client_request_id: crypto.randomUUID() }),
      )
      expect(status).toBe(200)
    }
    const { status, json } = await jsonReq(
      'POST',
      '/v1/queue/openai-compat/gpt-image-1/submit',
      submitBody({ device_id, n: 1, client_request_id: crypto.randomUUID() }),
    )
    expect(status).toBe(429)
    expect(json).toMatchObject({
      error: 'daily_quota_exceeded',
      quota: 3,
      used: 3,
    })
    expect((json as { reset_at: string }).reset_at).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00/)
  })
  it('keeps user-owned history private when the login capability is disabled', async () => {
    const now = Date.now()
    await db.insert(schema.users).values({
      id: 'historic-owner',
      username: 'historic-owner',
      password_hash: 'not-used',
      status: 'active',
      created_at: now,
      updated_at: now,
    })
    await insertTestTasks(db, [
      {
        id: 'historic-owned-task',
        provider: 'openai-compat',
        model: 'gpt-image-2',
        status: 'completed',
        user_id: 'historic-owner',
        request_payload: { prompt: 'private', device_id: 'historic-device' },
        result_payload: { data: [{ b64_json: 'UFJJVkFURQ==' }] },
        submitted_at: now,
        completed_at: now,
      },
      {
        id: 'anonymous-task',
        provider: 'openai-compat',
        model: 'gpt-image-2',
        status: 'completed',
        request_payload: { prompt: 'public', device_id: 'anonymous-device' },
        result_payload: { data: [{ b64_json: 'UFVCTElD' }] },
        submitted_at: now,
        completed_at: now,
      },
    ])

    const owned = await jsonReq('GET', '/v1/queue/requests/historic-owned-task/status')
    const anonymous = await app.handle(
      new Request('http://localhost/v1/queue/requests/anonymous-task/image/0'),
    )

    expect(owned.status).toBe(404)
    expect(anonymous.status).toBe(200)
    expect(anonymous.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
  })

  it('returns the standard unavailable response for disabled account routes', async () => {
    const response = await jsonReq('POST', '/api/auth/login', {
      username: 'nobody',
      password: 'not-used',
    })
    expect(response.status).toBe(404)
    expect(response.json).toEqual({
      error: 'capability_unavailable',
      capability: 'accounts:login',
    })
  })

  it('hides the OAuth routes while account login is disabled', async () => {
    for (const path of [
      '/api/auth/oauth/providers',
      '/api/auth/oauth/google/start',
      '/api/auth/oauth/google/callback?code=c&state=s',
    ]) {
      const response = await jsonReq('GET', path)
      expect(response.status).toBe(404)
      expect(response.json).toEqual({
        error: 'capability_unavailable',
        capability: 'accounts:login',
      })
    }
  })
})

import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { resetTestDatabase } from '@image-playground/db/testing'
import type { GeminiDirectAdminView } from '@image-playground/shared'
import { extractUpstreamFailure } from '../../lib/upstream/errors'
import { registerAppAlertScan } from '../../ops/alert-kick'

const KEY_A = 'AIzaSy-test-gemini-key-aaaa'
const KEY_B = 'AIzaSy-test-gemini-key-bbbb'
const MASTER_KEY = 'cd'.repeat(32)
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgAAIAAAUAAeImBZsAAAAASUVORK5CYII='

process.env.DATABASE_URL = await resetTestDatabase('bff_gemini_direct_pool')
process.env.UPSTREAM_BASE_URL = 'https://sub2api.example.com'
process.env.UPSTREAM_API_KEY = 'sub2api-key'
process.env.VERTEX_BASE_URL =
  'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google'
process.env.VERTEX_API_KEY = ''
delete process.env.VERTEX_API_KEYS
delete process.env.VERTEX_API_KEY_BUDGETS_USD
process.env.UPSTREAM_SECRETS_MASTER_KEY = MASTER_KEY
process.env.INTERNAL_API_TOKEN = 'fixture-service-credential-alpha'
process.env.PORT = '0'

const { app } = await import('../../app')
const { close, db, schema } = await import('../../db/client')
const { _setChannelsForTesting } = await import('../../lib/channels')
const { callUpstream, setUpstreamFetchForTesting } = await import('../../lib/upstream')
const { channelGateCountForTesting, channelSlotStateForTesting } = await import(
  '../../lib/upstream/concurrency'
)
const { _resetGeminiBudgetCacheForTesting, estimateGeminiCostMicroUsd, readGeminiUsage } =
  await import('../../lib/upstream/gemini-budget')
const { _resetGeminiDirectAdminCacheForTesting, refreshGeminiDirectKeys } = await import(
  '../../lib/upstream/gemini-direct-admin'
)
const { geminiFingerprintOf, resetAdminGeminiDirectKeySnapshot } = await import(
  '../../lib/upstream/gemini-key-config'
)
const { GeminiDirectKeysExhaustedError, geminiPoolFailures } = await import(
  '../../lib/upstream/gemini-keys'
)
const { setVertexRateLimitBackoffForTesting } = await import('../../lib/upstream/vertex')

type InternalChannel = import('../../lib/channels').InternalChannel

const auth = {
  authorization: 'Bearer fixture-service-credential-alpha',
  'content-type': 'application/json',
}

const vertexChannel: InternalChannel = {
  id: 'vertex-images',
  kind: 'gemini-queue',
  label: 'Gemini',
  baseUrl: 'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google',
  auth: { type: 'bearer', secretRef: 'VERTEX_API_KEY', secret: '' },
  allowedPaths: [
    'models/gemini-nano-banana-3:generateContent',
    'models/gemini-nano-banana-2.1:generateContent',
    'models/gemini-3-pro-image:generateContent',
  ],
  models: [
    {
      id: 'gemini-nano-banana-3',
      label: 'Nano Banana 3',
      capabilities: ['generate', 'edit', 'size'],
      imageSizes: ['1K', '2K'],
    },
    {
      id: 'gemini-nano-banana-2.1',
      label: 'Nano Banana 2.1',
      capabilities: ['generate', 'edit', 'size'],
      imageSizes: ['1K', '2K'],
    },
    {
      id: 'gemini-3-pro-image',
      label: 'Nano Banana Pro',
      capabilities: ['generate', 'edit', 'size'],
      imageSizes: ['1K', '2K'],
    },
  ],
  defaults: { apiMode: 'images', timeout: 600 },
  modelMaxConcurrency: {
    'gemini-nano-banana-3': 2,
    'gemini-nano-banana-2.1': 2,
    'gemini-3-pro-image': 2,
  },
}

function request(path: string, method = 'GET', body?: unknown, withAuth = true) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(withAuth ? { ...auth, 'x-admin-operator': 'ops' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )
}

function okVertexResponse() {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } }],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 200,
        candidatesTokenCount: 1200,
        totalTokenCount: 1400,
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

beforeEach(async () => {
  registerAppAlertScan()
  await db.delete(schema.model_availability)
  setUpstreamFetchForTesting(undefined)
  setVertexRateLimitBackoffForTesting([1])
  resetAdminGeminiDirectKeySnapshot()
  _resetGeminiDirectAdminCacheForTesting()
  _resetGeminiBudgetCacheForTesting()
  _setChannelsForTesting([vertexChannel])
  await db.delete(schema.operator_audits)
  await db.delete(schema.gemini_direct_admin_keys)
  await db.delete(schema.gemini_direct_key_state)
  await db.delete(schema.gemini_direct_budget_holds)
  await db.delete(schema.gemini_direct_usage)
})

afterAll(async () => {
  setUpstreamFetchForTesting(undefined)
  setVertexRateLimitBackoffForTesting(undefined)
  await close()
})

describe('Gemini direct key pool & stats', () => {
  it('manages keys via internal admin API without leaking plaintext secrets', async () => {
    expect((await request('/internal/admin/gemini-direct', 'GET', undefined, false)).status).toBe(
      401,
    )

    const createA = await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_A,
      budgetUsd: 100,
    })
    expect(createA.status).toBe(200)
    const rawA = await createA.text()
    expect(rawA).not.toContain(KEY_A)

    const createB = await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_B,
      budgetUsd: 300,
    })
    expect(createB.status).toBe(200)
    const panel = (await createB.json()) as GeminiDirectAdminView
    expect(panel.source).toBe('admin')
    expect(panel.keys).toHaveLength(2)
    expect(panel.keys.map((k) => k.ordinal)).toEqual([1, 2])
    expect(panel.total_budget_micro_usd).toBe(400_000_000)

    // Invalid budgetUsd validation error must NEVER echo plaintext apiKey
    const badReq = await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: 'AIzaSy-must-not-echo-validation',
      budgetUsd: 'not-a-number',
    })
    expect(badReq.status).toBe(400)
    expect(await badReq.text()).not.toContain('AIzaSy-must-not-echo-validation')

    // Duplicate key rejected
    const dup = await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_A,
      budgetUsd: 50,
    })
    expect(dup.status).toBe(409)

    // Reorder keys with matching revision
    const idA = panel.keys[0]!.id!
    const idB = panel.keys[1]!.id!
    const reordered = await request('/internal/admin/gemini-direct/keys/order', 'POST', {
      ids: [idB, idA],
      revision: panel.revision,
    })
    expect(reordered.status).toBe(200)
    const afterOrder = (await reordered.json()) as GeminiDirectAdminView
    expect(afterOrder.keys.map((k) => k.id)).toEqual([idB, idA])

    // Stale revision rejected
    const staleOrder = await request('/internal/admin/gemini-direct/keys/order', 'POST', {
      ids: [idA, idB],
      revision: panel.revision,
    })
    expect(staleOrder.status).toBe(409)

    // Update budget & enabled
    const updated = await request(`/internal/admin/gemini-direct/keys/${idA}`, 'PATCH', {
      budgetUsd: 250,
      enabled: false,
    })
    expect(updated.status).toBe(200)
    const afterUpdate = (await updated.json()) as GeminiDirectAdminView
    const rowA = afterUpdate.keys.find((k) => k.id === idA)!
    expect(rowA.budget_usd).toBe(250)
    expect(rowA.enabled).toBe(false)
    expect(rowA.status).toBe('off')

    // Delete key
    const deleted = await request(`/internal/admin/gemini-direct/keys/${idA}`, 'DELETE')
    expect(deleted.status).toBe(200)
    const afterDelete = (await deleted.json()) as GeminiDirectAdminView
    expect(afterDelete.keys.map((k) => k.id)).toEqual([idB])
  })

  it('routes each attempt to its own project and keeps a 403 key eligible for later requests', async () => {
    const path = '/internal/admin/gemini-direct/keys'
    const created = await request(path, 'POST', {
      apiKey: KEY_A,
      budgetUsd: 100,
      projectId: ' other-project ',
    })
    const first = ((await created.json()) as GeminiDirectAdminView).keys[0]!
    expect(first.project_id).toBe('other-project')
    await request(path, 'POST', { apiKey: KEY_B, budgetUsd: 100 })
    const edit = `${path}/${first.id}`
    expect((await request(edit, 'PATCH', { projectId: '../wrong?key=bad' })).status).toBe(400)
    const calls: Array<[string, string | null]> = []
    setUpstreamFetchForTesting(async (url, init) => {
      const key = new Headers(init?.headers as HeadersInit).get('x-goog-api-key')
      calls.push([String(url), key])
      if (calls.length === 1) {
        return Response.json(
          {
            error: { status: 'PERMISSION_DENIED', message: 'aiplatform.endpoints.predict denied' },
          },
          { status: 403 },
        )
      }
      return okVertexResponse()
    })
    const generate = () =>
      callUpstream({
        provider: 'gemini',
        model: 'gemini-nano-banana-3',
        request: { prompt: 'leaf', image_size: '1K', n: 1 },
      })
    await generate()
    const panel = (await (
      await request('/internal/admin/gemini-direct')
    ).json()) as GeminiDirectAdminView
    expect(panel.keys[0]).toMatchObject({ status: 'available', disabled_reason: null, requests: 1 })
    expect(panel.keys[0]?.last_error).toContain('403')
    expect(panel.keys[0]?.last_error).toContain('aiplatform.endpoints.predict')
    expect(panel.keys[1]?.images).toBe(1)
    expect(await geminiPoolFailures()).toEqual([])
    expect((await request(edit, 'PATCH', { projectId: '123456789012' })).status).toBe(200)
    await generate()
    expect((await request(edit, 'PATCH', { projectId: '' })).status).toBe(200)
    await generate()
    const endpoint = (project: string) =>
      `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google/models/gemini-nano-banana-3:generateContent`
    expect(calls).toEqual([
      [endpoint('other-project'), KEY_A],
      [endpoint('p'), KEY_B],
      [endpoint('123456789012'), KEY_A],
      [endpoint('p'), KEY_A],
    ])
    expect(await db.select().from(schema.gemini_direct_budget_holds)).toEqual([])
  })

  it('retains the last 403 diagnosis across key switches without storing an echoed credential', async () => {
    for (const apiKey of [KEY_A, KEY_B]) {
      await request('/internal/admin/gemini-direct/keys', 'POST', { apiKey, budgetUsd: 100 })
    }
    let attempts = 0
    setUpstreamFetchForTesting(async () => {
      attempts++
      return Response.json(
        { error: { status: 'PERMISSION_DENIED', message: `denied ${attempts} ${KEY_B}` } },
        { status: 403 },
      )
    })
    const failure = await callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      request: { prompt: 'leaf' },
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(GeminiDirectKeysExhaustedError)
    const { status, body } = extractUpstreamFailure(failure)
    expect(status).toBe(403)
    expect(body).toContain('PERMISSION_DENIED')
    expect(body).toContain('denied 2')
    expect(body).not.toContain(KEY_B)
  })

  it('alerts on an exhausted pool, distinguishes 403 from 401 and recovers after a successful image', async () => {
    await request('/internal/admin/gemini-direct/keys', 'POST', { apiKey: KEY_A, budgetUsd: 100 })
    let status = 403
    let scans = 0
    registerAppAlertScan(async () => {
      scans++
    })
    setUpstreamFetchForTesting(async () =>
      status === 200
        ? okVertexResponse()
        : Response.json(
            {
              error: { message: status === 403 ? 'API key: billing disabled' : 'Unauthenticated' },
            },
            { status },
          ),
    )
    const model = 'gemini-nano-banana-3'
    const generate = () => callUpstream({ provider: 'gemini', model, request: { prompt: 'leaf' } })
    await expect(generate()).rejects.toBeInstanceOf(GeminiDirectKeysExhaustedError)
    const [permission] = await db.select().from(schema.gemini_direct_key_state)
    expect(permission?.disabled_reason).toBeNull()
    expect(permission?.last_error).toContain('billing disabled')
    expect(scans).toBe(1)
    expect(await geminiPoolFailures()).toEqual([model])
    status = 200
    await generate()
    expect(scans).toBe(2)
    expect(await geminiPoolFailures()).toEqual([])
    status = 401
    await expect(generate()).rejects.toBeInstanceOf(GeminiDirectKeysExhaustedError)
    const [invalid] = await db.select().from(schema.gemini_direct_key_state)
    expect(invalid?.disabled_reason).toBe('invalid')
    expect(scans).toBe(3)
    expect(await geminiPoolFailures()).toEqual([model])
  })

  it('uses the selected project on a projectless endpoint and on rate limit model fallback', async () => {
    _setChannelsForTesting([
      { ...vertexChannel, baseUrl: 'https://aiplatform.googleapis.com/v1/publishers/google' },
    ])
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_A,
      budgetUsd: 100,
      projectId: 'image-project',
    })
    const paths: string[] = []
    setUpstreamFetchForTesting(async (url) => {
      const path = new URL(String(url)).pathname
      paths.push(path)
      return path.includes('banana-3:')
        ? Response.json({ error: { message: 'rate limit' } }, { status: 429 })
        : okVertexResponse()
    })
    await callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      request: { prompt: 'leaf' },
      rateLimitFallbackModel: 'gemini-3-pro-image',
    })
    const root = '/v1/projects/image-project/locations/global/publishers/google/models/'
    expect(paths[0]).toBe(`${root}gemini-nano-banana-3:generateContent`)
    expect(paths.at(-1)).toBe(`${root}gemini-3-pro-image:generateContent`)
  })

  it('switches immediately to the next key on 429 cooldown and aggregates key/day/model stats', async () => {
    await request('/internal/admin/gemini-direct/keys', 'POST', { apiKey: KEY_A, budgetUsd: 100 })
    await request('/internal/admin/gemini-direct/keys', 'POST', { apiKey: KEY_B, budgetUsd: 100 })
    await refreshGeminiDirectKeys()

    const seenKeys: string[] = []
    setUpstreamFetchForTesting(async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const usedKey = headers['x-goog-api-key'] ?? ''
      seenKeys.push(usedKey)
      if (usedKey === KEY_A) {
        return new Response(
          JSON.stringify({
            error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'rate limit' },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        )
      }
      return okVertexResponse()
    })

    const result = await callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-2.1',
      request: { prompt: 'draw a leaf', n: 1, image_size: '1K' },
      taskId: 'task-gemini-1',
    })
    expect(result.payload).toBeTruthy()
    expect(seenKeys).toEqual([KEY_A, KEY_B])

    const panelRes = await request('/internal/admin/gemini-direct?days=7')
    expect(panelRes.status).toBe(200)
    const panel = (await panelRes.json()) as GeminiDirectAdminView

    const fpA = geminiFingerprintOf(KEY_A).fingerprint
    const fpB = geminiFingerprintOf(KEY_B).fingerprint
    const keyAView = panel.keys.find((k) => k.fingerprint === fpA)!
    const keyBView = panel.keys.find((k) => k.fingerprint === fpB)!

    expect(keyAView.status).toBe('cooldown')
    expect(keyAView.requests).toBe(1)
    expect(keyAView.rate_limited).toBe(1)
    expect(keyAView.succeeded).toBe(0)

    expect(keyBView.status).toBe('available')
    expect(keyBView.requests).toBe(1)
    expect(keyBView.succeeded).toBe(1)
    expect(keyBView.images).toBe(1)
    expect(keyBView.spent_micro_usd).toBeGreaterThan(0)

    expect(panel.window_requests).toBe(2)
    expect(panel.window_succeeded).toBe(1)
    expect(panel.window_images).toBe(1)
    expect(panel.window_rate_limited).toBe(1)
    expect(panel.by_model).toHaveLength(1)
    expect(panel.by_model[0]!.model).toBe('gemini-nano-banana-2.1')

    // Restore cooled-down key A and verify audit record written
    const restored = await request(`/internal/admin/gemini-direct/keys/${fpA}/restore`, 'POST')
    expect(restored.status).toBe(200)
    const afterRestore = (await restored.json()) as GeminiDirectAdminView
    expect(afterRestore.keys.find((k) => k.fingerprint === fpA)!.status).toBe('available')
    const audits = await db.select().from(schema.operator_audits)
    expect(audits.some((row) => row.action === 'gemini_direct_key.restore')).toBe(true)
  })

  it('falls back to a cooled key for 429 retry instead of exhausting the pool when backup key returns 403', async () => {
    await request('/internal/admin/gemini-direct/keys', 'POST', { apiKey: KEY_A, budgetUsd: 100 })
    await request('/internal/admin/gemini-direct/keys', 'POST', { apiKey: KEY_B, budgetUsd: 100 })
    await refreshGeminiDirectKeys()

    const seenKeys: string[] = []
    let keyAAttempts = 0
    setUpstreamFetchForTesting(async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const usedKey = headers['x-goog-api-key'] ?? ''
      seenKeys.push(usedKey)
      if (usedKey === KEY_A) {
        keyAAttempts += 1
        if (keyAAttempts === 1) {
          return Response.json(
            { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'rate limit' } },
            { status: 429 },
          )
        }
        return okVertexResponse()
      }
      return Response.json(
        { error: { code: 403, status: 'PERMISSION_DENIED', message: 'permission denied' } },
        { status: 403 },
      )
    })

    const result = await callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      request: { prompt: 'draw a leaf', n: 1, image_size: '1K' },
      taskId: 'task-gemini-429-403',
    })
    expect(result.payload).toBeTruthy()
    expect(seenKeys).toEqual([KEY_A, KEY_B, KEY_A])
    expect(await geminiPoolFailures()).toEqual([])
    expect(await db.select().from(schema.gemini_direct_budget_holds)).toEqual([])
  })

  it('disables invalid keys, enforces monthly budget cap, and throws non-retryable exhausted error', async () => {
    await request('/internal/admin/gemini-direct/keys', 'POST', { apiKey: KEY_A, budgetUsd: 1 })
    await refreshGeminiDirectKeys()

    const fpA = geminiFingerprintOf(KEY_A).fingerprint
    // Fill Key A's $1 monthly budget
    await db.insert(schema.gemini_direct_usage).values({
      id: 'usage-cap-1',
      task_id: 'old-task',
      model: 'gemini-3-pro-image',
      image_size: '1K',
      images: 10,
      input_tokens: 1000,
      output_tokens: 10000,
      cost_micro_usd: 1_000_000,
      estimated: false,
      status: 'ok',
      upstream_status: 200,
      key_fingerprint: fpA,
      created_at: Date.now(),
    })
    _resetGeminiBudgetCacheForTesting()

    let fetchCalls = 0
    setUpstreamFetchForTesting(async () => {
      fetchCalls += 1
      return okVertexResponse()
    })

    let caught: unknown
    try {
      await callUpstream({
        provider: 'gemini',
        model: 'gemini-3-pro-image',
        request: { prompt: 'draw a tree', n: 1, image_size: '1K' },
      })
    } catch (err) {
      caught = err
    }
    expect(fetchCalls).toBe(0)
    expect(await geminiPoolFailures()).toEqual(['gemini-3-pro-image'])
    expect(caught).toBeInstanceOf(GeminiDirectKeysExhaustedError)
    if (!(caught instanceof GeminiDirectKeysExhaustedError)) {
      throw new Error('expected GeminiDirectKeysExhaustedError')
    }
    expect(caught.retryable).toBe(false)
    expect(caught.message).not.toMatch(/密钥|预算|后台/)
  })

  it('records HTTP 200 zero-image safety block as error with prompt token cost only', async () => {
    const createRes = await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: 'AIzaSy-safety-block-key-111111111',
      budgetUsd: 100,
    })
    expect(createRes.status).toBe(200)

    setUpstreamFetchForTesting(
      async () =>
        new Response(
          JSON.stringify({
            candidates: [{ finishReason: 'IMAGE_SAFETY', content: { parts: [] } }],
            usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    )

    const result = await callUpstream({
      provider: 'gemini',
      model: 'gemini-3-pro-image',
      request: { prompt: 'blocked prompt', n: 1, image_size: '2K' },
    })
    expect(result.payload).toBeDefined()

    const rows = await db.select().from(schema.gemini_direct_usage)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('error')
    expect(rows[0]?.images).toBe(0)
    expect(rows[0]?.cost_micro_usd).toBe(4000)
  })

  it('bumps revision monotonically across rapid writes and delete', async () => {
    const r1 = await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: 'AIzaSy-rev-key-1-aaaaaaaaaaaaaa',
      budgetUsd: 50,
      note: 'Vertex 主号',
    })
    expect(r1.status).toBe(200)
    const v1 = (await r1.json()) as GeminiDirectAdminView
    expect(v1.keys[0]?.key_preview).toBe('AIzaSy-rev-k…aaaa')
    expect(v1.keys[0]?.note).toBe('Vertex 主号')

    const noteUpdated = await request(
      `/internal/admin/gemini-direct/keys/${v1.keys[0]?.id}`,
      'PATCH',
      {
        note: 'Vertex 备号',
      },
    )
    expect(noteUpdated.status).toBe(200)
    const v1Updated = (await noteUpdated.json()) as GeminiDirectAdminView
    expect(v1Updated.keys[0]?.note).toBe('Vertex 备号')

    const r2 = await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: 'AIzaSy-rev-key-2-bbbbbbbbbbbbbb',
      budgetUsd: 50,
    })
    expect(r2.status).toBe(200)
    const v2 = (await r2.json()) as GeminiDirectAdminView
    expect(v2.revision).toBeGreaterThan(v1.revision)

    const newestId = v2.keys[1]?.id
    expect(newestId).toBeTruthy()
    const r3 = await request(`/internal/admin/gemini-direct/keys/${newestId}`, 'DELETE')
    expect(r3.status).toBe(200)
    const v3 = (await r3.json()) as GeminiDirectAdminView
    expect(v3.revision).toBeGreaterThan(v2.revision)
  })

  it('parses usageMetadata and estimates per-model/resolution cost cleanly', () => {
    const usage = readGeminiUsage({
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500, thoughtsTokenCount: 200 },
    })
    expect(usage).toEqual({ promptTokens: 1000, outputTokens: 700 })
    expect(estimateGeminiCostMicroUsd('gemini-3-pro-image', '2K', 1, usage)).toBe(134_000 + 2000)
    expect(estimateGeminiCostMicroUsd('gemini-3-pro-image', '2K', 0, usage)).toBe(2000)
    expect(estimateGeminiCostMicroUsd('gemini-nano-banana-3', '1K', 1, usage)).toBe(33_600 + 1500)
    expect(estimateGeminiCostMicroUsd('gemini-nano-banana-3', '2K', 2, null)).toBe(100_800)
    expect(estimateGeminiCostMicroUsd('gemini-nano-banana-2.1', '1K', 2, null)).toBe(78_000)
  })

  it('isolates concurrency per GCP project so slow requests on one project do not block another', async () => {
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_A,
      budgetUsd: 100,
      projectId: 'proj-alpha',
    })
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_B,
      budgetUsd: 100,
      projectId: 'proj-beta',
    })
    await refreshGeminiDirectKeys()

    let active = 0
    let peakActive = 0
    const activeByProject = new Map<string, number>()
    const peakByProject = new Map<string, number>()
    const releases: Array<() => void> = []
    let notifyFourInFlight: (() => void) | undefined
    const fourInFlight = new Promise<void>((resolve) => {
      notifyFourInFlight = resolve
    })

    setUpstreamFetchForTesting(async (url) => {
      const match = /\/projects\/([^/]+)\//.exec(new URL(String(url)).pathname)
      const project = match?.[1] ?? 'unknown'
      active += 1
      peakActive = Math.max(peakActive, active)
      const projActive = (activeByProject.get(project) ?? 0) + 1
      activeByProject.set(project, projActive)
      peakByProject.set(project, Math.max(peakByProject.get(project) ?? 0, projActive))
      if (active === 4) notifyFourInFlight?.()
      await new Promise<void>((resolve) => {
        releases.push(resolve)
      })
      active -= 1
      activeByProject.set(project, (activeByProject.get(project) ?? 1) - 1)
      return okVertexResponse()
    })

    const running = callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      request: { prompt: 'four parallel images', n: 4, image_size: '1K' },
    })

    await Promise.race([
      fourInFlight,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error(`expected 4 concurrent calls, saw peak ${peakActive}`)),
          2000,
        ),
      ),
    ])
    expect(peakActive).toBe(4)
    expect(peakByProject.get('proj-alpha')).toBe(2)
    expect(peakByProject.get('proj-beta')).toBe(2)

    for (const release of releases) release()
    await running
    expect(channelGateCountForTesting()).toBe(0)
  })

  it('keeps keys on the same or unknown GCP project within one limit and scales only explicit distinct projects', async () => {
    // 1. Two keys targeting the same default project 'p' share one limit (2).
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_A,
      budgetUsd: 100,
    })
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_B,
      budgetUsd: 100,
      projectId: 'p',
    })
    await refreshGeminiDirectKeys()

    let active = 0
    let peakActive = 0
    const deferred: Array<() => void> = []
    setUpstreamFetchForTesting(async () => {
      active += 1
      peakActive = Math.max(peakActive, active)
      await new Promise<void>((resolve) => {
        deferred.push(resolve)
      })
      active -= 1
      return okVertexResponse()
    })

    const sameProjectRun = callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      request: { prompt: 'three images same project', n: 3, image_size: '1K' },
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(peakActive).toBe(2)
    expect(deferred).toHaveLength(2)
    deferred.shift()!()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(deferred).toHaveLength(2)
    while (deferred.length) deferred.shift()!()
    await sameProjectRun
    expect(peakActive).toBe(2)

    // 2. Projectless URL without projectId: project identity is unknown, so keys conservatively share one bucket (limit 2).
    await db.delete(schema.gemini_direct_admin_keys)
    _resetGeminiDirectAdminCacheForTesting()
    _setChannelsForTesting([
      { ...vertexChannel, baseUrl: 'https://aiplatform.googleapis.com/v1/publishers/google' },
    ])
    await request('/internal/admin/gemini-direct/keys', 'POST', { apiKey: KEY_A, budgetUsd: 100 })
    await request('/internal/admin/gemini-direct/keys', 'POST', { apiKey: KEY_B, budgetUsd: 100 })
    await refreshGeminiDirectKeys()

    active = 0
    peakActive = 0
    const unknownProjectRun = callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      request: { prompt: 'three express images without projectId', n: 3, image_size: '1K' },
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(peakActive).toBe(2)
    expect(deferred).toHaveLength(2)
    deferred.shift()!()
    await new Promise((resolve) => setTimeout(resolve, 60))
    while (deferred.length) deferred.shift()!()
    await unknownProjectRun
    expect(peakActive).toBe(2)
    expect(channelGateCountForTesting()).toBe(0)

    // 3. Projectless URL with explicit distinct projectIds scales to 2 buckets (total 4).
    await db.delete(schema.gemini_direct_admin_keys)
    _resetGeminiDirectAdminCacheForTesting()
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_A,
      budgetUsd: 100,
      projectId: 'proj-alpha',
    })
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_B,
      budgetUsd: 100,
      projectId: 'proj-beta',
    })
    await refreshGeminiDirectKeys()

    active = 0
    peakActive = 0
    let notifyFour: (() => void) | undefined
    const allFour = new Promise<void>((resolve) => {
      notifyFour = resolve
    })
    setUpstreamFetchForTesting(async () => {
      active += 1
      peakActive = Math.max(peakActive, active)
      if (active === 4) notifyFour?.()
      await new Promise<void>((resolve) => {
        deferred.push(resolve)
      })
      active -= 1
      return okVertexResponse()
    })

    const explicitExpressRun = callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      request: { prompt: 'four express images with explicit projects', n: 4, image_size: '1K' },
    })
    await Promise.race([
      allFour,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error(`expected 4 express calls, saw peak ${peakActive}`)),
          2000,
        ),
      ),
    ])
    expect(peakActive).toBe(4)
    while (deferred.length) deferred.shift()!()
    await explicitExpressRun
    expect(channelGateCountForTesting()).toBe(0)
  })

  it('releases the slot and queues on the remaining project when the idle project is out of budget', async () => {
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_A,
      budgetUsd: 100,
      projectId: 'proj-alpha',
    })
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_B,
      budgetUsd: 1,
      projectId: 'proj-beta',
    })
    await refreshGeminiDirectKeys()

    const fpB = geminiFingerprintOf(KEY_B).fingerprint
    await db.insert(schema.gemini_direct_usage).values({
      id: 'usage-cap-beta',
      task_id: 'old-beta-task',
      model: 'gemini-nano-banana-3',
      image_size: '1K',
      images: 10,
      input_tokens: 1000,
      output_tokens: 10000,
      cost_micro_usd: 1_000_000,
      estimated: false,
      status: 'ok',
      upstream_status: 200,
      key_fingerprint: fpB,
      created_at: Date.now(),
    })
    _resetGeminiBudgetCacheForTesting()

    let active = 0
    let peakActive = 0
    const seenKeys: string[] = []
    const deferred: Array<() => void> = []
    setUpstreamFetchForTesting(async (_url, init) => {
      seenKeys.push(new Headers(init?.headers as HeadersInit).get('x-goog-api-key') ?? '')
      active += 1
      peakActive = Math.max(peakActive, active)
      await new Promise<void>((resolve) => {
        deferred.push(resolve)
      })
      active -= 1
      return okVertexResponse()
    })

    const run = callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      request: { prompt: 'budget exhausted on beta', n: 3, image_size: '1K' },
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(peakActive).toBe(2)
    deferred.shift()!()
    await new Promise((resolve) => setTimeout(resolve, 60))
    while (deferred.length) deferred.shift()!()
    await run

    expect(seenKeys).toEqual([KEY_A, KEY_A, KEY_A])
    expect(channelGateCountForTesting()).toBe(0)
    expect(await db.select().from(schema.gemini_direct_budget_holds)).toEqual([])
  })

  it('balances queued overflow requests evenly across full project buckets during a burst', async () => {
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_A,
      budgetUsd: 100,
      projectId: 'proj-alpha',
    })
    await request('/internal/admin/gemini-direct/keys', 'POST', {
      apiKey: KEY_B,
      budgetUsd: 100,
      projectId: 'proj-beta',
    })
    await refreshGeminiDirectKeys()

    const totalByProject = new Map<string, number>()
    const deferredByProject = new Map<string, Array<() => void>>([
      ['proj-alpha', []],
      ['proj-beta', []],
    ])
    let active = 0
    let notifyFour: (() => void) | undefined
    const fourRunning = new Promise<void>((resolve) => {
      notifyFour = resolve
    })

    setUpstreamFetchForTesting(async (url) => {
      const match = /\/projects\/([^/]+)\//.exec(new URL(String(url)).pathname)
      const project = match?.[1] ?? 'unknown'
      totalByProject.set(project, (totalByProject.get(project) ?? 0) + 1)
      active += 1
      if (active === 4) notifyFour?.()
      await new Promise<void>((resolve) => {
        deferredByProject.get(project)!.push(resolve)
      })
      active -= 1
      return okVertexResponse()
    })

    const run = callUpstream({
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      request: { prompt: 'six burst images', n: 6, image_size: '1K' },
    })

    await Promise.race([
      fourRunning,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`expected 4 active calls, got ${active}`)), 2000),
      ),
    ])
    // 等溢出进 Pass 2 的 2 条请求全部完成选桶排队后，先核对两项目各自 active=2、waiting=1，再放行。
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(
      channelSlotStateForTesting('vertex-images/gemini-nano-banana-3@project:proj-alpha'),
    ).toEqual({ active: 2, waiting: 1 })
    expect(
      channelSlotStateForTesting('vertex-images/gemini-nano-banana-3@project:proj-beta'),
    ).toEqual({ active: 2, waiting: 1 })
    for (const project of ['proj-alpha', 'proj-beta']) {
      while (deferredByProject.get(project)!.length) {
        deferredByProject.get(project)!.shift()!()
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
    }
    await run

    expect(totalByProject.get('proj-alpha')).toBe(3)
    expect(totalByProject.get('proj-beta')).toBe(3)
    expect(channelGateCountForTesting()).toBe(0)
    expect(await db.select().from(schema.gemini_direct_budget_holds)).toEqual([])
  })
})

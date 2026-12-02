import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { resetTestDatabase } from '@image-playground/db/testing'
import { eq, sql } from 'drizzle-orm'
import type { PrivateTaskHooks } from '../../lib/private-overlay'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'

const TEST_DB = await resetTestDatabase('bff_cli_video_routes')

process.env.PORT = '0'
process.env.UPSTREAM_BASE_URL = 'http://localhost:9999'
process.env.UPSTREAM_API_KEY = 'test'
process.env.DATABASE_URL = TEST_DB
process.env.CORS_ALLOWED_ORIGINS = 'https://studio.test'
process.env.OPERATOR_CONFIG_FILE = resolve(import.meta.dir, '../cli-video-operator-config.json')
process.env.CLIENT_IP_SOURCE = 'cf-connecting-ip'

const { _setPrivateBffOverlayForTesting, EMPTY_PRIVATE_BFF_OVERLAY } = await import(
  '../../lib/private-overlay'
)

type ReservationLog = {
  taskId: string
  model: string
  credits: number
  quantity: number
  unitMultiplier: number
}
const billing = {
  unmetered: new Set<string>(),
  quotePerSecond: 20,
  insufficientAvailable: undefined as number | undefined,
  quotaResetAt: undefined as string | undefined,
  reservations: [] as ReservationLog[],
}

_setPrivateBffOverlayForTesting(
  Object.freeze({
    ...EMPTY_PRIVATE_BFF_OVERLAY,
    present: true,
    taskHooks: {
      ...EMPTY_PRIVATE_BFF_OVERLAY.taskHooks,
      async canSubmitTask() {
        return true
      },
      async isActiveMember() {
        return true
      },
      async quoteTask({
        quantity,
        unitMultiplier,
      }: Parameters<NonNullable<PrivateTaskHooks['quoteTask']>>[0]) {
        return {
          estimatedCredits: Math.round(billing.quotePerSecond * quantity * unitMultiplier),
          pricing: {} as never,
        }
      },
      async reserveTask({
        taskId,
        model,
        quantity,
        unitMultiplier,
      }: Parameters<PrivateTaskHooks['reserveTask']>[0]) {
        if (billing.quotaResetAt) {
          return {
            kind: 'quota_exceeded' as const,
            used: 3,
            quota: 3,
            resetAt: billing.quotaResetAt,
          }
        }
        const credits = Math.round(billing.quotePerSecond * quantity * unitMultiplier)
        if (
          billing.insufficientAvailable !== undefined &&
          billing.insufficientAvailable < credits
        ) {
          return {
            kind: 'insufficient_credits' as const,
            required: credits,
            available: billing.insufficientAvailable,
          }
        }
        billing.reservations.push({ taskId, model, credits, quantity, unitMultiplier })
        return { kind: 'reserved' as const, credits }
      },
      async finalizeTask() {},
      async accountSummary({ userId }: { userId: string }) {
        if (billing.unmetered.has(userId)) {
          return { credits: 0, isMember: true, unmetered: true }
        }
        return { credits: 500, isMember: true }
      },
      async meteringDecision({ userId }: { userId: string }) {
        if (billing.unmetered.has(userId)) {
          return { kind: 'unmetered' as const, metering: 'none' as const }
        }
        return { kind: 'metered' as const, metering: 'credits' as const }
      },
      async consumeUnmeteredQuota() {
        return { kind: 'consumed' as const }
      },
    },
  }),
)

const { app } = await import('../../app')
const { close: closeDb, db, schema } = await import('../../db/client')
const { setObjectStoreForTesting } = await import('../../lib/objectStore')
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')
const { _setChannelsForTesting, parseChannelsConfig } = await import('../../lib/channels')
const { _resetInactiveModelsForTesting } = await import('../../lib/model-availability')
const { createUserSession, USER_SESSION_COOKIE } = await import('../../lib/user-session')

const CHANNELS = parseChannelsConfig(
  {
    channels: [
      {
        id: 'gemini-direct',
        kind: 'gemini-queue',
        label: 'Gemini',
        baseUrl: 'https://gemini.example.com/v1',
        auth: { type: 'bearer', secretRef: 'TEST_KEY' },
        defaults: { apiMode: 'images', timeout: 600 },
        allowedPaths: ['models/gemini-3-pro-image:generateContent'],
        models: [
          {
            id: 'gemini-3-pro-image',
            label: 'Nano Banana Pro',
            capabilities: ['generate', 'edit', 'size'],
          },
        ],
      },
      {
        id: 'grok-videos',
        kind: 'openai-queue',
        label: 'Grok Video',
        baseUrl: 'https://grok.example.com/v1',
        auth: { type: 'bearer', secretRef: 'TEST_KEY' },
        defaults: { apiMode: 'images', timeout: 600, routeStyle: 'grok-videos' },
        allowedPaths: ['videos/generations'],
        models: [
          {
            id: 'grok-imagine-video-1.5-lite',
            label: 'Grok Imagine Video 1.5 Lite',
            media: 'video',
            capabilities: ['generate', 'first_frame'],
          },
          {
            id: 'grok-imagine-video',
            label: 'Grok Video',
            media: 'video',
            capabilities: ['generate', 'first_frame', 'last_frame', 'reference_images'],
          },
        ],
      },
    ],
  },
  (key) => (key === 'TEST_KEY' ? 'fixture-key' : undefined),
).channels

// Minimal valid 1x1 PNG for reference / first-frame upload.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const FAKE_MP4 = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])

let queueStore: InMemoryObjectStore
let durableStore: InMemoryObjectStore

beforeEach(async () => {
  queueStore = new InMemoryObjectStore()
  durableStore = new InMemoryObjectStore()
  setObjectStoreForTesting(queueStore)
  setDurableMediaStoreForTesting(
    Object.assign(durableStore, {
      sign: (key: string) => `https://media.test/${key}`,
    }) as never,
  )
  _setChannelsForTesting(CHANNELS)
  _resetInactiveModelsForTesting()
  billing.unmetered.clear()
  billing.quotePerSecond = 20
  billing.insufficientAvailable = undefined
  billing.quotaResetAt = undefined
  billing.reservations.length = 0
  await db.execute(
    sql`TRUNCATE cli_jobs, cli_reference_media, cli_retired_refresh_tokens, cli_connections, device_authorizations, generation_images, generation_records, generation_commands, tasks, media_objects, user_sessions, operator_audits, users CASCADE`,
  )
})

afterEach(() => {
  setObjectStoreForTesting()
  setDurableMediaStoreForTesting()
  _setChannelsForTesting([])
})

afterAll(async () => {
  await closeDb()
})

async function call(
  method: string,
  path: string,
  options: { body?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {},
) {
  const ip = `198.51.100.${Math.floor(Math.random() * 250) + 1}`
  const headers: Record<string, string> = {
    'cf-connecting-ip': ip,
    origin: 'https://studio.test',
    ...options.headers,
  }
  let body: string | undefined
  if (options.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = new URLSearchParams(options.form).toString()
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  const res = await app.handle(new Request(`http://localhost${path}`, { method, headers, body }))
  const text = await res.text()
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null }
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` }
}

async function connectUser(id: string) {
  const now = Date.now()
  await db.insert(schema.users).values({
    id,
    username: id,
    password_hash: 'x',
    status: 'active',
    created_at: now,
    updated_at: now,
  })
  const session = await db.transaction((tx) => createUserSession(id, tx))
  const cookie = `${USER_SESSION_COOKIE}=${session}`
  const started = await call('POST', '/v1/oauth/device_authorization', {
    form: { client_id: 'muvloom-cli' },
  })
  await call('POST', '/api/cli/device', {
    headers: { cookie },
    body: { user_code: started.json.user_code, decision: 'approve' },
  })
  const exchanged = await call('POST', '/v1/oauth/token', {
    form: {
      client_id: 'muvloom-cli',
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: started.json.device_code,
    },
  })
  return { id, accessToken: exchanged.json.access_token as string }
}

async function uploadCliReference(accessToken: string, userId: string): Promise<string> {
  const sha256 = createHash('sha256').update(TINY_PNG).digest('hex')
  const reserved = await call('POST', '/v1/media', {
    headers: bearer(accessToken),
    body: { sha256, bytes: TINY_PNG.length, content_type: 'image/png' },
  })
  expect(reserved.status).toBe(200)
  const mediaId = reserved.json.data.media_id as string
  const uploadUrl = reserved.json.data.upload_url as string
  const uploadKey = uploadUrl.replace('https://media.test/', '')
  await durableStore.write(uploadKey, TINY_PNG, 'image/png')
  const completed = await call('POST', `/v1/media/${mediaId}/complete`, {
    headers: bearer(accessToken),
  })
  expect(completed.status).toBe(200)
  expect(userId).toBeTruthy()
  return mediaId
}

describe('CLI video generation routes', () => {
  it('advertises video models and per-resolution quotes in /v1/capabilities, omitting prices for unmetered users', async () => {
    const metered = await connectUser('video-metered')
    const unmetered = await connectUser('video-unmetered')
    billing.unmetered.add(unmetered.id)

    const caps = await call('GET', '/v1/capabilities', { headers: bearer(metered.accessToken) })
    expect(caps.status).toBe(200)
    expect(caps.json.data.default_video_model).toBe('grok-imagine-video-1.5-lite')
    expect(caps.json.data.video_models).toHaveLength(2)
    expect(caps.json.data.video_models[0]).toMatchObject({
      id: 'grok-imagine-video-1.5-lite',
      default: true,
      aspect_ratios: ['16:9', '9:16', '1:1'],
      resolutions: ['480p', '720p', '1080p'],
      default_duration_seconds: 5,
      default_aspect_ratio: '16:9',
      default_resolution: '720p',
      first_frame: true,
      last_frame: false,
      max_reference_images: 0,
      credits_per_second: { '480p': 20, '720p': 20, '1080p': 32 },
      price: { estimated_credits: 100 },
    })
    expect(caps.json.data.video_models[1]).toMatchObject({
      id: 'grok-imagine-video',
      default: false,
      first_frame: true,
      last_frame: true,
      max_reference_images: 7,
      reference_max_resolution: '720p',
    })

    const freeCaps = await call('GET', '/v1/capabilities', {
      headers: bearer(unmetered.accessToken),
    })
    expect(freeCaps.status).toBe(200)
    expect(freeCaps.json.data.video_models[0].credits_per_second).toBeNull()
    expect(freeCaps.json.data.video_models[0].price).toBeNull()
  })

  it('validates video parameters, quotes metered duration x resolution, and skips quote for unmetered accounts', async () => {
    const metered = await connectUser('val-metered')
    const unmetered = await connectUser('val-unmetered')
    billing.unmetered.add(unmetered.id)

    const ok1080 = await call('POST', '/v1/video-jobs/validate', {
      headers: bearer(metered.accessToken),
      body: {
        prompt: 'a cat walking on a sunny windowsill',
        duration_seconds: 8,
        resolution: '1080p',
        aspect_ratio: '16:9',
      },
    })
    expect(ok1080.status).toBe(200)
    expect(ok1080.json.data).toMatchObject({
      normalized: {
        model: 'grok-imagine-video-1.5-lite',
        duration_seconds: 8,
        aspect_ratio: '16:9',
        resolution: '1080p',
        reference_media_ids: [],
      },
      quote: { estimated_credits: 256 }, // 20 * 8 * 1.6
      creates_job: false,
    })

    const tooExpensive = await call('POST', '/v1/video-jobs/validate', {
      headers: bearer(metered.accessToken),
      body: {
        prompt: 'a cat walking',
        duration_seconds: 8,
        resolution: '1080p',
        max_credits: 200,
      },
    })
    expect(tooExpensive.status).toBe(402)
    expect(tooExpensive.json.error.code).toBe('MAX_CREDITS_EXCEEDED')
    expect(tooExpensive.json.error.details).toEqual({ required: 256, max_credits: 200 })

    const freeValidate = await call('POST', '/v1/video-jobs/validate', {
      headers: bearer(unmetered.accessToken),
      body: { prompt: 'internal feishu test clip', duration_seconds: 5 },
    })
    expect(freeValidate.status).toBe(200)
    expect(freeValidate.json.data.quote).toBeNull()

    const badDuration = await call('POST', '/v1/video-jobs/validate', {
      headers: bearer(metered.accessToken),
      body: { prompt: 'bad duration', duration_seconds: 20 },
    })
    expect(badDuration.status).toBe(400)
    expect(badDuration.json.error.code).toBe('INVALID_REQUEST')
    expect(badDuration.json.error.details).toEqual({ code: 'durationUnsupported' })

    const badLastFrame = await call('POST', '/v1/video-jobs/validate', {
      headers: bearer(metered.accessToken),
      body: {
        prompt: 'lite does not accept last frame',
        last_frame_media_id: '00000000-0000-4000-8000-000000000001',
      },
    })
    expect(badLastFrame.status).toBe(400)
    expect(badLastFrame.json.error.code).toBe('INVALID_REQUEST')

    const blankModel = await call('POST', '/v1/video-jobs/validate', {
      headers: bearer(metered.accessToken),
      body: { prompt: 'blank model must not fall back', model: '   ' },
    })
    expect(blankModel.status).toBe(400)
    expect(blankModel.json.error.code).toBe('INVALID_REQUEST')
  })

  it('submits video jobs (including first_frame), replays idempotently, and serves completed MP4 artifacts', async () => {
    const user = await connectUser('video-submitter')
    const other = await connectUser('video-other')
    const frameId = await uploadCliReference(user.accessToken, user.id)

    const submitted = await call('POST', '/v1/video-jobs', {
      headers: bearer(user.accessToken),
      body: {
        prompt: 'slow push-in over the product bottle',
        duration_seconds: 6,
        resolution: '720p',
        aspect_ratio: '9:16',
        first_frame_media_id: frameId,
        idempotency_key: 'video-key-0001',
      },
    })
    expect(submitted.status).toBe(200)
    const jobId = submitted.json.data.job.job_id as string
    expect(submitted.json.data.job).toMatchObject({
      job_id: jobId,
      status: 'queued',
      terminal: false,
      model: 'grok-imagine-video-1.5-lite',
      idempotency_key: 'video-key-0001',
    })
    expect(billing.reservations).toEqual([
      {
        taskId: jobId,
        model: 'grok-imagine-video-1.5-lite',
        credits: 120,
        quantity: 6,
        unitMultiplier: 1,
      },
    ])

    // Same idempotency key with same parameters replays the existing job.
    const replay = await call('POST', '/v1/video-jobs', {
      headers: bearer(user.accessToken),
      body: {
        prompt: 'slow push-in over the product bottle',
        duration_seconds: 6,
        resolution: '720p',
        aspect_ratio: '9:16',
        first_frame_media_id: frameId,
        idempotency_key: 'video-key-0001',
      },
    })
    expect(replay.status).toBe(200)
    expect(replay.json.data.job.job_id).toBe(jobId)
    expect(billing.reservations).toHaveLength(1)

    // Same key with different parameters conflicts.
    const conflict = await call('POST', '/v1/video-jobs', {
      headers: bearer(user.accessToken),
      body: {
        prompt: 'different prompt',
        duration_seconds: 6,
        resolution: '720p',
        aspect_ratio: '9:16',
        idempotency_key: 'video-key-0001',
      },
    })
    expect(conflict.status).toBe(409)
    expect(conflict.json.error.code).toBe('IDEMPOTENCY_CONFLICT')

    // Simulate worker completion storing the MP4 in queue objectStore and result_payload.
    const objectKey = `${jobId}/out/0`
    await queueStore.write(objectKey, FAKE_MP4, 'video/mp4')
    await db
      .update(schema.tasks)
      .set({ status: 'completed', completed_at: Date.now() })
      .where(eq(schema.tasks.id, jobId))
    await db
      .update(schema.task_payloads)
      .set({
        result_payload: { data: [{ object: objectKey, mime: 'video/mp4', duration_seconds: 6 }] },
      })
      .where(eq(schema.task_payloads.task_id, jobId))

    const polled = await call('GET', `/v1/jobs/${jobId}`, { headers: bearer(user.accessToken) })
    expect(polled.status).toBe(200)
    expect(polled.json.data).toMatchObject({
      job_id: jobId,
      status: 'succeeded',
      terminal: true,
      artifacts: [
        {
          artifact_id: `art_${jobId}_0`,
          content_type: 'video/mp4',
          duration_seconds: 6,
        },
      ],
    })

    const artifactMeta = await call('GET', `/v1/artifacts/art_${jobId}_0`, {
      headers: bearer(user.accessToken),
    })
    expect(artifactMeta.status).toBe(200)
    expect(artifactMeta.json.data).toMatchObject({
      artifact_id: `art_${jobId}_0`,
      job_id: jobId,
      status: 'ready',
      bytes: FAKE_MP4.length,
      content_type: 'video/mp4',
      duration_seconds: 6,
    })

    const download = await call('GET', `/v1/artifacts/art_${jobId}_0/download`, {
      headers: bearer(user.accessToken),
    })
    expect(download.status).toBe(200)
    expect(download.json.data).toMatchObject({
      artifact_id: `art_${jobId}_0`,
      content_type: 'video/mp4',
      bytes: FAKE_MP4.length,
      download_url: `https://storage.test/get/${encodeURIComponent(objectKey)}`,
    })

    // Cross-user access is denied with 404.
    const foreign = await call('GET', `/v1/artifacts/art_${jobId}_0/download`, {
      headers: bearer(other.accessToken),
    })
    expect(foreign.status).toBe(404)

    // Missing/expired queue object returns 404 on artifact endpoints.
    await queueStore.deleteObject(objectKey)
    const afterExpireArtifact = await call('GET', `/v1/artifacts/art_${jobId}_0`, {
      headers: bearer(user.accessToken),
    })
    expect(afterExpireArtifact.status).toBe(404)

    // Soft-deleted generation record (when present) hides the video artifact from jobs as well.
    await queueStore.write(objectKey, FAKE_MP4, 'video/mp4')
    await db
      .insert(schema.generation_records)
      .values({
        id: jobId,
        user_id: user.id,
        source: { kind: 'studio' },
        provider: 'openai-compat',
        model: 'grok-imagine-video-1.5-lite',
        status: 'completed',
        archive_status: 'none',
        prompt: 'slow push-in over the product bottle',
        parameters: {},
        actual_parameters: {},
        revision: 1n,
        created_at: Date.now(),
        deleted_at: Date.now(),
      })
      .onConflictDoUpdate({
        target: schema.generation_records.id,
        set: { deleted_at: Date.now() },
      })
    const afterDeleteJob = await call('GET', `/v1/jobs/${jobId}`, {
      headers: bearer(user.accessToken),
    })
    expect(afterDeleteJob.json.data.artifacts).toEqual([])
    const afterDeleteArtifact = await call('GET', `/v1/artifacts/art_${jobId}_0`, {
      headers: bearer(user.accessToken),
    })
    expect(afterDeleteArtifact.status).toBe(404)
  })

  it('allows unmetered internal accounts to submit videos with zero credit hold and surfaces quota / balance errors', async () => {
    const internal = await connectUser('feishu-video-user')
    billing.unmetered.add(internal.id)
    const metered = await connectUser('metered-low-balance')

    const freeSubmit = await call('POST', '/v1/video-jobs', {
      headers: bearer(internal.accessToken),
      body: {
        prompt: 'internal product demo video',
        duration_seconds: 5,
        idempotency_key: 'feishu-vid-001',
      },
    })
    expect(freeSubmit.status).toBe(200)
    expect(billing.reservations).toHaveLength(0)

    billing.insufficientAvailable = 10
    const lowBalance = await call('POST', '/v1/video-jobs', {
      headers: bearer(metered.accessToken),
      body: {
        prompt: 'expensive video',
        duration_seconds: 5,
        idempotency_key: 'metered-vid-001',
      },
    })
    expect(lowBalance.status).toBe(402)
    expect(lowBalance.json.error.code).toBe('INSUFFICIENT_CREDITS')

    billing.insufficientAvailable = undefined
    billing.quotaResetAt = '2099-01-01T00:00:00.000Z'
    const quotaHit = await call('POST', '/v1/video-jobs', {
      headers: bearer(metered.accessToken),
      body: {
        prompt: 'quota test video',
        duration_seconds: 5,
        idempotency_key: 'metered-vid-002',
      },
    })
    expect(quotaHit.status).toBe(429)
    expect(quotaHit.json.error.code).toBe('QUOTA_EXCEEDED')
  })
})

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { insertTestTasks, resetTestDatabase, selectTestTasks } from '@image-playground/db/testing'
import { DEFAULT_IMAGE_MODERATION } from '@image-playground/shared'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import {
  _setPrivateBffOverlayForTesting,
  EMPTY_PRIVATE_BFF_OVERLAY,
} from '../../lib/private-overlay'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'

_setPrivateBffOverlayForTesting(EMPTY_PRIVATE_BFF_OVERLAY)
process.env.PORT = '0'
process.env.CORS_ALLOWED_ORIGINS = 'https://app.example.com'
process.env.UPSTREAM_BASE_URL = 'http://localhost:9999'
process.env.UPSTREAM_API_KEY = 'fixture'
process.env.DATABASE_URL = await resetTestDatabase('bff_submit_zero_copy')
process.env.OPERATOR_CONFIG_FILE = resolve(import.meta.dir, '../projects-operator-config.json')

const { app } = await import('../../app')
const { db, schema, close } = await import('../../db/client')
const { canonicalJson } = await import('../../lib/canonicalJson')
const { archiveGenerationOutputs } = await import('../../lib/generationMedia')
const { hydrateInputImages } = await import('../../lib/imageArchive')
const { setObjectStoreForTesting } = await import('../../lib/objectStore')
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')
const { createUserSession, USER_SESSION_COOKIE } = await import('../../lib/user-session')
const { createQueueTask, submitPrepared } = await import('../../modules/execution')

let storage: InMemoryObjectStore
let durable: InMemoryObjectStore
let userId: string
let cookie: string

const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

const smallPng = await sharp({
  create: { width: 16, height: 16, channels: 4, background: '#336699' },
})
  .png()
  .toBuffer()

const smallPngAlt = await sharp({
  create: { width: 16, height: 16, channels: 4, background: '#993366' },
})
  .png()
  .toBuffer()

const largeRaw = Buffer.alloc(400 * 400 * 3)
for (let y = 0; y < 400; y += 1) {
  for (let x = 0; x < 400; x += 1) {
    const offset = (y * 400 + x) * 3
    largeRaw[offset] = x % 256
    largeRaw[offset + 1] = y % 256
    largeRaw[offset + 2] = (x + y) % 256
  }
}
const largePng = await sharp(largeRaw, { raw: { width: 400, height: 400, channels: 3 } })
  .png({ compressionLevel: 0 })
  .toBuffer()
const maskSourcePng = await sharp({
  create: { width: 1024, height: 1024, channels: 4, background: '#6386a3' },
})
  .png()
  .toBuffer()
const maskRaw = Buffer.alloc(1024 * 1024 * 4, 255)
for (let y = 400; y < 600; y += 1) {
  for (let x = 400; x < 600; x += 1) {
    maskRaw[(y * 1024 + x) * 4 + 3] = 0
  }
}
const maskPng = await sharp(maskRaw, { raw: { width: 1024, height: 1024, channels: 4 } })
  .png()
  .toBuffer()

async function insertReadyMedia(options: {
  id: string
  bytes: Buffer
  objectKey: string
  attachmentManaged?: boolean
  attachmentLeaseUntil?: number | null
  status?: 'ready' | 'deleting'
}) {
  const now = Date.now()
  await db.insert(schema.media_objects).values({
    id: options.id,
    user_id: userId,
    sha256: sha256Hex(options.bytes),
    bytes: options.bytes.length,
    content_type: 'image/png',
    status: options.status ?? 'ready',
    attachment_managed: options.attachmentManaged ?? false,
    attachment_lease_until: options.attachmentLeaseUntil ?? null,
    reserved_bytes: options.bytes.length,
    staging_key: `staging/${userId}/${options.id}`,
    object_key: options.objectKey,
    storage_scope: 'durable',
    expires_at: now + 60 * 60_000,
    created_at: now,
    updated_at: now,
  })
  await durable.write(options.objectKey, new Uint8Array(options.bytes), 'image/png')
}

async function submitReq(body: Record<string, unknown>) {
  const res = await app.handle(
    new Request('http://localhost/v1/queue/openai-compat/gpt-image-2/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        prompt: 'zero-copy prompt',
        device_id: 'zero-copy-device-0001',
        ...body,
      }),
    }),
  )
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}

beforeEach(async () => {
  storage = new InMemoryObjectStore()
  durable = Object.assign(new InMemoryObjectStore(), { sign: () => 'http://media.test/object' })
  setObjectStoreForTesting(storage)
  setDurableMediaStoreForTesting(durable as never)

  await db.delete(schema.generation_commands)
  await db.delete(schema.tasks)
  await db.delete(schema.media_references)
  await db.delete(schema.media_objects)
  await db.delete(schema.user_sessions)
  await db.delete(schema.users)

  userId = `zc-user-${crypto.randomUUID()}`
  const now = Date.now()
  await db.insert(schema.users).values({
    id: userId,
    username: `zc_${userId.slice(-8)}`,
    password_hash: 'fixture',
    created_at: now,
    updated_at: now,
  })
  const sessionToken = await db.transaction((tx) => createUserSession(userId, tx))
  cookie = `${USER_SESSION_COOKIE}=${sessionToken}`
})

afterEach(() => {
  setObjectStoreForTesting()
  setDurableMediaStoreForTesting()
})

afterAll(async () => {
  await close()
})

describe('BFF zero-copy reference image submission (ADR 0037 Wave 2)', () => {
  it('skips R2 reads and writes for exact_input_indices and <=256KiB durable media', async () => {
    const largeId = '11111111-1111-4111-8111-111111111111'
    const smallId = '22222222-2222-4222-8222-222222222222'
    const largeKey = `objects/${userId}/${largeId}/v1/original`
    const smallKey = `objects/${userId}/${smallId}/v1/original`
    await insertReadyMedia({ id: largeId, bytes: largePng, objectKey: largeKey })
    await insertReadyMedia({ id: smallId, bytes: smallPng, objectKey: smallKey })
    durable.events.length = 0
    storage.events.length = 0

    const submitted = await submitReq({
      prompt: 'zero-copy-both',
      input_images: [`aip-media:${largeId}`, `aip-media:${smallId}`],
      exact_input_indices: [0],
    })
    expect(submitted.status).toBe(200)
    expect(durable.events).toEqual([])
    expect(storage.events).toEqual([])

    const taskId = submitted.json.request_id as string
    const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, taskId))
    expect(task?.request_payload.input_images).toEqual([
      { store: 'durable', object: largeKey, mime: 'image/png', media_id: largeId },
      { store: 'durable', object: smallKey, mime: 'image/png', media_id: smallId },
    ])

    const inputRes = await app.handle(
      new Request(`http://localhost/v1/queue/requests/${taskId}/input-image/0`, {
        headers: { cookie },
      }),
    )
    expect(inputRes.status).toBe(200)
    expect(new Uint8Array(await inputRes.arrayBuffer())).toEqual(new Uint8Array(largePng))

    const hydrated = await hydrateInputImages(task!.request_payload)
    expect(hydrated.input_images).toEqual([
      `data:image/png;base64,${largePng.toString('base64')}`,
      `data:image/png;base64,${smallPng.toString('base64')}`,
    ])
  })

  it('preserves bidirectional commandHash parity between zero-copy and inline fallback', async () => {
    const mediaId = '33333333-3333-4333-8333-333333333333'
    const objectKey = `objects/${userId}/${mediaId}/v1/original`
    await insertReadyMedia({ id: mediaId, bytes: largePng, objectKey })
    const largeDataUrl = `data:image/png;base64,${largePng.toString('base64')}`
    durable.events.length = 0

    // 1) Zero-copy first -> inline fallback replay
    const first = await submitReq({
      prompt: 'parity-zc-first',
      client_request_id: 'cmd-zc-parity-0001',
      input_images: [`aip-media:${mediaId}`],
      exact_input_indices: [0],
    })
    expect(first.status).toBe(200)
    expect(durable.events).toEqual([])

    const inlineReplay = await submitReq({
      prompt: 'parity-zc-first',
      client_request_id: 'cmd-zc-parity-0001',
      input_images: [largeDataUrl],
    })
    expect(inlineReplay.status).toBe(200)
    expect(inlineReplay.json.request_id).toBe(first.json.request_id)

    // 2) Inline first -> zero-copy replay (still 0 R2 ops on replay)
    const inlineFirst = await submitReq({
      prompt: 'parity-inline-first',
      client_request_id: 'cmd-zc-parity-0002',
      input_images: [largeDataUrl],
    })
    expect(inlineFirst.status).toBe(200)
    durable.events.length = 0

    const zcReplay = await submitReq({
      prompt: 'parity-inline-first',
      client_request_id: 'cmd-zc-parity-0002',
      input_images: [`aip-media:${mediaId}`],
      exact_input_indices: [0],
    })
    expect(zcReplay.status).toBe(200)
    expect(zcReplay.json.request_id).toBe(inlineFirst.json.request_id)
    expect(durable.events).toEqual([])
  })

  it('replays pre-Wave-2 raw data-URL receipts when client retries with zero-copy media ref', async () => {
    const mediaId = '44444444-4444-4444-8444-444444444444'
    const objectKey = `objects/${userId}/${mediaId}/v1/original`
    await insertReadyMedia({ id: mediaId, bytes: largePng, objectKey })
    const largeDataUrl = `data:image/png;base64,${largePng.toString('base64')}`

    const legacyTaskId = crypto.randomUUID()
    const now = Date.now()
    const commandId = 'cmd-pre-wave2-0001'
    const legacyHash = createHash('sha256')
      .update(
        canonicalJson({
          provider: 'openai-compat',
          model: 'gpt-image-2',
          request: {
            prompt: 'legacy-receipt-prompt',
            input_images: [largeDataUrl],
            n: 1,
            moderation: DEFAULT_IMAGE_MODERATION,
          },
          video: undefined,
          agent: undefined,
        }),
      )
      .digest('hex')
    await insertTestTasks(db, [
      {
        id: legacyTaskId,
        provider: 'openai-compat',
        model: 'gpt-image-2',
        status: 'queued',
        submitted_at: now,
        user_id: userId,
        client_request_id: commandId,
        request_payload: {
          prompt: 'legacy-receipt-prompt',
          input_images: [{ store: 'durable', object: `${legacyTaskId}/in/0`, mime: 'image/png' }],
        },
      },
    ])
    await db.insert(schema.generation_commands).values({
      user_id: userId,
      command_id: commandId,
      request_hash: legacyHash,
      task_id: legacyTaskId,
      submitted_at: now,
    })

    const replay = await submitReq({
      prompt: 'legacy-receipt-prompt',
      client_request_id: commandId,
      input_images: [`aip-media:${mediaId}`],
      exact_input_indices: [0],
    })
    expect(replay.status).toBe(200)
    expect(replay.json.request_id).toBe(legacyTaskId)

    // submitPrepared (e.g. submitAgentGeneration) must also freeze & replay legacy raw data-URL hashes.
    const preparedReplay = await submitPrepared(
      [
        {
          entry: 'web-direct',
          provider: 'openai-compat',
          model: 'gpt-image-2',
          userId,
          request: {
            prompt: 'legacy-receipt-prompt',
            client_request_id: commandId,
            device_id: 'zero-copy-device-0001',
            input_images: [largeDataUrl],
          },
        },
      ],
      async (_tx, submit) => submit(0),
    )
    expect(preparedReplay).toEqual({
      kind: 'committed',
      value: { kind: 'created', taskId: legacyTaskId, submittedAt: now },
    })
  })

  it('archives only compressed non-exact inputs in mixed requests while zero-copying exact inputs', async () => {
    const mediaId = '55555555-5555-4555-8555-555555555555'
    const objectKey = `objects/${userId}/${mediaId}/v1/original`
    await insertReadyMedia({ id: mediaId, bytes: largePng, objectKey })
    const largeDataUrl = `data:image/png;base64,${largePng.toString('base64')}`
    durable.events.length = 0

    const submitted = await submitReq({
      prompt: 'mixed-cloud-and-promoted',
      client_request_id: 'cmd-mixed-zc-0001',
      input_images: [`aip-media:${mediaId}`, `aip-media:${mediaId}`],
      exact_input_indices: [1],
    })
    expect(submitted.status).toBe(200)
    const taskId = submitted.json.request_id as string
    expect(durable.events).toEqual([
      `read:${objectKey}`,
      `write:pending-inputs/${taskId}`,
      `write:${taskId}/in/0`,
    ])
    expect(durable.objects.has(`${taskId}/in/1`)).toBe(false)

    const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, taskId))
    expect(task?.request_payload.input_images?.[0]).toMatchObject({
      store: 'durable',
      object: `${taskId}/in/0`,
    })
    expect(task?.request_payload.input_images?.[1]).toEqual({
      store: 'durable',
      object: objectKey,
      mime: 'image/png',
      media_id: mediaId,
    })

    const inlineReplay = await submitReq({
      prompt: 'mixed-cloud-and-promoted',
      client_request_id: 'cmd-mixed-zc-0001',
      input_images: [`aip-media:${mediaId}`, largeDataUrl],
    })
    expect(inlineReplay.status).toBe(200)
    expect(inlineReplay.json.request_id).toBe(taskId)
  })

  it('enforces attachment lease, candidate retention, and mask safety guards', async () => {
    const healthyId = '66666666-6666-4666-8666-666666666666'
    const expiringId = '77777777-7777-4777-8777-777777777777'
    const healthyKey = `objects/${userId}/${healthyId}/v1/original`
    const expiringKey = `objects/${userId}/${expiringId}/v1/original`
    await insertReadyMedia({
      id: healthyId,
      bytes: largePng,
      objectKey: healthyKey,
      attachmentManaged: true,
      attachmentLeaseUntil: Date.now() + 30 * 60_000,
    })
    await insertReadyMedia({
      id: expiringId,
      bytes: smallPng,
      objectKey: expiringKey,
      attachmentManaged: true,
      attachmentLeaseUntil: Date.now() + 60_000,
    })

    // Healthy attachment on normal submit -> zero-copy
    durable.events.length = 0
    const healthyNormal = await submitReq({
      prompt: 'attachment-healthy',
      input_images: [`aip-media:${healthyId}`],
      exact_input_indices: [0],
    })
    expect(healthyNormal.status).toBe(200)
    expect(durable.events).toEqual([])

    // Healthy attachment on candidate submit -> falls back to copy so candidate stays valid after lease expiry
    durable.events.length = 0
    const healthyCandidate = await submitReq({
      prompt: 'attachment-candidate',
      output_retention: 'candidate',
      input_images: [`aip-media:${healthyId}`],
      exact_input_indices: [0],
    })
    expect(healthyCandidate.status).toBe(200)
    const candidateTaskId = healthyCandidate.json.request_id as string
    expect(durable.objects.has(`${candidateTaskId}/in/0`)).toBe(true)

    // Non-attachment durable media on candidate submit -> also falls back to copy so candidate stays intact for 30d
    const nonAttachmentId = '66666666-6666-4666-8666-666666666667'
    await insertReadyMedia({
      id: nonAttachmentId,
      bytes: smallPngAlt,
      objectKey: `objects/${userId}/${nonAttachmentId}/v1/original`,
      attachmentManaged: false,
    })
    durable.events.length = 0
    const durableCandidate = await submitReq({
      prompt: 'durable-candidate',
      output_retention: 'candidate',
      input_images: [`aip-media:${nonAttachmentId}`],
      exact_input_indices: [0],
    })
    expect(durableCandidate.status).toBe(200)
    const durableCandidateTaskId = durableCandidate.json.request_id as string
    expect(durable.objects.has(`${durableCandidateTaskId}/in/0`)).toBe(true)

    // Expiring attachment (<5 min lease remaining) -> falls back to copy
    durable.events.length = 0
    const expiringSubmit = await submitReq({
      prompt: 'attachment-expiring',
      input_images: [`aip-media:${expiringId}`],
      exact_input_indices: [0],
    })
    expect(expiringSubmit.status).toBe(200)
    const expiringTaskId = expiringSubmit.json.request_id as string
    expect(durable.objects.has(`${expiringTaskId}/in/0`)).toBe(true)

    // Masked submission -> never zero-copies so maskedInputPlugin receives data URL
    const maskSourceId = '77777777-7777-4777-8777-777777777778'
    await insertReadyMedia({
      id: maskSourceId,
      bytes: maskSourcePng,
      objectKey: `objects/${userId}/${maskSourceId}/v1/original`,
      attachmentManaged: true,
      attachmentLeaseUntil: Date.now() + 30 * 60_000,
    })
    durable.events.length = 0
    const maskedSubmit = await submitReq({
      prompt: 'masked-edit',
      input_images: [`aip-media:${maskSourceId}`],
      exact_input_indices: [0],
      mask: `data:image/png;base64,${maskPng.toString('base64')}`,
    })
    expect(maskedSubmit.status).toBe(200)
    const maskedTaskId = maskedSubmit.json.request_id as string
    expect(durable.objects.has(`${maskedTaskId}/in/0`)).toBe(true)
  })

  it('rejects inside submit tx if pre-archived media transitioned to deleting before commit', async () => {
    const mediaId = '88888888-8888-4888-8888-888888888888'
    const objectKey = `objects/${userId}/${mediaId}/v1/original`
    await insertReadyMedia({
      id: mediaId,
      bytes: smallPng,
      objectKey,
      status: 'deleting',
    })
    durable.events.length = 0

    const outcome = await createQueueTask({
      entry: 'web-direct',
      provider: 'openai-compat',
      model: 'gpt-image-2',
      userId,
      request: {
        prompt: 'race-deleting',
        device_id: 'zero-copy-device-0001',
        input_images: [`aip-media:${mediaId}`],
      },
      preArchivedInputs: new Map([
        [
          0,
          {
            ref: { store: 'durable', object: objectKey, mime: 'image/png', media_id: mediaId },
            sha256: sha256Hex(smallPng),
          },
        ],
      ]),
    })
    expect(outcome).toEqual({ kind: 'invalid_input_image', message: '输入图片不存在或无权访问' })
    expect(await selectTestTasks(db)).toHaveLength(0)
    expect(durable.events).toEqual([])

    // Also reject inside tx if attachment_lease_until expired between resolve and commit
    const expiredLeaseId = '88888888-8888-4888-8888-888888888889'
    const expiredKey = `objects/${userId}/${expiredLeaseId}/v1/original`
    await insertReadyMedia({
      id: expiredLeaseId,
      bytes: smallPngAlt,
      objectKey: expiredKey,
      attachmentManaged: true,
      attachmentLeaseUntil: Date.now() - 1_000,
    })
    const expiredOutcome = await createQueueTask({
      entry: 'web-direct',
      provider: 'openai-compat',
      model: 'gpt-image-2',
      userId,
      request: {
        prompt: 'race-expired-lease',
        device_id: 'zero-copy-device-0001',
        input_images: [`aip-media:${expiredLeaseId}`],
      },
      preArchivedInputs: new Map([
        [
          0,
          {
            ref: {
              store: 'durable',
              object: expiredKey,
              mime: 'image/png',
              media_id: expiredLeaseId,
            },
            sha256: sha256Hex(smallPngAlt),
          },
        ],
      ]),
    })
    expect(expiredOutcome).toEqual({
      kind: 'invalid_input_image',
      message: '输入图片不存在或无权访问',
    })
    expect(await selectTestTasks(db)).toHaveLength(0)
  })

  it('returns 404 image_not_found on input-image endpoint when durable object reports NoSuchKey', async () => {
    const mediaId = '89898989-8989-4898-8989-898989898989'
    const objectKey = `objects/${userId}/${mediaId}/v1/original`
    await insertReadyMedia({ id: mediaId, bytes: smallPng, objectKey })
    const submitted = await submitReq({
      prompt: 'missing-input-404',
      input_images: [`aip-media:${mediaId}`],
      exact_input_indices: [0],
    })
    expect(submitted.status).toBe(200)
    const taskId = submitted.json.request_id as string

    const originalRead = durable.read.bind(durable)
    durable.read = async (key: string) => {
      if (key === objectKey) {
        const err = new Error('NoSuchKey') as Error & { code: string }
        err.code = 'NoSuchKey'
        throw err
      }
      return originalRead(key)
    }
    const res = await app.handle(
      new Request(`http://localhost/v1/queue/requests/${taskId}/input-image/0`, {
        headers: { cookie },
      }),
    )
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'image_not_found' })
  })

  it('links zero-copy input media_id directly in archiveGenerationOutputs without rereading storage', async () => {
    const mediaId = '99999999-9999-4999-8999-999999999999'
    const inputKey = `objects/${userId}/${mediaId}/v1/original`
    await insertReadyMedia({ id: mediaId, bytes: smallPng, objectKey: inputKey })

    const taskId = crypto.randomUUID()
    const outKey = `${taskId}/out/0`
    await durable.write(outKey, new Uint8Array(smallPng), 'image/png')
    durable.events.length = 0

    const links = await archiveGenerationOutputs(
      userId,
      'openai-compat',
      { archive_store: 'durable', data: [{ object: outKey, mime: 'image/png' }] },
      {
        prompt: 'archive-fast-path',
        input_images: [
          { store: 'durable', object: inputKey, mime: 'image/png', media_id: mediaId },
        ],
      },
    )
    expect(links).toContainEqual({ role: 'input', position: 0, mediaId })
    expect(durable.events.some((event) => event.includes(inputKey))).toBe(false)
  })
})

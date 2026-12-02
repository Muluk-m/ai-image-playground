import { afterAll, beforeEach, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { resetTestDatabase } from '@image-playground/db/testing'
import type { PersistedSubmitRequest } from '@image-playground/shared'
import { eq } from 'drizzle-orm'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'

process.env.DATABASE_URL = await resetTestDatabase('bff_generation_video_archive')
process.env.OPERATOR_CONFIG_FILE = resolve(import.meta.dir, '../project-media-operator-config.json')
const { db, schema, close } = await import('../../db/client')
const { config } = await import('../../config')
config.operator = {
  ...config.operator,
  quotas: {
    ...config.operator.quotas,
    'sync:user-media-bytes': 64 * 1024 * 1024,
    'sync:asset-video-bytes': 64 * 1024 * 1024,
  },
}
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')
const { setObjectStoreForTesting } = await import('../../lib/objectStore')
await import('../../bootstrap/task-lifecycle')
const {
  archiveGenerationOutputs,
  generationSourceCheckpoint,
  publishGenerationImages,
  spoolGenerationOutputs,
} = await import('../../lib/generationMedia')
const { publishGenerations } = await import('../../db/generation-events')
const { listGenerations } = await import('../../lib/generations')
const { reconcileTask } = await import('../../lib/task-reconciliation')

class MediaStorage extends InMemoryObjectStore {
  sign(key: string, method: 'GET' | 'PUT', _contentType?: string) {
    return `https://storage.example.test/${key}?method=${method}`
  }
}

// Minimal valid ISO-BMFF MP4 ftyp box header so detectMediaMime recognizes video/mp4.
const SAMPLE_MP4 = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
])

const USER = 'video-archive-owner'
let storage: MediaStorage

beforeEach(async () => {
  await db.delete(schema.operator_audits)
  await db.delete(schema.tasks)
  await db.delete(schema.users)
  storage = new MediaStorage()
  setDurableMediaStoreForTesting(storage)
  setObjectStoreForTesting(new InMemoryObjectStore())
  const now = Date.now()
  await db.insert(schema.users).values({
    id: USER,
    username: USER,
    password_hash: 'fixture',
    status: 'active',
    created_at: now,
    updated_at: now,
  })
})
afterAll(close)

it('preserves duration_seconds in checkpoints, archives video/mp4 into media_objects, and publishes video records to /api/generations', async () => {
  const rawPayload = {
    data: [
      {
        b64_json: Buffer.from(SAMPLE_MP4).toString('base64'),
        mime: 'video/mp4',
        duration_seconds: 5,
      },
    ],
  }
  const checkpoint = generationSourceCheckpoint('vid-task-1', 'openai-compat', rawPayload) as {
    data?: Array<{ duration_seconds?: number }>
  }
  expect(checkpoint?.data?.[0]?.duration_seconds).toBe(5)

  const spooled = await spoolGenerationOutputs(
    'vid-task-1',
    'openai-compat',
    rawPayload,
    undefined,
    AbortSignal.timeout(10_000),
    undefined,
    { maxBytes: config.operator.quotas['sync:asset-video-bytes'] },
  )

  const request: PersistedSubmitRequest = {
    prompt: '一个小马过河的故事',
    video: {
      duration_seconds: 5,
      aspect_ratio: '16:9',
      resolution: '720p',
      source_video: { object: 'internal/secret-key', mime: 'video/mp4' },
    },
  }

  const links = await archiveGenerationOutputs(USER, 'openai-compat', spooled, request)
  expect(links).toHaveLength(1)
  expect(links[0]?.role).toBe('output')

  const [mediaRow] = await db
    .select()
    .from(schema.media_objects)
    .where(eq(schema.media_objects.id, links[0]!.mediaId))
  expect(mediaRow?.content_type).toBe('video/mp4')
  expect(mediaRow?.status).toBe('ready')

  const now = Date.now()
  await db.insert(schema.tasks).values({
    id: 'vid-task-1',
    kind: 'queue',
    user_id: USER,
    provider: 'openai-compat',
    model: 'grok-imagine-video-1.5-lite',
    status: 'completed',
    submitted_at: now - 5_000,
    started_at: now - 4_000,
    completed_at: now,
  })
  await db.insert(schema.task_payloads).values({
    task_id: 'vid-task-1',
    request_payload: request,
    result_payload: spooled,
  })

  await db.transaction(async (tx) => {
    await publishGenerationImages(tx, USER, 'vid-task-1', links)
    await publishGenerations(tx, ['vid-task-1'])
  })

  const page = await listGenerations(USER, 20)
  expect(page.items).toHaveLength(1)
  const item = page.items[0]!
  expect(item.id).toBe('vid-task-1')
  expect(item.archiveStatus).toBe('ready')
  expect(item.source).toEqual({ kind: 'studio' })
  expect(item.cover?.contentType).toBe('video/mp4')
  expect(item.cover?.mediaId).toBe(links[0]!.mediaId)
  expect(item.parameters.video).toEqual({
    duration_seconds: 5,
    aspect_ratio: '16:9',
    resolution: '720p',
  })
  // Internal source_video storage ref must be stripped from generation_records.parameters.
  expect(
    (item.parameters.video as Record<string, unknown> | undefined)?.source_video,
  ).toBeUndefined()
})

it('reconciles reconciling video tasks via confirm_success and lookup checkpoints with video/mp4', async () => {
  const request: PersistedSubmitRequest = {
    prompt: '核查恢复的视频',
    video: {
      duration_seconds: 5,
      aspect_ratio: '16:9',
      resolution: '720p',
    },
  }
  const mp4Payload = {
    data: [
      {
        b64_json: Buffer.from(SAMPLE_MP4).toString('base64'),
        mime: 'video/mp4',
        duration_seconds: 5,
      },
    ],
  }
  const now = Date.now()

  // 1) confirm_success with inline video/mp4 (no upstream_task_ids returned by upstream)
  await db.insert(schema.tasks).values({
    id: 'vid-reconcile-confirm',
    kind: 'queue',
    user_id: USER,
    provider: 'openai-compat',
    model: 'grok-imagine-video-1.5-lite',
    status: 'reconciling',
    reconciliation_required: true,
    upstream_invocation_count: 1,
    submitted_at: now - 10_000,
    started_at: now - 9_000,
  })
  await db.insert(schema.task_payloads).values({
    task_id: 'vid-reconcile-confirm',
    request_payload: request,
    metering: {
      mode: 'none',
      model: 'grok-imagine-video-1.5-lite',
      quantity: 5,
      unitMultiplier: 1,
    },
  })

  const confirmed = await reconcileTask('vid-reconcile-confirm', {
    commandId: 'cmd-confirm-1',
    operatorId: 'ops-1',
    evidence: 'upstream returned mp4',
    action: 'confirm_success',
    result: mp4Payload,
  })
  expect(confirmed.status).toBe('completed')
  expect(confirmed.reason).toBeUndefined()

  // 2) lookup using spooled archive_payload checkpoint containing video/mp4
  const checkpoint = await spoolGenerationOutputs(
    'vid-reconcile-lookup',
    'openai-compat',
    mp4Payload,
    undefined,
    AbortSignal.timeout(10_000),
    undefined,
    { maxBytes: config.operator.quotas['sync:asset-video-bytes'] },
  )
  await db.insert(schema.tasks).values({
    id: 'vid-reconcile-lookup',
    kind: 'queue',
    user_id: USER,
    provider: 'openai-compat',
    model: 'grok-imagine-video-1.5-lite',
    status: 'reconciling',
    reconciliation_required: true,
    upstream_task_ids: ['up-vid-2'],
    upstream_invocation_count: 1,
    submitted_at: now - 8_000,
    started_at: now - 7_000,
  })
  await db.insert(schema.task_payloads).values({
    task_id: 'vid-reconcile-lookup',
    request_payload: request,
    archive_payload: checkpoint,
    metering: {
      mode: 'none',
      model: 'grok-imagine-video-1.5-lite',
      quantity: 5,
      unitMultiplier: 1,
    },
  })

  const lookedUp = await reconcileTask('vid-reconcile-lookup', {
    commandId: 'cmd-lookup-1',
    operatorId: 'ops-1',
    evidence: 'checkpoint verified',
    action: 'lookup',
  })
  expect(lookedUp.status).toBe('completed')
  expect(lookedUp.reason).toBeUndefined()

  const page = await listGenerations(USER, 20)
  const ids = page.items.map((entry) => entry.id)
  expect(ids).toContain('vid-reconcile-confirm')
  expect(ids).toContain('vid-reconcile-lookup')
  for (const item of page.items) {
    expect(item.archiveStatus).toBe('ready')
    expect(item.cover?.contentType).toBe('video/mp4')
  }
})

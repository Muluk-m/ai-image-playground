import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { insertTestTasks, resetTestDatabase } from '@image-playground/db/testing'
import { eq } from 'drizzle-orm'
import {
  _setPrivateBffOverlayForTesting,
  EMPTY_PRIVATE_BFF_OVERLAY,
} from '../../lib/private-overlay'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'
import { forbidGlobalFetch, stubGlobalFetch, upstreamReturning } from '../helpers/upstreamStubs'

process.env.UPSTREAM_BASE_URL = 'http://localhost:9999'
process.env.UPSTREAM_API_KEY = 'test-key'
const databaseUrl = await resetTestDatabase('bff_task_runner_archive_retry')
process.env.DATABASE_URL = databaseUrl
_setPrivateBffOverlayForTesting(EMPTY_PRIVATE_BFF_OVERLAY)
process.env.PORT = '0'

// Dynamic imports keep environment setup ahead of modules that capture configuration.
await import('../../bootstrap/task-lifecycle')
const { close: closeDb, db, schema } = await import('../../db/client')
const { runTask } = await import('../../workers/task-runner')
const { setUpstreamFetchForTesting } = await import('../../lib/upstream')
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')
const { setObjectStoreForTesting } = await import('../../lib/objectStore')
const { MAX_ATTEMPTS, RETRY_BACKOFF_MS } = await import('../../lib/retry')

const SOURCE_URL = 'https://imgen.example/generated.png'

let store: InstanceType<typeof InMemoryObjectStore>
let restoreFetch: () => void

beforeEach(async () => {
  store = new InMemoryObjectStore()
  setObjectStoreForTesting(store)
  restoreFetch = forbidGlobalFetch()
  await db.delete(schema.tasks)
})

afterEach(() => {
  setUpstreamFetchForTesting()
  setObjectStoreForTesting()
  restoreFetch()
  mock.restore()
})

afterAll(async () => {
  await closeDb()
})

async function readTask(id: string) {
  const [row] = await db
    .select({
      status: schema.tasks.status,
      attempt: schema.tasks.attempt_count,
      next: schema.tasks.next_retry_at,
      errorType: schema.tasks.error_type,
      errorMessage: schema.tasks.error_message,
      completedAt: schema.tasks.completed_at,
      invocations: schema.tasks.upstream_invocation_count,
      archivePayload: schema.task_payloads.archive_payload,
      archiveRetryStartedAt: schema.tasks.archive_retry_started_at,
    })
    .from(schema.tasks)
    .leftJoin(schema.task_payloads, eq(schema.task_payloads.task_id, schema.tasks.id))
    .where(eq(schema.tasks.id, id))
  return row
}

async function insertQueuedTask(id: string, attemptCount = 0): Promise<void> {
  await insertTestTasks(db, {
    id,
    provider: 'openai-compat',
    model: 'test-model',
    status: 'queued',
    request_payload: { prompt: id },
    submitted_at: 1,
    attempt_count: attemptCount,
  })
}

describe('archive source image fetch', () => {
  beforeEach(() => {
    setUpstreamFetchForTesting(upstreamReturning({ data: [{ url: SOURCE_URL }] }))
    restoreFetch()
    restoreFetch = stubGlobalFetch(() => new Response('forbidden', { status: 403 }))
  })

  it('回源取图 403 时退回 queued 并推进 attempt', async () => {
    await insertQueuedTask('archive-403')

    await runTask('archive-403')

    const row = await readTask('archive-403')
    expect(row).toMatchObject({ status: 'queued', attempt: 1, errorType: null })
    expect(row?.completedAt).toBeNull()
    expect(row?.next).toBeGreaterThanOrEqual(Date.now() + RETRY_BACKOFF_MS[0]! - 5_000)
    // 重试会再打一次上游，本次尝试的记账照旧落在 dispatch 上。
    expect(row?.invocations).toBe(1)
    expect(store.objects.size).toBe(0)
  })

  it('重试预算耗尽后落终态 object_storage_error', async () => {
    await insertQueuedTask('archive-403-exhausted', MAX_ATTEMPTS - 1)

    await runTask('archive-403-exhausted')

    const row = await readTask('archive-403-exhausted')
    expect(row).toMatchObject({ status: 'failed', errorType: 'object_storage_error' })
    expect(row?.errorMessage).toContain('source image HTTP 403')
    expect(row?.completedAt).not.toBeNull()
  })
})

describe('object store write failure', () => {
  it('R2 写入失败仍是终态失败，不进重试预算', async () => {
    setUpstreamFetchForTesting(upstreamReturning({ data: [{ b64_json: 'AAAA' }] }))
    store.writeFailuresRemaining = 10
    await insertQueuedTask('archive-write-fail')

    await runTask('archive-write-fail')

    const row = await readTask('archive-write-fail')
    expect(row).toMatchObject({
      status: 'failed',
      errorType: 'object_storage_error',
      attempt: 0,
    })
    expect(row?.errorMessage).toContain('Object storage write failed')
  })
})

describe('durable archive retry budget', () => {
  it('stops an hour-old save retry without another upstream call and keeps its checkpoint', async () => {
    const checkpoint = { archive_store: 'durable', data: [{ object: 'expired/out/0' }] }
    await insertTestTasks(db, {
      id: 'archive-expired',
      provider: 'openai-compat',
      model: 'test-model',
      status: 'queued',
      request_payload: { prompt: 'already generated' },
      archive_payload: checkpoint,
      archive_retry_started_at: Date.now() - 61 * 60_000,
      submitted_at: Date.now() - 62 * 60_000,
    })

    await runTask('archive-expired')

    const row = await readTask('archive-expired')
    expect(row).toMatchObject({
      status: 'failed',
      errorType: 'object_storage_error',
      attempt: 0,
      invocations: 0,
      archivePayload: checkpoint,
    })
    expect(row?.errorMessage).toContain('超过 1 小时')
    expect(row?.completedAt).not.toBeNull()
  })

  it('fails fast as storage_quota_exceeded (user side, not a storage fault) on deterministic media_quota_exceeded instead of retrying for an hour', async () => {
    const sharp = (await import('sharp')).default
    const png = new Uint8Array(
      await sharp({ create: { width: 8, height: 8, channels: 3, background: '#112233' } })
        .png()
        .toBuffer(),
    )
    const durable = Object.assign(new InMemoryObjectStore(), {
      sign: () => 'https://durable.test/object',
    })
    setDurableMediaStoreForTesting(durable)
    const userId = 'quota-full-user'
    try {
      await db
        .insert(schema.users)
        .values({
          id: userId,
          username: 'quota-full@example.com',
          password_hash: 'hash',
          status: 'active',
          created_at: 1,
          updated_at: 1,
        })
        .onConflictDoNothing()
      const { config } = await import('../../config')
      const quotaLimit = config.operator.quotas['sync:user-media-bytes']
      await db
        .insert(schema.media_objects)
        .values({
          id: 'existing-full-media',
          user_id: userId,
          sha256: 'full-hash',
          bytes: quotaLimit,
          content_type: 'image/png',
          status: 'ready',
          reserved_bytes: quotaLimit,
          staging_key: `staging/${userId}/full`,
          object_key: `objects/${userId}/existing-full-media/u1/original`,
          preview_key: `objects/${userId}/existing-full-media/u1/preview.webp`,
          expires_at: Date.now() + 60_000,
          created_at: 1,
          updated_at: 1,
        })
        .onConflictDoNothing()
      const checkpoint = {
        archive_store: 'durable',
        data: [{ object: 'archive-quota-full/out/0', mime: 'image/png' }],
      }
      await durable.write('archive-quota-full/out/0', png, 'image/png')
      await insertTestTasks(db, {
        id: 'archive-quota-full',
        user_id: userId,
        provider: 'openai-compat',
        model: 'test-model',
        status: 'queued',
        request_payload: { prompt: 'already generated' },
        archive_payload: checkpoint,
        submitted_at: Date.now() - 10_000,
      })

      await runTask('archive-quota-full')

      const row = await readTask('archive-quota-full')
      expect(row).toMatchObject({
        status: 'failed',
        errorType: 'storage_quota_exceeded',
        attempt: 0,
        invocations: 0,
        archivePayload: checkpoint,
      })
      expect(row?.errorMessage).toContain('云端存储空间已满')
      expect(row?.completedAt).not.toBeNull()
    } finally {
      setDurableMediaStoreForTesting()
      await db.delete(schema.tasks)
      await db.delete(schema.media_objects)
      await db.delete(schema.users)
    }
  })

  it('fails fast with a Chinese fallback on 422 invalid image and keeps retrying transient archive errors', async () => {
    const durable = Object.assign(new InMemoryObjectStore(), {
      sign: () => 'https://durable.test/object',
    })
    setDurableMediaStoreForTesting(durable)
    const userId = 'archive-422-user'
    try {
      await db
        .insert(schema.users)
        .values({
          id: userId,
          username: 'archive-422@example.com',
          password_hash: 'hash',
          status: 'active',
          created_at: 1,
          updated_at: 1,
        })
        .onConflictDoNothing()

      // 422 损坏图片字节：直接终态失败并给出中文兜底文案。
      const badCheckpoint = {
        archive_store: 'durable',
        data: [{ object: 'archive-422-bad/out/0', mime: 'image/png' }],
      }
      await durable.write('archive-422-bad/out/0', new Uint8Array([1, 2, 3, 4]), 'image/png')
      await insertTestTasks(db, {
        id: 'archive-422-bad',
        user_id: userId,
        provider: 'openai-compat',
        model: 'test-model',
        status: 'queued',
        request_payload: { prompt: 'corrupt png' },
        archive_payload: badCheckpoint,
        submitted_at: Date.now() - 10_000,
      })
      await runTask('archive-422-bad')
      const badRow = await readTask('archive-422-bad')
      expect(badRow).toMatchObject({
        status: 'failed',
        errorType: 'object_storage_error',
        archivePayload: badCheckpoint,
      })
      expect(badRow?.errorMessage).toBe('生成结果校验失败，无法保存到云端。')

      // 瞬态对象读取失败（非 413/422 MediaError）：继续走 requeueArchive 重试。
      const transientCheckpoint = {
        archive_store: 'durable',
        data: [{ object: 'archive-transient/out/0', mime: 'image/png' }],
      }
      await durable.write('archive-transient/out/0', new Uint8Array([1, 2, 3, 4]), 'image/png')
      durable.open = () => Promise.reject(new Error('transient r2 timeout'))
      await insertTestTasks(db, {
        id: 'archive-transient',
        user_id: userId,
        provider: 'openai-compat',
        model: 'test-model',
        status: 'queued',
        request_payload: { prompt: 'transient' },
        archive_payload: transientCheckpoint,
        submitted_at: Date.now() - 10_000,
      })
      await runTask('archive-transient')
      const transientRow = await readTask('archive-transient')
      expect(transientRow?.status).toBe('queued')
      expect(transientRow?.completedAt).toBeNull()
      expect(transientRow?.next).toBeGreaterThan(Date.now())
    } finally {
      setDurableMediaStoreForTesting()
      await db.delete(schema.tasks)
      await db.delete(schema.media_objects)
      await db.delete(schema.users)
    }
  })
})

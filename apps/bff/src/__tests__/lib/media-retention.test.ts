import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { insertTestTasks, resetTestDatabase } from '@image-playground/db/testing'
import { eq } from 'drizzle-orm'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'

const TEST_DB = await resetTestDatabase('bff_media_retention')
const tempDir = await mkdtemp(join(tmpdir(), 'media-retention-'))
const operatorConfigPath = join(tempDir, 'operator.json')
await writeFile(
  operatorConfigPath,
  JSON.stringify({ capabilities: { 'accounts:login': true, 'accounts:sync': true } }),
)

process.env.PORT = '0'
process.env.CORS_ALLOWED_ORIGINS = 'https://app.example.com'
process.env.DATABASE_URL = TEST_DB
process.env.OPERATOR_CONFIG_FILE = operatorConfigPath
process.env.UPSTREAM_BASE_URL = 'http://gateway.test'
process.env.UPSTREAM_API_KEY = 'fixture-key'

const { close: closeDb, db, schema } = await import('../../db/client')
const { config } = await import('../../config')
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')
const { setObjectStoreForTesting } = await import('../../lib/objectStore')
const { mediaUsage } = await import('../../lib/projectMedia')
const { purgeExpiredRecycledProjects, resetRecycledProjectPurgeCursorForTesting } = await import(
  '../../lib/maintenance'
)
const { mediaRetentionSettings, resetMediaRetentionStateForTesting, runMediaRetention } =
  await import('../../lib/mediaRetention')

class DurableTestStore extends InMemoryObjectStore {
  sign(key: string, method: 'GET' | 'PUT'): string {
    return `https://durable.example.test/${method.toLowerCase()}/${key}`
  }
}

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 7, 9)
const USER = 'retention-user'
const ENFORCE = { cleanup: true, expire: true, retentionDays: 30 } as const
const CLEANUP_ONLY = { cleanup: true, expire: false, retentionDays: 30 } as const
const DRY_RUN = { cleanup: false, expire: false, retentionDays: 30 } as const

let store: DurableTestStore
let objectStorage: InMemoryObjectStore

async function createUser(id: string, favoritesSyncedAt: number | null = NOW - 30 * DAY) {
  await db.insert(schema.users).values({
    id,
    username: id,
    password_hash: 'fixture-hash',
    status: 'active',
    created_at: NOW - 400 * DAY,
    updated_at: NOW - 400 * DAY,
    favorites_synced_at: favoritesSyncedAt,
  })
}

/** 一张就绪的持久媒体：原图 + 预览两个对象，配额按两者之和预留。 */
async function seedMedia(
  id: string,
  options: { userId?: string; updatedAt?: number; contentType?: string } = {},
) {
  const userId = options.userId ?? USER
  const prefix = `objects/${userId}/${id}/u1`
  await store.write(`${prefix}/original`, new Uint8Array(1000), 'image/png')
  await store.write(`${prefix}/preview.webp`, new Uint8Array(100), 'image/webp')
  const at = options.updatedAt ?? NOW - 60 * DAY
  await db.insert(schema.media_objects).values({
    id,
    user_id: userId,
    sha256: `sha-${id}`,
    bytes: 1000,
    content_type: options.contentType ?? 'image/png',
    status: 'ready',
    reserved_bytes: 1100,
    staging_key: `staging/${userId}/${id}`,
    object_key: `${prefix}/original`,
    preview_key: `${prefix}/preview.webp`,
    preview_bytes: 100,
    expires_at: at,
    created_at: at,
    updated_at: at,
  })
}

async function seedGeneration(
  id: string,
  options: {
    createdAt: number
    favoritedAt?: number
    outputs?: string[]
    inputs?: string[]
    deletedAt?: number
    source?: Record<string, unknown>
    userId?: string
  },
) {
  const userId = options.userId ?? USER
  await db.insert(schema.generation_records).values({
    id,
    user_id: userId,
    provider: 'openai-compat',
    model: 'gpt-image-2',
    status: 'completed',
    archive_status: 'ready',
    prompt: 'fixture',
    created_at: options.createdAt,
    completed_at: options.createdAt + 1000,
    revision: 1n,
    ...(options.deletedAt ? { deleted_at: options.deletedAt } : {}),
    ...(options.favoritedAt ? { favorited_at: options.favoritedAt } : {}),
    ...(options.source ? { source: options.source as never } : {}),
  })
  const links = [
    ...(options.outputs ?? []).map((mediaId, position) => ({
      role: 'output' as const,
      position,
      mediaId,
    })),
    ...(options.inputs ?? []).map((mediaId, position) => ({
      role: 'input' as const,
      position,
      mediaId,
    })),
  ]
  if (!links.length) return
  await db.insert(schema.generation_images).values(
    links.map((link) => ({
      generation_id: id,
      role: link.role,
      position: link.position,
      media_id: link.mediaId,
    })),
  )
  await db.insert(schema.media_references).values(
    [...new Set(links.map((link) => link.mediaId))].map((mediaId) => ({
      user_id: userId,
      media_id: mediaId,
      owner_kind: 'generation' as const,
      owner_id: id,
      created_at: options.createdAt,
    })),
  )
}

async function reference(
  mediaId: string,
  ownerKind: 'project' | 'asset' | 'conversation',
  ownerId: string,
) {
  await db.insert(schema.media_references).values({
    user_id: USER,
    media_id: mediaId,
    owner_kind: ownerKind,
    owner_id: ownerId,
    created_at: NOW,
  })
}

const generationIds = async () =>
  (await db.select({ id: schema.generation_records.id }).from(schema.generation_records))
    .map((row) => row.id)
    .sort()
const mediaIds = async () =>
  (await db.select({ id: schema.media_objects.id }).from(schema.media_objects))
    .map((row) => row.id)
    .sort()
const objectKeys = () => [...store.objects.keys()].sort()
const usage = () => db.transaction((tx) => mediaUsage(tx, USER, NOW))

beforeEach(async () => {
  store = new DurableTestStore()
  objectStorage = new InMemoryObjectStore()
  setDurableMediaStoreForTesting(store)
  setObjectStoreForTesting(objectStorage)
  resetMediaRetentionStateForTesting()
  resetRecycledProjectPurgeCursorForTesting()
  await db.delete(schema.media_references)
  await db.delete(schema.generation_records)
  await db.delete(schema.media_objects)
  await db.delete(schema.tasks)
  await db.delete(schema.canvas_projects)
  await db.delete(schema.agent_conversations)
  await db.delete(schema.users)
  await createUser(USER)
})

afterEach(() => {
  setDurableMediaStoreForTesting()
  setObjectStoreForTesting()
})

afterAll(async () => {
  await closeDb()
  await rm(tempDir, { recursive: true, force: true })
})

describe('media retention (#440)', () => {
  it('defaults to dry-run with a 30-day window', () => {
    expect(mediaRetentionSettings()).toEqual(DRY_RUN)
  })

  it('deletes an expired generation with its original and preview and releases the quota', async () => {
    await seedMedia('m-old')
    await seedGeneration('g-old', { createdAt: NOW - 31 * DAY, outputs: ['m-old'] })
    expect(await usage()).toBe(1100)

    const report = await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(report.expiredGenerations).toMatchObject({ removed: 1 })
    expect(report.media).toMatchObject({ removed: 1, bytes: 1100 })
    expect(await generationIds()).toEqual([])
    expect(await mediaIds()).toEqual([])
    expect(objectKeys()).toEqual([])
    expect(await usage()).toBe(0)
  })

  it('keeps generations inside the retention window, exactly at the boundary it expires', async () => {
    await seedMedia('m-edge')
    await seedMedia('m-fresh')
    await seedGeneration('g-edge', { createdAt: NOW - 30 * DAY, outputs: ['m-edge'] })
    await seedGeneration('g-fresh', { createdAt: NOW - 30 * DAY + 1, outputs: ['m-fresh'] })

    await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(await generationIds()).toEqual(['g-fresh'])
    expect(await mediaIds()).toEqual(['m-fresh'])
  })

  it('never touches images saved as assets or used in a canvas or a chat', async () => {
    for (const id of ['m-asset', 'm-project', 'm-chat', 'm-cover', 'm-doc']) await seedMedia(id)
    await seedGeneration('g-asset', { createdAt: NOW - 90 * DAY, outputs: ['m-asset'] })
    await seedGeneration('g-project', { createdAt: NOW - 90 * DAY, outputs: ['m-project'] })
    await seedGeneration('g-chat', { createdAt: NOW - 90 * DAY, outputs: ['m-chat'] })
    await seedGeneration('g-cover', { createdAt: NOW - 90 * DAY, outputs: ['m-cover'] })
    await seedGeneration('g-doc', { createdAt: NOW - 90 * DAY, outputs: ['m-doc'] })
    await reference('m-asset', 'asset', 'asset-1')
    await reference('m-project', 'project', 'project-1')
    await reference('m-chat', 'conversation', 'conversation-1')
    // 画布封面与文档正文里提到它，即便没有引用行也算画布在用。
    await db.insert(schema.canvas_projects).values({
      id: 'canvas-1',
      user_id: USER,
      name: 'canvas',
      revision: 1,
      document: { elements: [{ type: 'image', mediaId: 'm-doc' }] } as never,
      element_count: 1,
      cover_media_id: 'm-cover',
      receipts: [],
      created_at: NOW,
      updated_at: NOW,
    })

    const report = await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(report.expiredGenerations.removed).toBe(0)
    expect(report.expiredGenerations.protected).toBe(5)
    expect(await generationIds()).toEqual(['g-asset', 'g-chat', 'g-cover', 'g-doc', 'g-project'])
    expect(await mediaIds()).toEqual(['m-asset', 'm-chat', 'm-cover', 'm-doc', 'm-project'])
    expect(objectKeys()).toHaveLength(10)
  })

  it('keeps generations whose conversation, task or owner activity is still live', async () => {
    for (const id of ['m-conv', 'm-task']) await seedMedia(id)
    await db.insert(schema.agent_conversations).values({
      id: 'conv-live',
      user_id: USER,
      title: 'chat',
      created_at: NOW - 90 * DAY,
      updated_at: NOW - 90 * DAY,
    })
    await seedGeneration('g-conv', {
      createdAt: NOW - 90 * DAY,
      outputs: ['m-conv'],
      source: { kind: 'agent', conversationId: 'conv-live', turnId: 't', projectId: null },
    })
    await seedGeneration('g-task', { createdAt: NOW - 90 * DAY, outputs: ['m-task'] })
    await insertTestTasks(db, {
      id: 'g-task',
      user_id: USER,
      provider: 'openai-compat',
      model: 'gpt-image-2',
      status: 'completed',
      request_payload: { prompt: 'kept for reconciliation' },
      submitted_at: NOW - 90 * DAY,
      completed_at: NOW - 89 * DAY,
    })
    await runMediaRetention({ now: NOW, settings: ENFORCE })
    expect(await generationIds()).toEqual(['g-conv', 'g-task'])

    // 用户有进行中的任务：请求里可能正拿着旧图当参考，这一轮整个跳过。
    await seedMedia('m-busy')
    await seedGeneration('g-busy', { createdAt: NOW - 90 * DAY, outputs: ['m-busy'] })
    await insertTestTasks(db, {
      id: 'running-task',
      user_id: USER,
      provider: 'openai-compat',
      model: 'gpt-image-2',
      status: 'queued',
      request_payload: { prompt: 'reusing m-busy' },
      submitted_at: NOW,
    })
    resetMediaRetentionStateForTesting()
    await runMediaRetention({ now: NOW, settings: ENFORCE })
    expect(await generationIds()).toEqual(['g-busy', 'g-conv', 'g-task'])
    expect(await mediaIds()).toEqual(['m-busy', 'm-conv', 'm-task'])
  })

  it('keeps generated videos and video media out of retention', async () => {
    await seedMedia('m-video', { contentType: 'video/mp4' })
    await seedMedia('m-orphan-video', { contentType: 'video/mp4' })
    await seedGeneration('g-video', { createdAt: NOW - 90 * DAY, outputs: ['m-video'] })

    await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(await generationIds()).toEqual(['g-video'])
    expect(await mediaIds()).toEqual(['m-orphan-video', 'm-video'])
  })

  it('keeps an input still used by a newer generation while retiring the old record', async () => {
    await seedMedia('m-shared-input')
    await seedMedia('m-old-output')
    await seedMedia('m-new-output')
    await seedGeneration('g-old', {
      createdAt: NOW - 40 * DAY,
      outputs: ['m-old-output'],
      inputs: ['m-shared-input'],
    })
    await seedGeneration('g-new', {
      createdAt: NOW - 2 * DAY,
      outputs: ['m-new-output'],
      inputs: ['m-shared-input'],
    })

    await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(await generationIds()).toEqual(['g-new'])
    expect(await mediaIds()).toEqual(['m-new-output', 'm-shared-input'])
  })

  it('dry-run counts what would go and changes nothing', async () => {
    await seedMedia('m-old')
    await seedMedia('m-orphan')
    await seedGeneration('g-old', { createdAt: NOW - 31 * DAY, outputs: ['m-old'] })
    await store.write('objects/retention-user/ghost/u1/original', new Uint8Array(50), 'image/png')
    store.modifiedAt.set('objects/retention-user/ghost/u1/original', NOW - 3 * DAY)
    const before = objectKeys()

    const report = await runMediaRetention({ now: NOW, settings: DRY_RUN })

    expect(report).toMatchObject({ cleanup: 'dry-run', expiry: 'dry-run' })
    expect(report.expiredGenerations).toMatchObject({ eligible: 1, removed: 0 })
    expect(report.media).toMatchObject({ eligible: 2, removed: 0, bytes: 0, eligibleBytes: 2200 })
    expect(report.storage).toMatchObject({ scanned: true, objects: 1, bytes: 50, removed: 0 })
    expect(await generationIds()).toEqual(['g-old'])
    expect(await mediaIds()).toEqual(['m-old', 'm-orphan'])
    expect(objectKeys()).toEqual(before)
  })

  it('dry-run counts an image shared by several expiring records once, like enforcement frees it', async () => {
    for (const id of ['m-shared', 'm-a', 'm-b']) await seedMedia(id)
    await seedGeneration('g-a', {
      createdAt: NOW - 40 * DAY,
      outputs: ['m-a'],
      inputs: ['m-shared'],
    })
    await seedGeneration('g-b', {
      createdAt: NOW - 39 * DAY,
      outputs: ['m-b'],
      inputs: ['m-shared'],
    })

    const dry = await runMediaRetention({ now: NOW, settings: DRY_RUN })
    expect(dry.media).toMatchObject({ eligible: 3, bytes: 0, eligibleBytes: 3300 })

    resetMediaRetentionStateForTesting()
    const real = await runMediaRetention({ now: NOW, settings: ENFORCE })
    expect(real.media).toMatchObject({ removed: 3, bytes: 3300 })
    expect(await mediaIds()).toEqual([])
  })

  it('reclaims works the user deleted more than a day ago, regardless of age', async () => {
    await seedMedia('m-deleted')
    await seedMedia('m-just-deleted')
    await seedGeneration('g-deleted', {
      createdAt: NOW - 3 * DAY,
      deletedAt: NOW - 2 * DAY,
      outputs: ['m-deleted'],
    })
    await seedGeneration('g-just-deleted', {
      createdAt: NOW - 3 * DAY,
      deletedAt: NOW - 60 * 60 * 1000,
      outputs: ['m-just-deleted'],
    })

    await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(await generationIds()).toEqual(['g-just-deleted'])
    expect(await mediaIds()).toEqual(['m-just-deleted'])
  })

  it('never expires a favorite, but still cleans one the user deleted', async () => {
    await seedMedia('m-kept')
    await seedMedia('m-deleted')
    const favorite = { createdAt: NOW - 90 * DAY, favoritedAt: NOW - 80 * DAY }
    await seedGeneration('g-kept', { ...favorite, outputs: ['m-kept'] })
    await seedGeneration('g-deleted', {
      ...favorite,
      deletedAt: NOW - 2 * DAY,
      outputs: ['m-deleted'],
    })

    await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(await generationIds()).toEqual(['g-kept'])
    expect(await mediaIds()).toEqual(['m-kept'])
  })

  it('waits a full window after an account uploads its old favorites', async () => {
    for (const [id, syncedAt] of [
      ['never-synced', null],
      ['just-synced', NOW - 30 * DAY + 1],
    ] as const) {
      await createUser(id, syncedAt)
      await seedMedia(`m-${id}`, { userId: id })
      await seedGeneration(`g-${id}`, {
        userId: id,
        createdAt: NOW - 90 * DAY,
        outputs: [`m-${id}`],
      })
    }

    const report = await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(report.expiredGenerations).toMatchObject({ scanned: 0, removed: 0 })
    expect(await generationIds()).toEqual(['g-just-synced', 'g-never-synced'])
  })

  it('starts expiring only on the configured Beijing date', () => {
    const operator = (start: number) => ({
      ...config.operator,
      capabilities: {
        ...config.operator.capabilities,
        'sync:media-cleanup': true,
        'sync:media-retention': true,
      },
      quotas: { ...config.operator.quotas, 'sync:generation-retention-start': start },
    })
    const midnight = Date.parse('2027-01-22T00:00:00+08:00')
    expect(mediaRetentionSettings(operator(20270122), midnight - 1)).toMatchObject({
      cleanup: true,
      expire: false,
    })
    expect(mediaRetentionSettings(operator(20270122), midnight).expire).toBe(true)
    expect(mediaRetentionSettings(operator(0), midnight).expire).toBe(false)
  })

  it('cleanup alone removes deleted works but only counts expired ones', async () => {
    await seedMedia('m-deleted')
    await seedMedia('m-expired')
    await seedMedia('m-idle')
    await seedGeneration('g-deleted', {
      createdAt: NOW - 60 * DAY,
      deletedAt: NOW - 2 * DAY,
      outputs: ['m-deleted'],
    })
    await seedGeneration('g-expired', { createdAt: NOW - 60 * DAY, outputs: ['m-expired'] })

    const report = await runMediaRetention({ now: NOW, settings: CLEANUP_ONLY })

    expect(report).toMatchObject({
      cleanup: 'enforce',
      expiry: 'dry-run',
      deletedGenerations: { removed: 1 },
      expiredGenerations: { eligible: 1, removed: 0 },
      media: { bytes: 2200, eligibleBytes: 1100 },
    })
    expect(await generationIds()).toEqual(['g-expired'])
    expect(await mediaIds()).toEqual(['m-expired'])
  })

  it('reclaims a single deleted output of a live work and frees its quota', async () => {
    await seedMedia('m-keep')
    await seedMedia('m-drop')
    await seedGeneration('g-live', { createdAt: NOW - 3 * DAY, outputs: ['m-keep', 'm-drop'] })
    await db
      .update(schema.generation_images)
      .set({ deleted_at: NOW - 2 * DAY })
      .where(eq(schema.generation_images.media_id, 'm-drop'))
    expect(await usage()).toBe(2200)

    const report = await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(report.deletedOutputs.removed).toBe(1)
    expect(await generationIds()).toEqual(['g-live'])
    expect(await mediaIds()).toEqual(['m-keep'])
    expect(await usage()).toBe(1100)
  })

  it('deletes idle unreferenced media but not fresh uploads or canvas-held ones', async () => {
    await seedMedia('m-idle')
    await seedMedia('m-fresh-upload', { updatedAt: NOW - 60 * 60 * 1000 })
    await seedMedia('m-in-doc')
    await db.insert(schema.canvas_projects).values({
      id: 'canvas-2',
      user_id: USER,
      name: 'canvas',
      revision: 1,
      document: { elements: [{ type: 'image', mediaId: 'm-in-doc' }] } as never,
      element_count: 1,
      receipts: [],
      created_at: NOW,
      updated_at: NOW,
    })

    await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(await mediaIds()).toEqual(['m-fresh-upload', 'm-in-doc'])
  })

  it('removes storage left behind under live users only after the grace period', async () => {
    await seedMedia('m-live')
    await createUser('other-user')
    const old = NOW - 3 * DAY
    const put = async (key: string, at: number) => {
      await store.write(key, new Uint8Array(10), 'image/png')
      store.modifiedAt.set(key, at)
    }
    await put('objects/retention-user/ghost/u1/original', old)
    await put('objects/retention-user/ghost-new/u1/original', NOW - 60 * 1000)
    await put('objects/retention-user/m-live/stale-upload/original', old)
    await put('objects/gone-user/ghost/u1/original', old)
    await put('staging/retention-user/stray', old)
    await put('staging/retention-user/m-live', old)
    await put('staging/retention-user/m-pending-active', old)
    await put('staging/retention-user/m-pending-expired', old)
    await db
      .update(schema.media_objects)
      .set({ staging_key: 'staging/retention-user/m-live' })
      .where(eq(schema.media_objects.id, 'm-live'))
    await db.insert(schema.media_objects).values([
      {
        id: 'm-pending-active',
        user_id: USER,
        sha256: 'hash-pending-active',
        bytes: 10,
        content_type: 'image/png',
        status: 'pending',
        reserved_bytes: 10,
        staging_key: 'staging/retention-user/m-pending-active',
        expires_at: NOW + 10 * 60 * 1000,
        created_at: old,
        updated_at: old,
      },
      {
        id: 'm-pending-expired',
        user_id: USER,
        sha256: 'hash-pending-expired',
        bytes: 10,
        content_type: 'image/png',
        status: 'pending',
        reserved_bytes: 10,
        staging_key: 'staging/retention-user/m-pending-expired',
        expires_at: old,
        created_at: old,
        updated_at: old,
      },
    ])
    // m-live 自己的原图、预览没有修改时间（未知），也不能删。
    await db
      .update(schema.media_objects)
      .set({ updated_at: NOW })
      .where(eq(schema.media_objects.id, 'm-live'))

    const report = await runMediaRetention({ now: NOW, settings: ENFORCE })

    expect(report.storage).toMatchObject({ scanned: true, objects: 4, removed: 4 })
    expect(objectKeys()).toEqual([
      'objects/gone-user/ghost/u1/original',
      'objects/retention-user/ghost-new/u1/original',
      'objects/retention-user/m-live/u1/original',
      'objects/retention-user/m-live/u1/preview.webp',
      'staging/retention-user/m-pending-active',
      'staging/retention-user/m-pending-expired',
    ])
  })

  it('is idempotent and expires nothing when the retention window is 0', async () => {
    await seedMedia('m-old')
    await seedGeneration('g-old', { createdAt: NOW - 31 * DAY, outputs: ['m-old'] })
    expect(
      await runMediaRetention({ now: NOW, settings: { ...ENFORCE, retentionDays: 0 } }),
    ).toMatchObject({ expiry: 'off', expiredGenerations: { scanned: 0 } })
    expect(await generationIds()).toEqual(['g-old'])

    await runMediaRetention({ now: NOW, settings: ENFORCE })
    resetMediaRetentionStateForTesting()
    const again = await runMediaRetention({ now: NOW, settings: ENFORCE })
    expect(again.expiredGenerations.removed + again.media.removed + again.storage.removed).toBe(0)
    expect(await generationIds()).toEqual([])
  })

  it('rotates past protected records so they do not starve later ones', async () => {
    for (const id of ['m-p1', 'm-p2', 'm-free']) await seedMedia(id)
    await seedGeneration('g-p1', { createdAt: NOW - 50 * DAY, outputs: ['m-p1'] })
    await seedGeneration('g-p2', { createdAt: NOW - 49 * DAY, outputs: ['m-p2'] })
    await seedGeneration('g-free', { createdAt: NOW - 48 * DAY, outputs: ['m-free'] })
    await reference('m-p1', 'asset', 'a1')
    await reference('m-p2', 'asset', 'a2')
    const settings = ENFORCE
    const limits = { generations: 2 }
    await runMediaRetention({ now: NOW, settings, limits })
    expect(await generationIds()).toEqual(['g-free', 'g-p1', 'g-p2'])
    await runMediaRetention({ now: NOW, settings, limits })
    expect(await generationIds()).toEqual(['g-p1', 'g-p2'])
  })

  it('purges expired recycled projects and lets media retention reclaim their media and quota', async () => {
    await seedMedia('m-expired-proj')
    await seedMedia('m-unexpired-proj')
    await seedMedia('m-unexpired-conv-gen')
    await seedMedia('m-unexpired-conv-prod')
    await db.insert(schema.agent_conversations).values([
      {
        id: 'conv-expired',
        user_id: USER,
        title: 'expired project chat',
        created_at: NOW - 40 * DAY,
        updated_at: NOW - 40 * DAY,
        deleted_at: NOW - 35 * DAY,
      },
      {
        id: 'conv-unexpired',
        user_id: USER,
        title: 'recycled project chat',
        production: { ref: 'm-unexpired-conv-prod' } as never,
        created_at: NOW - 40 * DAY,
        updated_at: NOW - 40 * DAY,
        deleted_at: NOW - 5 * DAY,
      },
    ])
    await seedGeneration('g-unexpired-conv', {
      createdAt: NOW - 35 * DAY,
      outputs: ['m-unexpired-conv-gen'],
      source: { kind: 'agent', conversationId: 'conv-unexpired' },
    })
    await db.insert(schema.canvas_projects).values([
      {
        id: 'proj-expired',
        user_id: USER,
        name: 'expired',
        revision: 1,
        document: { elements: [{ type: 'image', mediaId: 'm-expired-proj' }] } as never,
        element_count: 1,
        cover_media_id: 'm-expired-proj',
        conversation_id: 'conv-expired',
        receipts: [],
        created_at: NOW - 40 * DAY,
        updated_at: NOW - 35 * DAY,
        deleted_at: NOW - 35 * DAY,
        restore_until: NOW - 5 * DAY,
      },
      {
        id: 'proj-unexpired',
        user_id: USER,
        name: 'still-restorable',
        revision: 1,
        document: { elements: [{ type: 'image', mediaId: 'm-unexpired-proj' }] } as never,
        element_count: 1,
        cover_media_id: 'm-unexpired-proj',
        conversation_id: 'conv-unexpired',
        receipts: [],
        created_at: NOW - 10 * DAY,
        updated_at: NOW - 5 * DAY,
        deleted_at: NOW - 5 * DAY,
        restore_until: NOW + 25 * DAY,
      },
    ])
    await reference('m-expired-proj', 'project', 'proj-expired')
    await reference('m-expired-proj', 'conversation', 'conv-expired')
    await reference('m-unexpired-proj', 'project', 'proj-unexpired')
    await objectStorage.write(
      'agent/conv-expired/model-history.json',
      new Uint8Array([1]),
      'application/json',
    )
    await objectStorage.write(
      'agent/conv-unexpired/model-history.json',
      new Uint8Array([2]),
      'application/json',
    )

    expect(await purgeExpiredRecycledProjects(NOW)).toBe(1)
    expect(
      (await db.select({ id: schema.canvas_projects.id }).from(schema.canvas_projects)).map(
        (r) => r.id,
      ),
    ).toEqual(['proj-unexpired'])
    expect(
      (await db.select({ id: schema.agent_conversations.id }).from(schema.agent_conversations)).map(
        (r) => r.id,
      ),
    ).toEqual(['conv-unexpired'])
    expect(objectStorage.objects.has('agent/conv-expired/model-history.json')).toBe(false)
    expect(objectStorage.objects.has('agent/conv-unexpired/model-history.json')).toBe(true)

    await runMediaRetention({ now: NOW, settings: ENFORCE })
    expect(await generationIds()).toEqual(['g-unexpired-conv'])
    expect(await mediaIds()).toEqual([
      'm-unexpired-conv-gen',
      'm-unexpired-conv-prod',
      'm-unexpired-proj',
    ])
    expect(await usage()).toBe(3300)
  })

  it('does not let soft-deleted standalone conversations permanently block media retention', async () => {
    await seedMedia('m-deleted-conv')
    await seedMedia('m-deleted-conv-draft')
    await db.insert(schema.agent_conversations).values({
      id: 'conv-soft-deleted',
      user_id: USER,
      title: 'deleted chat',
      production: { ref: 'm-deleted-conv' } as never,
      created_at: NOW - 40 * DAY,
      updated_at: NOW - 35 * DAY,
      deleted_at: NOW - 35 * DAY,
    })
    await db.insert(schema.agent_generation_drafts).values({
      id: 'draft-soft-deleted',
      conversation_id: 'conv-soft-deleted',
      turn_id: 'turn-soft-deleted',
      tool_call_id: 'call-soft-deleted',
      tool_name: 'generateImage',
      media: 'image',
      provider: 'openai-compat',
      model: 'test-model',
      prompt: 'test',
      request: { prompt: 'test' } as never,
      submission: { ref: 'm-deleted-conv-draft' } as never,
      created_at: NOW - 35 * DAY,
    })
    await seedGeneration('g-from-deleted-conv', {
      createdAt: NOW - 35 * DAY,
      outputs: ['m-deleted-conv'],
      source: { kind: 'agent', conversationId: 'conv-soft-deleted' },
    })

    const report = await runMediaRetention({ now: NOW, settings: ENFORCE })
    expect(report.expiredGenerations.removed).toBe(1)
    expect(await generationIds()).toEqual([])
    expect(await mediaIds()).toEqual([])
    expect(await usage()).toBe(0)
  })
  describe('recycled project purge guards', () => {
    async function seedConversation(id: string, deletedAt: number | null = NOW - 35 * DAY) {
      await db.insert(schema.agent_conversations).values({
        id,
        user_id: USER,
        title: id,
        created_at: NOW - 40 * DAY,
        updated_at: NOW - 35 * DAY,
        ...(deletedAt === null ? {} : { deleted_at: deletedAt }),
      })
    }

    async function seedExpiredProject(
      id: string,
      options: { conversationId?: string; restoreUntil?: number } = {},
    ) {
      await db.insert(schema.canvas_projects).values({
        id,
        user_id: USER,
        name: id,
        revision: 1,
        document: { elements: [] } as never,
        element_count: 0,
        ...(options.conversationId ? { conversation_id: options.conversationId } : {}),
        receipts: [],
        created_at: NOW - 40 * DAY,
        updated_at: NOW - 35 * DAY,
        deleted_at: NOW - 35 * DAY,
        restore_until: options.restoreUntil ?? NOW - 5 * DAY,
      })
    }

    const projectIds = async () =>
      (await db.select({ id: schema.canvas_projects.id }).from(schema.canvas_projects))
        .map((row) => row.id)
        .sort()

    it('skips a project whose conversation still has a running execution or an unfinished task, then purges it once idle', async () => {
      await seedConversation('conv-busy')
      await seedExpiredProject('proj-busy', { conversationId: 'conv-busy' })
      await db.insert(schema.agent_executions).values({
        conversation_id: 'conv-busy',
        turn_id: 'turn-1',
        instance: 'bff-test',
        origin: 'test',
        state: 'running',
        heartbeat_at: NOW,
      })

      expect(await purgeExpiredRecycledProjects(NOW)).toBe(0)
      expect(await projectIds()).toEqual(['proj-busy'])

      await db
        .update(schema.agent_executions)
        .set({ state: 'completed' })
        .where(eq(schema.agent_executions.conversation_id, 'conv-busy'))
      await insertTestTasks(db, {
        id: 'task-busy',
        user_id: USER,
        provider: 'openai-compat',
        model: 'gpt-image-2',
        status: 'in_progress',
        agent_conversation_id: 'conv-busy',
        request_payload: { prompt: 'still generating' },
        submitted_at: NOW - DAY,
      })
      expect(await purgeExpiredRecycledProjects(NOW)).toBe(0)
      expect(await projectIds()).toEqual(['proj-busy'])

      await db
        .update(schema.tasks)
        .set({ status: 'completed', completed_at: NOW })
        .where(eq(schema.tasks.id, 'task-busy'))
      expect(await purgeExpiredRecycledProjects(NOW)).toBe(1)
      expect(await projectIds()).toEqual([])
    })

    it('purges at most `limit` projects per sweep and advances to the rest on the next one', async () => {
      for (const id of ['proj-1', 'proj-2', 'proj-3']) await seedExpiredProject(id)
      await seedExpiredProject('proj-restorable', { restoreUntil: NOW + DAY })

      expect(await purgeExpiredRecycledProjects(NOW, undefined, 2)).toBe(2)
      expect(await projectIds()).toEqual(['proj-3', 'proj-restorable'])
      expect(await purgeExpiredRecycledProjects(NOW, undefined, 2)).toBe(1)
      expect(await projectIds()).toEqual(['proj-restorable'])
      expect(await purgeExpiredRecycledProjects(NOW, undefined, 2)).toBe(0)
    })

    it('releases the bound conversation: draft batches go, a batch with nothing in flight detaches and closes, draft inputs are removed', async () => {
      await seedConversation('conv-bound')
      await seedConversation('conv-other', null)
      await seedMedia('m-batch-input')
      await seedExpiredProject('proj-bound', { conversationId: 'conv-bound' })
      await db.insert(schema.agent_batches).values([
        {
          id: 'batch-draft',
          user_id: USER,
          conversation_id: 'conv-bound',
          origin_turn_id: 'turn-1',
          tool_call_id: 'call-draft',
          experience: 'chat',
          status: 'draft',
          created_at: NOW - 36 * DAY,
          updated_at: NOW - 36 * DAY,
        },
        {
          id: 'batch-running',
          user_id: USER,
          conversation_id: 'conv-bound',
          origin_turn_id: 'turn-1',
          tool_call_id: 'call-running',
          experience: 'chat',
          status: 'running',
          created_at: NOW - 36 * DAY,
          updated_at: NOW - 36 * DAY,
        },
      ])
      await db.insert(schema.media_references).values({
        user_id: USER,
        media_id: 'm-batch-input',
        owner_kind: 'batch',
        owner_id: 'batch-draft',
        created_at: NOW - 36 * DAY,
      })
      await db.insert(schema.media_references).values({
        user_id: USER,
        media_id: 'm-batch-input',
        owner_kind: 'batch',
        owner_id: 'batch-running',
        created_at: NOW - 36 * DAY,
      })
      for (const [id, conversationId] of [
        ['draft-bound', 'conv-bound'],
        ['draft-other', 'conv-other'],
      ] as const) {
        await db.insert(schema.agent_generation_drafts).values({
          id,
          conversation_id: conversationId,
          turn_id: `turn-${id}`,
          tool_call_id: `call-${id}`,
          tool_name: 'generateImage',
          media: 'image',
          provider: 'openai-compat',
          model: 'test-model',
          prompt: 'test',
          request: { prompt: 'test' } as never,
          submission: { ref: 'unused' } as never,
          created_at: NOW - 35 * DAY,
        })
        await objectStorage.write(`${id}/in/ref.png`, new Uint8Array([1]), 'image/png')
      }

      expect(await purgeExpiredRecycledProjects(NOW)).toBe(1)

      expect(await projectIds()).toEqual([])
      expect(
        (
          await db.select({ id: schema.agent_conversations.id }).from(schema.agent_conversations)
        ).map((row) => row.id),
      ).toEqual(['conv-other'])
      const batches = await db
        .select({
          id: schema.agent_batches.id,
          conversationId: schema.agent_batches.conversation_id,
          status: schema.agent_batches.status,
        })
        .from(schema.agent_batches)
      // 没有在途尝试的批次已经「落定」：脱离会话后直接关闭，不会停在暂停态。
      expect(batches).toEqual([{ id: 'batch-running', conversationId: null, status: 'closed' }])
      expect(
        await db
          .select()
          .from(schema.media_references)
          .where(eq(schema.media_references.owner_kind, 'batch')),
      ).toEqual([])
      expect(
        (
          await db
            .select({ id: schema.agent_generation_drafts.id })
            .from(schema.agent_generation_drafts)
        ).map((row) => row.id),
      ).toEqual(['draft-other'])
      expect(objectStorage.objects.has('draft-bound/in/ref.png')).toBe(false)
      expect(objectStorage.objects.has('draft-other/in/ref.png')).toBe(true)
    })
  })
})

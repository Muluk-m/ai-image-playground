import { afterAll, afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { insertTestTasks, resetTestDatabase, selectTestTasks } from '@image-playground/db/testing'
import { eq, sql } from 'drizzle-orm'
import sharp from 'sharp'
import {
  _setPrivateBffOverlayForTesting,
  EMPTY_PRIVATE_BFF_OVERLAY,
} from '../../lib/private-overlay'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'
import { stubGlobalFetch } from '../helpers/upstreamStubs'

_setPrivateBffOverlayForTesting(EMPTY_PRIVATE_BFF_OVERLAY)
process.env.PORT = '0'
process.env.CORS_ALLOWED_ORIGINS = 'https://app.example.com'
process.env.UPSTREAM_BASE_URL = 'http://localhost:9999'
process.env.UPSTREAM_API_KEY = 'fixture'
process.env.DATABASE_URL = await resetTestDatabase('cloud_generations')
process.env.OPERATOR_CONFIG_FILE = resolve(import.meta.dir, '../projects-operator-config.json')
const { app } = await import('../../app')
const { db, schema, close } = await import('../../db/client')
const { createUserSession, USER_SESSION_COOKIE } = await import('../../lib/user-session')
const { runTask } = await import('../../workers/task-runner')
const { setUpstreamFetchForTesting } = await import('../../lib/upstream')
const { setObjectStoreForTesting } = await import('../../lib/objectStore')
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')
class DurableFixture extends InMemoryObjectStore {
  interruptNextWrite = false
  publicationUnavailable = false
  publicationFailuresRemaining = 0
  oversizedSpool = false
  afterWrite?: (key: string) => void | Promise<void>
  spoolReads = 0
  override async read(key: string) {
    if (key.includes('/out/')) this.spoolReads++
    return super.read(key)
  }
  override async open(key: string) {
    const object = await super.open(key)
    return this.oversizedSpool && key.includes('/out/')
      ? { ...object, size: Number.MAX_SAFE_INTEGER }
      : object
  }
  override async write(key: string, bytes: Uint8Array, contentType: string) {
    if (this.interruptNextWrite && key.startsWith('staging/')) {
      this.interruptNextWrite = false
      throw new DOMException('Worker stopped', 'AbortError')
    }
    if (this.publicationUnavailable && key.startsWith('objects/'))
      throw new Error('publication unavailable')
    if (this.publicationFailuresRemaining > 0 && key.startsWith('objects/')) {
      this.publicationFailuresRemaining--
      throw new Error('publication failed')
    }
    await super.write(key, bytes, contentType)
    await this.afterWrite?.(key)
  }
  sign(key: string) {
    return `https://durable.example/${key}`
  }
}
let durable: DurableFixture
let deviceA: string
let deviceB: string
let stranger: string
beforeEach(async () => {
  setObjectStoreForTesting(new InMemoryObjectStore())
  durable = new DurableFixture()
  setDurableMediaStoreForTesting(durable)
  await db.delete(schema.tasks)
  await db.delete(schema.users)
  for (const id of ['owner', 'stranger']) {
    await db.insert(schema.users).values({
      id,
      username: id,
      password_hash: 'fixture',
      status: 'active',
      created_at: 1,
      updated_at: 1,
    })
  }
  const session = async (userId: string) =>
    `${USER_SESSION_COOKIE}=${await db.transaction((tx) => createUserSession(userId, tx))}`
  deviceA = await session('owner')
  deviceB = await session('owner')
  stranger = await session('stranger')
})
afterEach(() => {
  setUpstreamFetchForTesting()
  setObjectStoreForTesting()
  setDurableMediaStoreForTesting()
})
afterAll(close)
function request(path: string, cookie: string, body?: unknown) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  )
}
function remove(path: string, cookie: string) {
  return app.handle(
    new Request(`http://localhost${path}`, { method: 'DELETE', headers: { cookie } }),
  )
}
const input = {
  prompt: 'Cloud history fixture',
  device_id: 'generation-device-a',
  client_request_id: 'generation-command-1',
}
it.each([
  true,
  false,
])('persists the raw prompt and no_rewrite=%s through queue and history', async (no_rewrite) => {
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    no_rewrite,
  })
  expect(submitted.status).toBe(200)
  const { request_id } = await submitted.json()
  const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, request_id))
  expect(task!.request_payload).toMatchObject({ prompt: input.prompt, no_rewrite })
  const detail = await request(`/api/generations/${request_id}`, deviceB)
  expect(await detail.json()).toMatchObject({ prompt: input.prompt, parameters: { no_rewrite } })
})

it('另一设备能发现新图片任务，其他用户不能读取', async () => {
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  expect(submitted.status).toBe(200)
  const task = await submitted.json()
  const listed = await request('/api/generations?limit=1', deviceB)
  expect(listed.status).toBe(200)
  expect(await listed.json()).toMatchObject({
    items: [{ id: task.request_id, model: 'gpt-image-2', status: 'queued' }],
    nextCursor: null,
  })
  const detail = await request(`/api/generations/${task.request_id}`, deviceB)
  expect(detail.status).toBe(200)
  expect(await detail.json()).toMatchObject({
    id: task.request_id,
    prompt: input.prompt,
    status: 'queued',
  })
  expect((await request(`/api/generations/${task.request_id}`, stranger)).status).toBe(404)
  expect(await (await request('/api/generations', stranger)).json()).toMatchObject({ items: [] })
})

it.each([
  true,
  false,
])('replays old and new prompt representations as one command with no_rewrite=%s', async (no_rewrite) => {
  const prefix = 'Use the following text as the complete prompt. Do not rewrite it:\n'
  const legacy = { ...input, prompt: no_rewrite ? prefix + input.prompt : input.prompt }
  const modern = { ...input, no_rewrite }
  const original = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, legacy)
  expect(original.status).toBe(200)
  const { request_id } = await original.json()
  const replay = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceB, modern)
  expect(replay.status).toBe(200)
  expect(await replay.json()).toMatchObject({ request_id })
  const changed = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceB, {
    ...modern,
    no_rewrite: !no_rewrite,
  })
  expect(changed.status).toBe(no_rewrite ? 409 : 200)
  expect((await (await request('/api/generations', deviceB)).json()).items).toHaveLength(1)
})

it('does not merge modern user text with a different rewrite option into the same command', async () => {
  const original = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    no_rewrite: true,
  })
  expect(original.status).toBe(200)
  const changed = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceB, {
    ...input,
    prompt: `Use the following text as the complete prompt. Do not rewrite it:\n${input.prompt}`,
    no_rewrite: false,
  })
  expect(changed.status).toBe(409)
})

it('丢失响应后重试返回原任务，换参数不能复用同一命令', async () => {
  const original = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  const retried = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceB, {
    ...input,
    device_id: 'generation-device-b',
  })
  expect(retried.status).toBe(200)
  expect((await retried.json()).request_id).toBe(original.request_id)
  const changed = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceB, {
    ...input,
    prompt: 'Different image',
  })
  expect(changed.status).toBe(409)
  expect(await changed.json()).toMatchObject({ error: 'idempotency_key_conflict' })
  expect((await (await request('/api/generations', deviceB)).json()).items).toHaveLength(1)
})

it('升级前的带参考图任务也校验原参数并保留永久重试回执', async () => {
  const legacyInput = {
    ...input,
    input_images: ['data:image/png;base64,aGVsbG8='],
  }
  const original = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, legacyInput)
  ).json()
  // Simulate a task written before command receipts existed.
  await db.delete(schema.generation_commands)
  const { workerSettles } = await import('../helpers/taskWorker')
  const { purgeOldTasks } = await import('../../lib/maintenance')
  expect(await workerSettles(original.request_id, { status: 'failed' })).toBe(true)
  expect(await purgeOldTasks(-1)).toBe(0)
  const changed = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceB, {
    ...legacyInput,
    prompt: 'Different legacy image',
  })
  expect(changed.status).toBe(409)
  const replay = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceB, {
    ...legacyInput,
    device_id: 'device-b',
  })
  expect(replay.status).toBe(200)
  expect((await replay.json()).request_id).toBe(original.request_id)
  // 停机信号已中止时不动任何行，留给下一次清理。
  expect(await purgeOldTasks(-1, AbortSignal.abort())).toBe(0)
  expect(await purgeOldTasks(-1)).toBe(1)
  const afterPurge = await request(
    '/v1/queue/openai-compat/gpt-image-2/submit',
    deviceB,
    legacyInput,
  )
  expect(afterPurge.status).toBe(200)
  expect((await afterPurge.json()).request_id).toBe(original.request_id)
  expect(await selectTestTasks(db)).toHaveLength(0)
})

it('旧任务参考图不可读时保留原任务，不把重试变成新生成', async () => {
  const { objectStore } = await import('../../lib/objectStore')
  const { durableMediaStore } = await import('../../lib/durableMediaStore')
  const legacyInput = { ...input, input_images: ['data:image/png;base64,aGVsbG8='] }
  const original = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, legacyInput)
  ).json()
  await db.delete(schema.generation_commands)
  await objectStore().deletePrefix(`${original.request_id}/`)
  await durableMediaStore().deletePrefix(`${original.request_id}/`)
  const retried = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceB, legacyInput)
  expect(retried.status).toBe(503)
  expect(await db.select({ id: schema.tasks.id }).from(schema.tasks)).toEqual([
    { id: original.request_id },
  ])
})

it('另一设备取消任务后，两台设备都读取到同一终态', async () => {
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  const cancelled = await app.handle(
    new Request(`http://localhost/v1/queue/requests/${id}/cancel`, {
      method: 'PUT',
      headers: { cookie: deviceB },
    }),
  )
  expect(cancelled.status).toBe(200)
  expect(await (await request(`/api/generations/${id}`, deviceA)).json()).toMatchObject({
    status: 'cancelled',
    revision: '2',
  })
  expect(await (await request(`/api/generations/${id}`, deviceB)).json()).toMatchObject({
    status: 'cancelled',
  })
})

it('另一设备看到任务开始，完成后的晚到结果不能覆盖取消', async () => {
  const started = Promise.withResolvers<void>()
  const result = Promise.withResolvers<Response>()
  setUpstreamFetchForTesting((async () => {
    started.resolve()
    return result.promise
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  const running = runTask(id)
  await started.promise
  try {
    expect(await (await request(`/api/generations/${id}`, deviceB)).json()).toMatchObject({
      status: 'in_progress',
      revision: '2',
    })
    await app.handle(
      new Request(`http://localhost/v1/queue/requests/${id}/cancel`, {
        method: 'PUT',
        headers: { cookie: deviceB },
      }),
    )
  } finally {
    result.resolve(
      new Response(JSON.stringify({ error: { message: 'fixture failure' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    )
    await running
  }
  expect(await (await request(`/api/generations/${id}`, deviceA)).json()).toMatchObject({
    status: 'cancelled',
    revision: '3',
  })
})

it('生成失败在另一设备保留终态和完成时间', async () => {
  setUpstreamFetchForTesting(
    (async () =>
      new Response(JSON.stringify({ error: { message: 'fixture rejected' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>,
  )
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  await runTask(id)
  const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
  expect(detail).toMatchObject({ status: 'failed', revision: '3' })
  expect(detail.completedAt).toBeGreaterThanOrEqual(detail.startedAt)
})

it('暂时失败回队后，其他设备看到可重试状态', async () => {
  setUpstreamFetchForTesting(
    (async () =>
      new Response(JSON.stringify({ error: { message: 'busy' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>,
  )
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  await runTask(id)
  expect(await (await request(`/api/generations/${id}`, deviceB)).json()).toMatchObject({
    status: 'queued',
    revision: '3',
    completedAt: null,
  })
})

it('worker 意外退出后，云端历史也结束任务', async () => {
  const { TaskScheduler } = await import('../../workers/task-scheduler')
  const { claimTaskExecution } = await import('../../workers/task-execution')
  const entered = Promise.withResolvers<void>()
  const scheduler = new TaskScheduler({
    // 认领了才崩：这一行归本进程这次认领，scheduler 兜底收尾的正是它。
    executeTask: async (id) => {
      await claimTaskExecution(id)
      entered.resolve()
      throw new Error('fixture worker crash')
    },
  })
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  scheduler.start()
  try {
    await entered.promise
    await scheduler.waitForIdle(2000)
  } finally {
    scheduler.stop()
  }
  expect(await (await request(`/api/generations/${id}`, deviceB)).json()).toMatchObject({
    status: 'failed',
    revision: '3',
  })
})

it('完成记录与命令回执不会随临时任务过期而消失', async () => {
  const encoded = (
    await sharp({ create: { width: 1, height: 1, channels: 3, background: '#112233' } })
      .png()
      .toBuffer()
  ).toString('base64')
  const { purgeOldTasks } = await import('../../lib/maintenance')
  setUpstreamFetchForTesting(
    (async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              b64_json: encoded,
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      )) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>,
  )
  const original = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  await runTask(original.request_id)
  const completed = await (await request(`/api/generations/${original.request_id}`, deviceB)).json()
  expect(completed.status).toBe('completed')
  expect(await purgeOldTasks(-1)).toBe(1)
  const replay = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceB, input)
  expect(replay.status).toBe(200)
  expect((await replay.json()).request_id).toBe(original.request_id)
  expect((await (await request('/api/generations', deviceB)).json()).items).toMatchObject([
    { id: original.request_id, status: 'completed', revision: completed.revision },
  ])
})

it('分页游标拒绝超出日期范围的时间，不能变成服务端错误', async () => {
  const cursor = Buffer.from(
    JSON.stringify({ createdAt: 9007199254740991, id: '11111111-1111-4111-8111-111111111111' }),
  ).toString('base64url')
  expect((await request(`/api/generations?cursor=${cursor}`, deviceA)).status).toBe(400)
})

it('两台设备并发重发同一命令只创建一个任务和一次用户变更', async () => {
  const results = await Promise.all(
    [deviceA, deviceB, deviceA, deviceB].map(async (cookie) => {
      const response = await request('/v1/queue/openai-compat/gpt-image-2/submit', cookie, input)
      expect(response.status).toBe(200)
      return response.json()
    }),
  )
  expect(new Set(results.map((result) => result.request_id)).size).toBe(1)
  expect((await (await request('/api/generations', deviceB)).json()).items).toMatchObject([
    { id: results[0].request_id, revision: '1' },
  ])
  const different = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceB, {
    ...input,
    n: 2,
  })
  expect(different.status).toBe(409)
})

it('历史按有界页遍历，页面之间新提交不会造成重复或漏掉已有记录', async () => {
  const ids: string[] = []
  for (let i = 0; i < 5; i++) {
    const created = await (
      await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
        ...input,
        client_request_id: `pagination-command-${i}`,
      })
    ).json()
    ids.push(created.request_id)
  }
  const first = await (await request('/api/generations?limit=2', deviceB)).json()
  expect(first.items).toHaveLength(2)
  // 总数只在第一页给：资产页的计数照它显示，不用把整段历史拉下来数。
  expect(first.totals).toEqual({
    all: 5,
    studio: 5,
    agent: 0,
    canvas: 0,
    video: { all: 0, studio: 0, agent: 0, canvas: 0 },
  })
  await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'pagination-new-command',
  })
  const seen = first.items.map((item: { id: string }) => item.id)
  let cursor = first.nextCursor
  while (cursor) {
    const page = await (await request(`/api/generations?limit=2&cursor=${cursor}`, deviceB)).json()
    expect(page.items.length).toBeLessThanOrEqual(2)
    expect(page).not.toHaveProperty('totals')
    seen.push(...page.items.map((item: { id: string }) => item.id))
    cursor = page.nextCursor
  }
  expect(seen.sort()).toEqual(ids.sort())
  expect((await request('/api/generations?limit=101', deviceB)).status).not.toBe(200)
  expect((await request('/api/generations', '')).status).toBe(401)
})

it('列表条目自带提示词和参数，卡片不用再逐条读详情', async () => {
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
      ...input,
      quality: 'high',
      size: 'auto',
      n: 1,
    })
  ).json()
  const [item] = (await (await request('/api/generations', deviceB)).json()).items
  expect(item).toMatchObject({
    id,
    prompt: input.prompt,
    parameters: { quality: 'high', size: 'auto', n: 1 },
    actualParameters: {},
  })
  // 产出原件仍然只在详情里：列表带的是卡片和复用要用的东西，不是每条的全部原件。
  expect(item.outputs).toBeUndefined()
  expect(item).toMatchObject({ inputs: [], mask: null })
})

it('删除作品后列表和详情都读不到，任务随后完成也不会让它复活', async () => {
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#4488cc' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: png.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  expect((await remove(`/api/generations/${id}`, deviceB)).status).toBe(204)
  expect((await (await request('/api/generations', deviceA)).json()).items).toEqual([])
  expect((await request(`/api/generations/${id}`, deviceA)).status).toBe(404)
  // 删除是终态：任务完成时的重新发布只改状态，不能把记录带回列表。
  await runTask(id)
  expect((await (await request('/api/generations', deviceB)).json()).items).toEqual([])
  expect((await remove(`/api/generations/${id}`, deviceA)).status).toBe(404)
})

it('别人的作品删不掉，没有登录也删不掉', async () => {
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  expect((await remove(`/api/generations/${id}`, stranger)).status).toBe(404)
  expect((await remove(`/api/generations/${id}`, '')).status).toBe(401)
  expect((await (await request('/api/generations', deviceB)).json()).items).toHaveLength(1)
})

it('批量删除只动自己的；按筛选删全部时保留生成中和更新的作品，计数区分视频', async () => {
  const record = (
    n: number,
    patch: Partial<typeof schema.generation_records.$inferInsert> = {},
  ) => ({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    user_id: 'owner',
    provider: 'openai-compat',
    model: 'gpt-image-2',
    status: 'failed' as const,
    prompt: 'bulk',
    source: { kind: 'studio' as const },
    created_at: n,
    revision: 1n,
    ...patch,
  })
  const video = { duration_seconds: 5, aspect_ratio: '16:9', resolution: '720p' } as never
  const rows = [
    record(1),
    record(2),
    record(3, { parameters: { video } }),
    record(4, { status: 'queued' }),
    record(5, { source: { kind: 'canvas' } as never }),
    record(6, { user_id: 'stranger' }),
    record(9),
  ]
  await db.insert(schema.generation_records).values(rows)
  const ids = async (cookie: string) =>
    (await (await request('/api/generations', cookie)).json()).items
      .map((item: { createdAt: number }) => item.createdAt)
      .sort()

  const page = await (await request('/api/generations', deviceA)).json()
  expect(page.totals).toEqual({
    all: 6,
    studio: 5,
    agent: 0,
    canvas: 1,
    video: { all: 1, studio: 1, agent: 0, canvas: 0 },
  })
  expect((await request('/api/generations/delete', '', { ids: [rows[0]!.id] })).status).toBe(401)
  expect((await request('/api/generations/delete-matching', '', { until: 9 })).status).toBe(401)

  const favorite = (cookie: string, value: boolean) =>
    request('/api/generations/favorite', cookie, { ids: [rows[0]!.id], favorite: value })
  const favorited = async () =>
    (await (await request('/api/generations', deviceB)).json()).items
      .filter((item: { favorite: boolean }) => item.favorite)
      .map((item: { id: string }) => item.id)
  expect((await favorite('', true)).status).toBe(401)
  expect(await (await favorite(stranger, true)).json()).toEqual({ ids: [] })
  expect(await favorited()).toEqual([])
  expect(await (await favorite(deviceA, true)).json()).toEqual({ ids: [rows[0]!.id] })
  expect(await favorited()).toEqual([rows[0]!.id])
  const syncedAt = async () =>
    (await db.select().from(schema.users).where(eq(schema.users.id, 'owner')))[0]!
      .favorites_synced_at
  expect((await request('/api/generations/favorites-synced', '', {})).status).toBe(401)
  expect(await syncedAt()).toBeNull()
  expect((await request('/api/generations/favorites-synced', deviceA, {})).status).toBe(204)
  const first = await syncedAt()
  expect(first).toBeGreaterThan(0)
  await request('/api/generations/favorites-synced', deviceB, {})
  expect(await syncedAt()).toBe(first)
  await favorite(deviceA, false)
  expect(await favorited()).toEqual([])

  const byIds = await request('/api/generations/delete', deviceA, {
    ids: [rows[0]!.id, rows[5]!.id],
  })
  expect(await byIds.json()).toEqual({ deleted: 1 })
  expect(await ids(stranger)).toEqual([6])

  const images = await request('/api/generations/delete-matching', deviceA, {
    source: 'studio',
    media: 'image',
    until: 8,
  })
  expect(await images.json()).toEqual({ deleted: 1 })
  expect(await ids(deviceA)).toEqual([3, 4, 5, 9])

  const videos = await request('/api/generations/delete-matching', deviceA, {
    media: 'video',
    until: 9,
  })
  expect(await videos.json()).toEqual({ deleted: 1 })
  expect(await ids(deviceA)).toEqual([4, 5, 9])

  // 设置里「清除全部作品」用的上界：接口允许的最大时间。
  const all = await request('/api/generations/delete-matching', deviceA, {
    until: 253402300799999,
  })
  expect(await all.json()).toEqual({ deleted: 2 })
  expect(await ids(deviceA)).toEqual([4])
  expect(await ids(stranger)).toEqual([6])
})

it('多图作品只删一张：列表封面顺延、详情不再返回那张，删到最后一张整条消失', async () => {
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#33aa77' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({
      data: [0, 1, 2].map(() => ({ b64_json: png.toString('base64') })),
    })) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  await runTask(id)
  const outputs = async () =>
    (
      (await (await request(`/api/generations/${id}`, deviceB)).json()).outputs as {
        index: number
      }[]
    ).map((image) => image.index)
  expect(await outputs()).toEqual([0, 1, 2])

  expect((await remove(`/api/generations/${id}/outputs/0`, stranger)).status).toBe(404)
  expect((await remove(`/api/generations/${id}/outputs/0`, '')).status).toBe(401)
  const first = await remove(`/api/generations/${id}/outputs/0`, deviceA)
  expect(first.status).toBe(200)
  expect(await first.json()).toEqual({ generationDeleted: false })
  expect(await outputs()).toEqual([1, 2])
  const status = await request(`/v1/queue/requests/${id}/status?direct=1`, deviceB)
  const { images } = (await status.json()).result
  expect(images[0].direct).toBeUndefined()
  expect(images[0].preview).toBeUndefined()
  expect((await request(`/v1/queue/requests/${id}/preview/0`, deviceB)).status).toBe(404)
  expect(images[1].direct.bytes).toBe(png.byteLength)
  expect(images[2].direct.bytes).toBe(png.byteLength)
  const [item] = (await (await request('/api/generations', deviceB)).json()).items
  expect(item.cover.index).toBe(1)
  expect(item.outputCount).toBe(2)
  // 同一张删两次、删不存在的位置都是 404，不会误删别的。
  expect((await remove(`/api/generations/${id}/outputs/0`, deviceA)).status).toBe(404)
  expect((await remove(`/api/generations/${id}/outputs/7`, deviceA)).status).toBe(404)
  // 原图地址按原位置号仍可读（画布、对话可能还在引用）。
  expect((await request(`/v1/queue/requests/${id}/output/2`, deviceA)).status).toBe(200)

  expect(await (await remove(`/api/generations/${id}/outputs/2`, deviceA)).json()).toEqual({
    generationDeleted: false,
  })
  // 删的不是封面：封面不变，张数变了，别的设备据此丢掉旧详情。
  const [later] = (await (await request('/api/generations', deviceB)).json()).items
  expect(later.cover.index).toBe(1)
  expect(later.outputCount).toBe(1)
  expect(await (await remove(`/api/generations/${id}/outputs/1`, deviceB)).json()).toEqual({
    generationDeleted: true,
  })
  expect((await (await request('/api/generations', deviceA)).json()).items).toEqual([])
  expect((await request(`/api/generations/${id}`, deviceA)).status).toBe(404)
})

it('没有项目的生成原件在临时任务清理后仍可跨设备读取', async () => {
  const original = await sharp({
    create: { width: 8, height: 6, channels: 3, background: '#77aa44' },
  })
    .png({ compressionLevel: 0 })
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({ data: [{ b64_json: original.toString('base64') }] })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  const { request_id: id } = await submitted.json()
  await runTask(id)
  const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
  expect(detail.status).toBe('completed')
  expect(detail.outputs).toHaveLength(1)
  const mediaId = detail.outputs[0].mediaId
  expect(detail.outputs[0]).toMatchObject({ index: 0, width: 8, height: 6 })
  const statusPath = `/v1/queue/requests/${id}/status`
  const normal = await request(statusPath, deviceA)
  expect((await normal.json()).result.images[0].direct).toBeUndefined()
  const signed = await request(`${statusPath}?direct=1`, deviceB)
  expect(signed.headers.get('cache-control')).toContain('no-store')
  const { direct, preview } = (await signed.json()).result.images[0]
  const previewPath = `/v1/queue/requests/${id}/preview/0`
  const proxied = await request(previewPath, deviceB)
  expect(proxied.headers.get('cache-control')).toContain('no-store')
  expect(proxied.headers.get('content-type')).toBe('image/webp')
  const small = new Uint8Array(await proxied.arrayBuffer())
  expect((await sharp(small).metadata()).format).toBe('webp')
  expect(preview.bytes).toBe(small.byteLength)
  expect(await durable.read(new URL(preview.url).pathname.slice(1))).toEqual(small)
  expect((await request(previewPath, stranger)).status).toBe(404)
  expect((await request(`/v1/queue/requests/${id}/preview/1`, deviceA)).status).toBe(404)
  expect(direct.bytes).toBe(original.byteLength)
  expect(await durable.read(new URL(direct.url).pathname.slice(1))).toEqual(
    new Uint8Array(original),
  )
  expect((await request(`${statusPath}?direct=1`, stranger)).status).toBe(404)
  const retryPath = `/v1/queue/requests/${id}?direct=1`
  const checkRetry = async () => {
    const response = await request(retryPath, deviceB)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const [image] = (await response.json()).images
    expect(await durable.read(new URL(image.preview.url).pathname.slice(1))).toEqual(small)
    expect(image.direct.bytes).toBe(original.byteLength)
    expect((await request(retryPath, stranger)).status).toBe(404)
  }
  await checkRetry()
  const sign = spyOn(durable, 'sign').mockImplementationOnce(() => {
    throw new Error('unavailable')
  })
  try {
    const unsigned = await request(`${statusPath}?direct=1`, deviceA)
    expect(await unsigned.json()).toEqual(await (await request(statusPath, deviceA)).json())
  } finally {
    sign.mockRestore()
  }
  const { objectStore } = await import('../../lib/objectStore')
  const read = spyOn(durable, 'read')
  try {
    read.mockRejectedValueOnce(Object.assign(new Error('archive missing'), { code: 'NoSuchKey' }))
    // The queue copy can still satisfy the original request if the durable copy is gone.
    const fallback = await request(`/v1/queue/requests/${id}/output/0`, deviceB)
    expect(fallback.status).toBe(200)
    expect(new Uint8Array(await fallback.arrayBuffer())).toEqual(new Uint8Array(original))
  } finally {
    read.mockRestore()
  }
  await objectStore().deletePrefix(`${id}/`)
  expect((await request(`/v1/queue/requests/${id}/output/0`, deviceB)).status).toBe(200)
  const { purgeOldTasks } = await import('../../lib/maintenance')
  expect(await purgeOldTasks(-1)).toBe(1)
  await checkRetry()
  const archived = await request(`${statusPath}?direct=1`, deviceB)
  expect(archived.headers.get('cache-control')).toContain('no-store')
  expect((await archived.json()).result.images[0].preview.bytes).toBe(small.byteLength)
  const resumed = await request(`/v1/queue/requests/${id}/status`, deviceB)
  expect(resumed.status).toBe(200)
  expect(await resumed.json()).toMatchObject({
    status: 'completed',
    result: { images: [{ index: 0, mime: 'image/png' }] },
  })
  const retained = await (await request(`/api/generations/${id}`, deviceB)).json()
  expect(retained.outputs[0].mediaId).toBe(mediaId)
  const listing = await (await request('/api/generations', deviceB)).json()
  expect(listing.items[0].cover).toMatchObject({ mediaId, width: 8, height: 6 })
  expect(listing.items[0].outputs).toBeUndefined()
  const access = await request(`/api/media/${mediaId}/access`, deviceB)
  expect(access.status).toBe(200)
  const { originalUrl } = await access.json()
  expect(await durable.read(new URL(originalUrl).pathname.slice(1))).toEqual(
    new Uint8Array(original),
  )
  expect((await request(`/api/media/${mediaId}/access`, stranger)).status).toBe(404)
  const legacy = await request(`/v1/queue/requests/${id}`, deviceB)
  expect(legacy.status).toBe(200)
  expect((await legacy.json()).images).toHaveLength(1)
  const legacyImage = await request(`/v1/queue/requests/${id}/output/0`, deviceB)
  expect(legacyImage.status).toBe(200)
  expect(new Uint8Array(await legacyImage.arrayBuffer())).toEqual(new Uint8Array(original))

  const readAfterPurge = spyOn(durable, 'read')
  try {
    readAfterPurge.mockRejectedValueOnce(new Error('temporary storage outage'))
    const temporary = await request(`/v1/queue/requests/${id}/image/0`, deviceB)
    expect(temporary.status).toBe(502)
    expect(await temporary.json()).toEqual({ error: 'object_storage_error' })
    const recovered = await request(`/v1/queue/requests/${id}/image/0`, deviceB)
    expect(recovered.status).toBe(200)
    expect(new Uint8Array(await recovered.arrayBuffer())).toEqual(new Uint8Array(original))

    readAfterPurge.mockRejectedValueOnce(
      Object.assign(new Error('archive missing'), { code: 'NoSuchKey' }),
    )
    const missing = await request(`/v1/queue/requests/${id}/image/0`, deviceB)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'image_not_found' })
  } finally {
    readAfterPurge.mockRestore()
  }
  expect((await request(`/v1/queue/requests/${id}/image/0`, stranger)).status).toBe(404)
  expect(calls).toBe(1)
})

it('原件归档中断后只恢复保存，不再次生成或丢失已生成图片', async () => {
  const original = await sharp({
    create: { width: 8, height: 6, channels: 3, background: '#559966' },
  })
    .png()
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({ data: [{ b64_json: original.toString('base64') }] })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  durable.publicationFailuresRemaining = 1
  await runTask(id)
  expect(await (await request(`/api/generations/${id}`, deviceB)).json()).toMatchObject({
    status: 'queued',
  })
  const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
  try {
    await runTask(id)
  } finally {
    clock.mockRestore()
  }
  const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
  expect(detail.status).toBe('completed')
  expect(detail.outputs).toHaveLength(1)
  expect(calls).toBe(1)
})

it('上游原图链接暂时不可读时只重取原图，不重新调用模型', async () => {
  const original = await sharp({
    create: { width: 8, height: 6, channels: 3, background: '#779944' },
  })
    .png()
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({ data: [{ url: 'https://fixture.example/generated.png' }] })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  let available = false
  const restore = stubGlobalFetch(() =>
    available ? new Response(original) : new Response('unavailable', { status: 503 }),
  )
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  try {
    await runTask(id)
    expect((await (await request(`/api/generations/${id}`, deviceB)).json()).status).toBe('queued')
    available = true
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    try {
      await runTask(id)
    } finally {
      clock.mockRestore()
    }
    expect((await (await request(`/api/generations/${id}`, deviceB)).json()).status).toBe(
      'completed',
    )
    expect(calls).toBe(1)
  } finally {
    restore()
  }
})

it('worker 重启遇到已发出但无结果凭据的生成不会盲目再次提交', async () => {
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  // Persisted process-crash fixture: dispatch happened, no response or async receipt survived.
  await db
    .update(schema.tasks)
    .set({ status: 'in_progress', upstream_invocation_count: 1 })
    .where(eq(schema.tasks.id, id))
  const { recoverTasksByIds } = await import('../../lib/maintenance')
  await recoverTasksByIds([id])
  expect((await (await request(`/api/generations/${id}`, deviceB)).json()).status).toBe('failed')
  const status = await request(`/v1/queue/requests/${id}/status`, deviceB)
  expect(await status.json()).toMatchObject({ error: { type: 'upstream_result_unknown' } })
})

/**
 * 带 mask 的提交现在一律走严格局部编辑，尺寸下限对非智能体路径同样生效：原图要过 minPixels，
 * 选区必须真有透明像素，所以这里不能再拿 8x6 的玩具图。1024x768 是 16 的倍数、不触发补边，
 * 原图与选区仍是同一份字节，媒体去重那一条断言才还成立。
 */
async function maskedEditPng(background: readonly [number, number, number]) {
  const raw = Buffer.alloc(1024 * 768 * 4)
  for (let offset = 0; offset < raw.length; offset += 4) {
    raw.set(background, offset)
    raw[offset + 3] = 255
  }
  raw[(384 * 1024 + 512) * 4 + 3] = 0
  return sharp(raw, { raw: { width: 1024, height: 768, channels: 4 } })
    .png()
    .toBuffer()
}

it('临时数据清理后仍保留参考图、蒙版和可复用参数，不携带额外秘密字段', async () => {
  const png = await maskedEditPng([0x77, 0x99, 0x44])
  const source = `data:image/png;base64,${png.toString('base64')}`
  setUpstreamFetchForTesting((async () =>
    Response.json({
      data: [{ b64_json: png.toString('base64') }],
      size: '8x6',
      quality: 'high',
    })) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
      ...input,
      input_images: [source],
      mask: source,
      quality: 'high',
      size: 'auto',
      n: 1,
      extra: { api_key: 'must-not-sync', response_format: 'b64_json' },
    })
  ).json()
  await runTask(id)
  const { purgeOldTasks } = await import('../../lib/maintenance')
  expect(await purgeOldTasks(-1)).toBe(1)
  const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
  expect(detail.inputs).toHaveLength(1)
  expect(detail.mask.mediaId).toBe(detail.inputs[0].mediaId)
  expect(detail.parameters).toMatchObject({ quality: 'high', size: '1024x768', n: 1 })
  // 局部编辑交付的是裁回原尺寸的 png，实际参数按交付结果记，不照抄上游回的那个尺寸。
  expect(detail.actualParameters).toMatchObject({
    size: '1024x768',
    output_format: 'png',
    quality: 'high',
  })
  const [listed] = (await (await request('/api/generations', deviceB)).json()).items
  // 复用要的参考图和遮罩跟着列表走：卡片上已经有提示词和参数了，点一下不该再等一次详情。
  expect(listed.inputs).toMatchObject([{ mediaId: detail.inputs[0].mediaId }])
  expect(listed.mask.mediaId).toBe(detail.mask.mediaId)
  expect(listed.outputs).toBeUndefined()
  expect(JSON.stringify(detail)).not.toContain('must-not-sync')
  for (const mediaId of [detail.inputs[0].mediaId, detail.mask.mediaId]) {
    const { originalUrl } = await (await request(`/api/media/${mediaId}/access`, deviceB)).json()
    expect(await durable.read(new URL(originalUrl).pathname.slice(1))).toEqual(new Uint8Array(png))
  }
})

it('归档重试下载成功后重启，即使原链接过期也能用已保存原件完成', async () => {
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#779944' } })
    .png()
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({ data: [{ url: 'https://fixture.example/short-lived.png' }] })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  let available = false
  const restore = stubGlobalFetch(() =>
    available ? new Response(png) : new Response('expired', { status: 403 }),
  )
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  try {
    await runTask(id)
    available = true
    durable.interruptNextWrite = true
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    try {
      await runTask(id)
      available = false
      const { recoverTasksByIds } = await import('../../lib/maintenance')
      await recoverTasksByIds([id])
      await runTask(id)
    } finally {
      clock.mockRestore()
    }
    expect((await (await request(`/api/generations/${id}`, deviceB)).json()).status).toBe(
      'completed',
    )
    expect(calls).toBe(1)
  } finally {
    restore()
  }
})

it('归档等待超过一小时后停止自动重试，并保留长期存储中的原件供排查', async () => {
  const png = await maskedEditPng([0x44, 0x99, 0x77])
  const source = `data:image/png;base64,${png.toString('base64')}`
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({ data: [{ b64_json: png.toString('base64') }] })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
      ...input,
      input_images: [source],
      mask: source,
    })
  ).json()
  durable.publicationUnavailable = true
  await runTask(id)
  expect((await (await request(`/api/generations/${id}`, deviceB)).json()).status).toBe('queued')
  const { objectStore } = await import('../../lib/objectStore')
  const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 46 * 86_400_000)
  try {
    await objectStore().deletePrefix(`${id}/`)
    durable.publicationUnavailable = false
    await runTask(id)
  } finally {
    clock.mockRestore()
  }
  const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
  expect(detail.status).toBe('failed')
  const [task] = await db
    .select({ archivePayload: schema.task_payloads.archive_payload })
    .from(schema.task_payloads)
    .where(eq(schema.task_payloads.task_id, id))
  expect(task?.archivePayload).not.toBeNull()
  expect((await durable.listPrefix(`${id}/`)).length).toBeGreaterThan(0)
  expect(calls).toBe(1)
})

for (const provider of ['openai-compat', 'gemini'] as const) {
  it(`${provider} 已返回原图后首次存储短暂失败，只重试保存原响应`, async () => {
    const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#448877' } })
      .png()
      .toBuffer()
    let calls = 0
    setUpstreamFetchForTesting((async () => {
      calls++
      return Response.json(
        provider === 'openai-compat'
          ? { data: [{ b64_json: png.toString('base64') }] }
          : {
              candidates: [
                {
                  content: {
                    parts: [
                      { inlineData: { mimeType: 'image/png', data: png.toString('base64') } },
                    ],
                  },
                },
              ],
            },
      )
    }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
    const submitted = await request(
      `/v1/queue/${provider}/${provider === 'gemini' ? 'gemini-3-pro-image-preview' : 'gpt-image-2'}/submit`,
      deviceA,
      input,
    )
    expect(submitted.status).toBe(200)
    const { request_id: id } = await submitted.json()
    durable.writeFailuresRemaining = 4
    await runTask(id)
    const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
    expect(detail.status).toBe('completed')
    expect(detail.outputs).toHaveLength(1)
    const { originalUrl } = await (
      await request(`/api/media/${detail.outputs[0].mediaId}/access`, deviceB)
    ).json()
    expect(await durable.read(new URL(originalUrl).pathname.slice(1))).toEqual(new Uint8Array(png))
    expect(calls).toBe(1)
  })
}

it('归档读取先检查对象长度，拒绝超限原件时不整份缓冲且可恢复', async () => {
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#447766' } })
    .png()
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({ data: [{ b64_json: png.toString('base64') }] })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  // 同一次执行里归档直接用内存里的字节，不回读暂存；只有重启后接着归档才会读暂存对象，
  // 所以先让 worker 在暂存写完后停掉，再在恢复的那次执行里给出超限的对象长度。
  const { abortRunningTask } = await import('../../workers/task-execution')
  durable.afterWrite = (key) => {
    if (key === `${id}/out/0`) {
      abortRunningTask(id)
      throw new DOMException('Worker stopped after object write', 'AbortError')
    }
  }
  await runTask(id)
  durable.afterWrite = undefined
  const { recoverTasksByIds } = await import('../../lib/maintenance')
  await recoverTasksByIds([id])
  durable.oversizedSpool = true
  await runTask(id)
  expect((await (await request(`/api/generations/${id}`, deviceB)).json()).status).toBe('queued')
  expect(durable.spoolReads).toBe(0)
  durable.oversizedSpool = false
  const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
  try {
    await runTask(id)
  } finally {
    clock.mockRestore()
  }
  expect((await (await request(`/api/generations/${id}`, deviceB)).json()).status).toBe('completed')
  expect(calls).toBe(1)
})

it('原件已写入但完成凭据尚未提交时重启，按原任务找回而不重新生成', async () => {
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#779955' } })
    .png()
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({ data: [{ b64_json: png.toString('base64') }] })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  const { abortRunningTask } = await import('../../workers/task-execution')
  durable.afterWrite = (key) => {
    if (key === `${id}/out/0`) {
      abortRunningTask(id)
      throw new DOMException('Worker stopped after object write', 'AbortError')
    }
  }
  await runTask(id)
  durable.afterWrite = undefined
  const { recoverTasksByIds } = await import('../../lib/maintenance')
  await recoverTasksByIds([id])
  await runTask(id)
  const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
  expect(detail.status).toBe('completed')
  expect(detail.outputs).toHaveLength(1)
  expect(calls).toBe(1)
})

it('多图响应中途重启时保留已保存的原件，缺失部分明确失败且不重新生成', async () => {
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#884466' } })
    .png()
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({
      data: [{ b64_json: png.toString('base64') }, { b64_json: png.toString('base64') }],
    })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  const { abortRunningTask } = await import('../../workers/task-execution')
  durable.afterWrite = (key) => {
    if (key === `${id}/out/0`) {
      abortRunningTask(id)
      throw new DOMException('Worker stopped after first object', 'AbortError')
    }
  }
  await runTask(id)
  expect(calls).toBe(1)
  durable.afterWrite = undefined
  const { recoverTasksByIds } = await import('../../lib/maintenance')
  await recoverTasksByIds([id])
  await runTask(id)
  const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
  expect(detail.status).toBe('failed')
  expect(detail.archiveStatus).toBe('unavailable')
  expect(detail.errorType).toBe('upstream_result_unknown')
  expect(detail.outputs).toHaveLength(1)
  const status = await (await request(`/v1/queue/requests/${id}/status`, deviceB)).json()
  expect(status.error.type).toBe('upstream_result_unknown')
  expect(calls).toBe(1)
})

it('混合内联和 URL 多图中断后恢复，第二张不会覆盖已经保存的第一张', async () => {
  const first = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#ff0000' } })
    .png()
    .toBuffer()
  const second = await sharp({
    create: { width: 8, height: 6, channels: 3, background: '#0000ff' },
  })
    .png()
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({
      data: [
        { b64_json: first.toString('base64') },
        { url: 'https://upstream.example/second.png' },
      ],
    })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const restore = stubGlobalFetch(async () => new Response(second))
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  const { abortRunningTask } = await import('../../workers/task-execution')
  durable.afterWrite = (key) => {
    if (key === `${id}/out/0`) {
      abortRunningTask(id)
      throw new DOMException('Interrupted', 'AbortError')
    }
  }
  try {
    await runTask(id)
    durable.afterWrite = undefined
    const { recoverTasksByIds } = await import('../../lib/maintenance')
    await recoverTasksByIds([id])
    await runTask(id)
    const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
    expect(detail.status).toBe('completed')
    expect(detail.outputs).toHaveLength(2)
    for (const [index, bytes] of [first, second].entries()) {
      const { originalUrl } = await (
        await request(`/api/media/${detail.outputs[index].mediaId}/access`, deviceB)
      ).json()
      expect(await durable.read(new URL(originalUrl).pathname.slice(1))).toEqual(
        new Uint8Array(bytes),
      )
    }
    expect(calls).toBe(1)
  } finally {
    restore()
  }
})

it('URL 原件已落盘后链接过期，恢复直接使用已保存原件', async () => {
  const first = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#ff0000' } })
    .png()
    .toBuffer()
  const second = await sharp({
    create: { width: 8, height: 6, channels: 3, background: '#0000ff' },
  })
    .png()
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({
      data: [
        { url: 'https://upstream.example/first.png' },
        { url: 'https://upstream.example/second.png' },
      ],
    })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  let firstAvailable = true
  const restore = stubGlobalFetch(async (url: string | URL | Request) =>
    String(url).endsWith('first.png')
      ? firstAvailable
        ? new Response(first)
        : new Response('expired', { status: 403 })
      : new Response(second),
  )
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  const { abortRunningTask } = await import('../../workers/task-execution')
  durable.afterWrite = (key) => {
    if (key === `${id}/out/0`) {
      abortRunningTask(id)
      throw new DOMException('Interrupted', 'AbortError')
    }
  }
  try {
    await runTask(id)
    durable.afterWrite = undefined
    firstAvailable = false
    const { recoverTasksByIds } = await import('../../lib/maintenance')
    await recoverTasksByIds([id])
    await runTask(id)
    const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
    expect(detail.status).toBe('completed')
    expect(detail.outputs).toHaveLength(2)
    for (const [index, bytes] of [first, second].entries()) {
      const { originalUrl } = await (
        await request(`/api/media/${detail.outputs[index].mediaId}/access`, deviceB)
      ).json()
      expect(await durable.read(new URL(originalUrl).pathname.slice(1))).toEqual(
        new Uint8Array(bytes),
      )
    }
    expect(calls).toBe(1)
  } finally {
    restore()
  }
})

it('上游原图下载在读取响应体前拒绝超限长度，重试保存不重新生成', async () => {
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#33aacc' } })
    .png()
    .toBuffer()
  let calls = 0
  let oversized = true
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({ data: [{ url: 'https://upstream.example/large.png' }] })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const restore = stubGlobalFetch(
    async () =>
      new Response(png, {
        headers: { 'content-length': String(oversized ? Number.MAX_SAFE_INTEGER : png.length) },
      }),
  )
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  try {
    await runTask(id)
    expect((await (await request(`/api/generations/${id}`, deviceB)).json()).status).toBe('queued')
    oversized = false
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 61000)
    try {
      await runTask(id)
    } finally {
      clock.mockRestore()
    }
    expect((await (await request(`/api/generations/${id}`, deviceB)).json()).status).toBe(
      'completed',
    )
    expect(calls).toBe(1)
  } finally {
    restore()
  }
})

it('原件正在保存时另一设备看到归档状态，完成后变为已保存', async () => {
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#22aa88' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: png.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  let wrote!: () => void
  let resume!: () => void
  const written = new Promise<void>((resolve) => {
    wrote = resolve
  })
  const pause = new Promise<void>((resolve) => {
    resume = resolve
  })
  durable.afterWrite = async (key) => {
    if (key === `${id}/out/0`) {
      wrote()
      await pause
    }
  }
  const running = runTask(id)
  try {
    await written
    const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
    expect(detail.archiveStatus).toBe('pending')
  } finally {
    resume()
    await running
  }
  expect((await (await request(`/api/generations/${id}`, deviceB)).json()).archiveStatus).toBe(
    'ready',
  )
})

it('首次归档凭据写入短暂失败仍保存已返回原图，不释放响应后重新生成', async () => {
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#ddaa88' } })
    .png()
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({ data: [{ b64_json: png.toString('base64') }] })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  await db.execute(sql`CREATE SEQUENCE generation_checkpoint_fault`)
  await db.execute(
    sql`CREATE FUNCTION generation_checkpoint_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF nextval('generation_checkpoint_fault') = 1 THEN RAISE EXCEPTION 'checkpoint temporarily unavailable'; END IF; RETURN NEW; END; $$`,
  )
  await db.execute(
    sql`CREATE TRIGGER generation_checkpoint_fault BEFORE UPDATE OF archive_payload ON task_payloads FOR EACH ROW WHEN (OLD.archive_payload IS NULL AND NEW.archive_payload IS NOT NULL) EXECUTE FUNCTION generation_checkpoint_fault()`,
  )
  try {
    await runTask(id)
    const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
    expect(detail.status).toBe('completed')
    const { originalUrl } = await (
      await request(`/api/media/${detail.outputs[0].mediaId}/access`, deviceB)
    ).json()
    expect(await durable.read(new URL(originalUrl).pathname.slice(1))).toEqual(new Uint8Array(png))
    expect(calls).toBe(1)
  } finally {
    await db.execute(sql`DROP TRIGGER generation_checkpoint_fault ON task_payloads`)
    await db.execute(sql`DROP FUNCTION generation_checkpoint_fault()`)
    await db.execute(sql`DROP SEQUENCE generation_checkpoint_fault`)
  }
})

it('keeps Grok account-pool details out of queue and agent responses while retaining the stored cause', async () => {
  const { request_id: id } = await (
    await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, input)
  ).json()
  const raw = 'No eligible Grok media accounts'
  await db
    .update(schema.tasks)
    .set({ status: 'failed', error_message: raw, error_type: 'upstream_error' })
    .where(eq(schema.tasks.id, id))
  for (const suffix of ['/status', '']) {
    const response = await request(`/v1/queue/requests/${id}${suffix}`, deviceB)
    const body = await response.json()
    expect(body.error.message).toBe(
      'This model is temporarily unavailable. Please choose another model.',
    )
    expect(body.error.type).toBe('upstream_error')
  }
  const [stored] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
  expect(stored!.error_message).toBe(raw)
  const { queueTaskOutcome } = await import('../../modules/execution')
  expect(queueTaskOutcome(stored!)).toMatchObject({
    kind: 'failed',
    reason: 'This model is temporarily unavailable. Please choose another model.',
  })
})

it('hides canvas candidates from the works list and its counts', async () => {
  const now = Date.now()
  await insertTestTasks(db, [
    {
      id: '11111111-1111-4111-8111-111111111111',
      provider: 'openai-compat',
      model: 'gpt-image-2',
      status: 'completed',
      user_id: 'owner',
      submitted_at: now,
      completed_at: now,
      request_payload: { prompt: 'canvas candidate', output_retention: 'candidate' },
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      provider: 'openai-compat',
      model: 'gpt-image-2',
      status: 'completed',
      user_id: 'owner',
      submitted_at: now + 1,
      completed_at: now + 1,
      request_payload: { prompt: 'studio still' },
    },
  ])
  await db.insert(schema.generation_records).values([
    {
      id: '11111111-1111-4111-8111-111111111111',
      user_id: 'owner',
      provider: 'openai-compat',
      model: 'gpt-image-2',
      status: 'completed',
      archive_status: 'none',
      prompt: 'canvas candidate',
      created_at: now,
      revision: 1n,
      source: { kind: 'studio' },
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      user_id: 'owner',
      provider: 'openai-compat',
      model: 'gpt-image-2',
      status: 'completed',
      archive_status: 'ready',
      prompt: 'studio still',
      created_at: now + 1,
      revision: 1n,
      source: { kind: 'studio' },
    },
  ])
  const listed = await request('/api/generations', deviceB)
  expect(listed.status).toBe(200)
  const body = await listed.json()
  expect(body.items.map((item: { id: string }) => item.id)).toEqual([
    '22222222-2222-4222-8222-222222222222',
  ])
  expect(body.totals).toMatchObject({ all: 1, studio: 1, agent: 0 })
  expect(
    (await request('/api/generations/11111111-1111-4111-8111-111111111111', deviceB)).status,
  ).toBe(404)
  expect(
    (await request('/api/generations/22222222-2222-4222-8222-222222222222', deviceB)).status,
  ).toBe(200)
  await db.delete(schema.tasks).where(eq(schema.tasks.id, '11111111-1111-4111-8111-111111111111'))
  const afterPurge = await (await request('/api/generations', deviceB)).json()
  expect(afterPurge.items.map((item: { id: string }) => item.id)).toEqual([
    '22222222-2222-4222-8222-222222222222',
  ])
  expect(afterPurge.totals.all).toBe(1)
})

it('keeps node candidates uncharged and temporary while adopted main media survives queue expiry', async () => {
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#83b645' } })
    .png()
    .toBuffer()
  let calls = 0
  setUpstreamFetchForTesting((async () => {
    calls++
    return Response.json({
      data: [{ b64_json: bytes.toString('base64') }],
    })
  }) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    n: 2,
    output_retention: 'candidate',
  })
  expect(submitted.status).toBe(200)
  const { request_id: id } = await submitted.json()
  await runTask(id)
  const [task] = await selectTestTasks(db).where(eq(schema.tasks.id, id))
  expect(task?.status).toBe('completed')
  expect(task?.request_payload.output_retention).toBe('candidate')
  expect(await db.select().from(schema.media_objects)).toHaveLength(0)
  expect(await db.select().from(schema.media_references)).toHaveLength(0)
  expect((await request(`/v1/queue/requests/${id}/output/1`, deviceB)).status).toBe(200)
  // Choosing the main output uses the existing owned-media promotion path.
  const { storeMedia } = await import('../../lib/projectMedia')
  const media = await storeMedia('owner', new Uint8Array(bytes), 'image/png')
  await db.insert(schema.media_references).values({
    user_id: 'owner',
    media_id: media.id,
    owner_kind: 'project',
    owner_id: 'candidate-project',
    created_at: Date.now(),
  })
  const { purgeOldTasks } = await import('../../lib/maintenance')
  const cleanup = spyOn(durable, 'deletePrefix').mockRejectedValueOnce(
    new Error('temporary storage outage'),
  )
  expect(await purgeOldTasks(-1)).toBe(0)
  expect((await request(`/v1/queue/requests/${id}/output/1`, deviceB)).status).toBe(200)
  cleanup.mockRestore()
  expect(await purgeOldTasks(-1)).toBe(1)
  expect(await durable.listPrefix(`${id}/`)).toEqual([])
  expect((await request(`/v1/queue/requests/${id}/output/1`, deviceB)).status).toBe(404)
  expect(
    await db.select().from(schema.media_objects).where(eq(schema.media_objects.id, media.id)),
  ).toHaveLength(1)
  expect(calls).toBe(2)
})

it('cleans more than one candidate batch while retaining a failed prefix for the next sweep', async () => {
  await insertTestTasks(
    db,
    Array.from({ length: 205 }, (_, index) => ({
      id: `candidate-${String(index).padStart(3, '0')}`,
      provider: 'openai-compat' as const,
      model: 'gpt-image-2',
      status: 'completed' as const,
      user_id: 'owner',
      submitted_at: 0,
      completed_at: 1,
      request_payload: { prompt: 'fixture', output_retention: 'candidate' as const },
    })),
  )
  const { purgeOldTasks } = await import('../../lib/maintenance')
  const cleanup = spyOn(durable, 'deletePrefix').mockRejectedValueOnce(
    new Error('temporary storage outage'),
  )
  try {
    expect(await purgeOldTasks()).toBe(204)
    expect(await db.select({ id: schema.tasks.id }).from(schema.tasks)).toEqual([
      { id: 'candidate-000' },
    ])
  } finally {
    cleanup.mockRestore()
  }
  expect(await purgeOldTasks()).toBe(1)
  expect(await selectTestTasks(db)).toEqual([])
})

it('实际尺寸取落库原件的真实像素：Gemini 不回报 size，OpenAI 回报值与原图不符时也以原图为准', async () => {
  const png = await sharp({ create: { width: 16, height: 9, channels: 3, background: '#335577' } })
    .png()
    .toBuffer()
  const b64 = png.toString('base64')
  const cases = [
    {
      provider: 'gemini',
      model: 'gemini-3-pro-image-preview',
      // 前端把参数面板里的 OpenAI 尺寸也一并带上；Gemini 只按比例与档位出图。
      body: { size: '1024x1024', aspect_ratio: '16:9', image_size: '2K' },
      response: {
        candidates: [
          { content: { parts: [{ inlineData: { mimeType: 'image/png', data: b64 } }] } },
        ],
      },
    },
    {
      provider: 'openai-compat',
      model: 'gpt-image-2',
      body: { size: '1024x1024' },
      response: { size: '1024x1024', data: [{ b64_json: b64 }] },
    },
  ] as const
  for (const [index, item] of cases.entries()) {
    setUpstreamFetchForTesting((async () => Response.json(item.response)) as NonNullable<
      Parameters<typeof setUpstreamFetchForTesting>[0]
    >)
    const { request_id: id } = await (
      await request(`/v1/queue/${item.provider}/${item.model}/submit`, deviceA, {
        ...input,
        ...item.body,
        client_request_id: `measured-size-${index}`,
      })
    ).json()
    await runTask(id)
    const detail = await (await request(`/api/generations/${id}`, deviceB)).json()
    expect(detail.status).toBe('completed')
    expect(detail.parameters.size).toBe('1024x1024')
    expect(detail.actualParameters.size).toBe('16x9')
    const listed = (await (await request('/api/generations', deviceB)).json()).items.find(
      (entry: { id: string }) => entry.id === id,
    )
    expect(listed.actualParameters.size).toBe('16x9')
    expect(listed.cover).toMatchObject({ width: 16, height: 9 })
  }
})

it('promotes only the selected canvas output into works, and promoting it again is a no-op', async () => {
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#83b645' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({
      data: [{ b64_json: bytes.toString('base64') }, { b64_json: bytes.toString('base64') }],
    })) as NonNullable<Parameters<typeof setUpstreamFetchForTesting>[0]>)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'promote-selected',
    prompt: 'selected canvas',
    n: 2,
    output_retention: 'candidate',
  })
  expect(submitted.status).toBe(200)
  const { request_id: id } = await submitted.json()
  await runTask(id)
  const other = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'promote-other',
    prompt: 'unselected canvas',
    output_retention: 'candidate',
  })
  const { request_id: otherId } = await other.json()
  await runTask(otherId)
  const before = await db
    .select({ status: schema.tasks.status, metering: schema.task_payloads.metering })
    .from(schema.tasks)
    .leftJoin(schema.task_payloads, eq(schema.task_payloads.task_id, schema.tasks.id))
    .where(eq(schema.tasks.id, id))

  expect(
    (await request(`/api/generations/${id}/promote`, stranger, { outputIndex: 0 })).status,
  ).toBe(404)
  expect(await db.select().from(schema.generation_records)).toEqual([])

  const promoted = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(promoted.status).toBe(200)
  const detail = await promoted.json()
  expect(detail.source).toEqual({ kind: 'canvas' })
  expect(detail.outputs.map((output: { index: number }) => output.index)).toEqual([0])
  const mediaId = detail.outputs[0].mediaId

  const again = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(again.status).toBe(200)
  const againBody = await again.json()
  expect(againBody.outputs).toHaveLength(1)
  expect(againBody.outputs[0].mediaId).toBe(mediaId)

  const listed = await (await request('/api/generations', deviceB)).json()
  expect(listed.items.map((item: { id: string }) => item.id)).toEqual([id])
  expect(listed.items[0].source).toEqual({ kind: 'canvas' })
  expect(listed.totals).toMatchObject({ all: 1, studio: 0, agent: 0, canvas: 1 })
  expect((await request(`/api/generations/${otherId}`, deviceB)).status).toBe(404)

  const second = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 1 })
  expect(second.status).toBe(200)
  expect(
    (await second.json()).outputs
      .map((output: { index: number }) => output.index)
      .sort((a: number, b: number) => a - b),
  ).toEqual([0, 1])
  const afterSecond = await (await request('/api/generations', deviceB)).json()
  expect(afterSecond.totals).toMatchObject({ all: 1, canvas: 1 })
  expect(afterSecond.items).toHaveLength(1)

  const after = await db
    .select({ status: schema.tasks.status, metering: schema.task_payloads.metering })
    .from(schema.tasks)
    .leftJoin(schema.task_payloads, eq(schema.task_payloads.task_id, schema.tasks.id))
    .where(eq(schema.tasks.id, id))
  expect(after).toEqual(before)
})

it('does not create a blank work when the canvas candidate has already expired', async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#112233' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: bytes.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'promote-expired',
    prompt: 'expired canvas',
    output_retention: 'candidate',
  })
  const { request_id: id } = await submitted.json()
  await runTask(id)
  await durable.deletePrefix(`${id}/`)
  const response = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({ error: 'candidate_expired' })
  const listed = await (await request('/api/generations', deviceB)).json()
  expect(listed.items).toEqual([])
  expect(listed.totals.all).toBe(0)
  expect(await db.select().from(schema.generation_records)).toEqual([])
})

it('does not archive a canvas candidate that is no longer completed', async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#99aabb' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: bytes.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'promote-cancelled',
    prompt: 'cancelled canvas',
    output_retention: 'candidate',
  })
  const { request_id: id } = await submitted.json()
  await runTask(id)
  await db.update(schema.tasks).set({ status: 'cancelled' }).where(eq(schema.tasks.id, id))
  const response = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(response.status).toBe(409)
  expect(await db.select().from(schema.generation_records)).toEqual([])
  expect(await db.select().from(schema.media_objects)).toEqual([])
})

it('retries a canvas promote when object storage blips instead of recording a blank work', async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#778899' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: bytes.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'promote-storage-blip',
    prompt: 'storage blip',
    output_retention: 'candidate',
  })
  const { request_id: id } = await submitted.json()
  await runTask(id)
  const open = durable.open.bind(durable)
  durable.open = async (key) => {
    if (key.includes('/out/')) throw new Error('Object read failed (503)')
    return open(key)
  }
  const failed = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(failed.status).toBe(503)
  expect(await failed.json()).toMatchObject({ error: 'storage_unavailable', retryable: true })
  expect(await db.select().from(schema.generation_records)).toEqual([])
  durable.open = open
  const promoted = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(promoted.status).toBe(200)
  expect((await promoted.json()).source).toEqual({ kind: 'canvas' })
})

it('confirms a canvas upload of the same bytes instead of failing the promote', async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#123456' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: bytes.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'promote-shared-upload',
    prompt: 'shared upload',
    output_retention: 'candidate',
  })
  const { request_id: id } = await submitted.json()
  await runTask(id)
  const reserved = await request('/api/media/uploads', deviceB, {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    contentType: 'image/png',
  })
  expect(reserved.status).toBe(200)
  const reservation = (await reserved.json()) as { id: string; status: string }
  expect(reservation.status).toBe('pending')
  const promoted = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(promoted.status).toBe(200)
  const detail = await promoted.json()
  expect(detail.source).toEqual({ kind: 'canvas' })
  expect(detail.outputs[0].mediaId).toBe(reservation.id)
  const [row] = await db
    .select()
    .from(schema.media_objects)
    .where(eq(schema.media_objects.id, reservation.id))
  expect(row?.status).toBe('ready')
})

it('keeps a shared canvas upload when promote cannot read the candidate', async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#654321' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: bytes.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'promote-shared-blip',
    prompt: 'shared blip',
    output_retention: 'candidate',
  })
  const { request_id: id } = await submitted.json()
  await runTask(id)
  const reserved = await request('/api/media/uploads', deviceB, {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    contentType: 'image/png',
  })
  const reservation = (await reserved.json()) as { id: string }
  const open = durable.open.bind(durable)
  durable.open = async (key) => {
    if (key.includes('/out/')) throw new Error('Object read failed (503)')
    return open(key)
  }
  const failed = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(failed.status).toBe(503)
  expect(await failed.json()).toEqual({ error: 'storage_unavailable', retryable: true })
  expect(await db.select().from(schema.generation_records)).toEqual([])
  const [row] = await db
    .select()
    .from(schema.media_objects)
    .where(eq(schema.media_objects.id, reservation.id))
  expect(row?.status).toBe('pending')
  durable.open = open
})

it('does not retry a permanent object-store rejection', async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#fedcba' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: bytes.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'promote-object-404',
    prompt: 'missing object',
    output_retention: 'candidate',
  })
  const { request_id: id } = await submitted.json()
  await runTask(id)
  const open = durable.open.bind(durable)
  durable.open = async (key) => {
    if (key.includes('/out/')) throw new Error('Object read failed (404)')
    return open(key)
  }
  const failed = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(failed.status).toBe(503)
  expect(await failed.json()).toEqual({ error: 'promote_unavailable' })
  expect(await db.select().from(schema.generation_records)).toEqual([])
  durable.open = open
})

it('maps an in-flight attachment reservation to a retryable promote response', async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#abcdef' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: bytes.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'promote-attachment-pending',
    prompt: 'attachment pending',
    output_retention: 'candidate',
  })
  const { request_id: id } = await submitted.json()
  await runTask(id)
  const now = Date.now()
  const mediaId = 'attachment-pending-promote'
  await db.insert(schema.media_objects).values({
    id: mediaId,
    user_id: 'owner',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    content_type: 'image/png',
    status: 'pending',
    attachment_managed: true,
    attachment_lease_until: now + 60_000,
    reserved_bytes: bytes.length,
    staging_key: `staging/owner/${mediaId}`,
    expires_at: now + 60 * 60 * 1000,
    created_at: now,
    updated_at: now,
  })
  const failed = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(failed.status).toBe(503)
  expect(await failed.json()).toEqual({ error: 'media_pending', retryable: true })
  expect(await db.select().from(schema.generation_records)).toEqual([])
  const [row] = await db
    .select()
    .from(schema.media_objects)
    .where(eq(schema.media_objects.id, mediaId))
  expect(row).toMatchObject({ status: 'pending', attachment_managed: true })
})

it('releases an expired reservation it renewed when confirming the promote fails', async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#0f1e2d' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: bytes.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'promote-expired-reservation',
    prompt: 'expired reservation',
    output_retention: 'candidate',
  })
  const { request_id: id } = await submitted.json()
  await runTask(id)
  const now = Date.now()
  const mediaId = 'expired-reservation-promote'
  await db.insert(schema.media_objects).values({
    id: mediaId,
    user_id: 'owner',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    content_type: 'image/png',
    status: 'pending',
    attachment_managed: false,
    reserved_bytes: bytes.length,
    staging_key: `staging/owner/${mediaId}`,
    expires_at: now - 1_000,
    created_at: now - 60_000,
    updated_at: now - 60_000,
  })
  durable.publicationUnavailable = true
  const failed = await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })
  expect(failed.status).toBe(503)
  expect(await failed.json()).toMatchObject({ retryable: true })
  expect(await db.select().from(schema.generation_records)).toEqual([])
  expect(
    await db.select().from(schema.media_objects).where(eq(schema.media_objects.id, mediaId)),
  ).toEqual([])
})

it('does not retag studio or agent generations when promote is called', async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#445566' } })
    .png()
    .toBuffer()
  setUpstreamFetchForTesting((async () =>
    Response.json({ data: [{ b64_json: bytes.toString('base64') }] })) as NonNullable<
    Parameters<typeof setUpstreamFetchForTesting>[0]
  >)
  const submitted = await request('/v1/queue/openai-compat/gpt-image-2/submit', deviceA, {
    ...input,
    client_request_id: 'studio-keep',
    prompt: 'studio stays',
  })
  const { request_id: id } = await submitted.json()
  await runTask(id)
  expect(
    (await request(`/api/generations/${id}/promote`, deviceB, { outputIndex: 0 })).status,
  ).toBe(404)
  expect((await (await request(`/api/generations/${id}`, deviceB)).json()).source).toEqual({
    kind: 'studio',
  })

  const agentId = '33333333-3333-4333-8333-333333333333'
  await insertTestTasks(db, {
    id: agentId,
    provider: 'openai-compat',
    model: 'gpt-image-2',
    status: 'completed',
    user_id: 'owner',
    submitted_at: Date.now(),
    completed_at: Date.now(),
    agent_conversation_id: 'conversation',
    agent_turn_id: 'turn',
    request_payload: { prompt: 'agent candidate', output_retention: 'candidate' },
    result_payload: { data: [{ b64_json: bytes.toString('base64') }] },
  })
  expect(
    (await request(`/api/generations/${agentId}/promote`, deviceB, { outputIndex: 0 })).status,
  ).toBe(404)
})

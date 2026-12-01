import { afterAll, beforeEach, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { resetTestDatabase } from '@image-playground/db/testing'
import { PROJECT_DOCUMENT_MAX_BYTES, PROJECT_ELEMENT_MAX_COUNT } from '@image-playground/shared'
import { eq, sql } from 'drizzle-orm'

process.env.PORT = '0'
process.env.CORS_ALLOWED_ORIGINS = 'https://app.example.com'
process.env.DATABASE_URL = await resetTestDatabase('bff_cloud_projects')
process.env.OPERATOR_CONFIG_FILE = resolve(import.meta.dir, '../projects-operator-config.json')

const { app } = await import('../../app')
const { config } = await import('../../config')
const { close, db, schema } = await import('../../db/client')
const { createUserSession, USER_SESSION_COOKIE } = await import('../../lib/user-session')

let deviceA: string
let deviceB: string
beforeEach(async () => {
  await db.delete(schema.users)
  const now = Date.now()
  await db.insert(schema.users).values({
    id: 'project-owner',
    username: 'project-owner',
    password_hash: 'fixture-hash',
    status: 'active',
    created_at: now,
    updated_at: now,
  })
  const session = async () =>
    `${USER_SESSION_COOKIE}=${await db.transaction((tx) => createUserSession('project-owner', tx))}`
  deviceA = await session()
  deviceB = await session()
})
afterAll(close)

const document = {
  version: 1,
  elements: [
    {
      id: 'title',
      type: 'text',
      x: 120,
      y: -30,
      text: '夏日海报',
      fontSize: 64,
      fill: '#ef4444',
      width: 300,
      height: 80,
    },
  ],
}

function request(path: string, cookie: string, body?: unknown) {
  return app.handle(
    new Request(`http://localhost/api/projects${path}`, {
      method: body ? 'PUT' : 'GET',
      headers: { cookie, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  )
}

it('同一用户的另一设备恢复文字画布与名称，目录不携带场景', async () => {
  const id = crypto.randomUUID()
  const saved = await request(`/${id}`, deviceA, {
    requestId: crypto.randomUUID(),
    baseRevision: 0,
    name: '海报项目',
    document,
  })
  expect(saved.status).toBe(200)
  expect(await saved.json()).toMatchObject({ id, name: '海报项目', revision: 1 })
  const reopened = await request(`/${id}`, deviceB)
  expect(reopened.status).toBe(200)
  expect(await reopened.json()).toMatchObject({ id, name: '海报项目', revision: 1, document })
  const list = await (await request('', deviceB)).json()
  expect(list.projects).toHaveLength(1)
  expect(list.projects[0]).toMatchObject({ id, name: '海报项目' })
  expect(list.projects[0]).not.toHaveProperty('document')
})

it('画布类型建项目时定死，后来的写入改不动它', async () => {
  const id = crypto.randomUUID()
  const created = await request(`/${id}`, deviceA, {
    requestId: crypto.randomUUID(),
    baseRevision: 0,
    name: '视频画布',
    document: { ...document, kind: 'video' },
  })
  expect(created.status).toBe(200)
  const rewritten = await request(`/${id}`, deviceA, {
    requestId: crypto.randomUUID(),
    baseRevision: 1,
    name: '视频画布',
    document: { ...document, kind: 'image' },
  })
  expect(rewritten.status).toBe(200)
  expect((await (await request(`/${id}`, deviceB)).json()).document.kind).toBe('video')

  // 这个字段是后加的：不带它的项目一直是图片画布，也不会凭空长出一个。
  const legacy = crypto.randomUUID()
  await request(`/${legacy}`, deviceA, {
    requestId: crypto.randomUUID(),
    baseRevision: 0,
    name: '老项目',
    document,
  })
  await request(`/${legacy}`, deviceA, {
    requestId: crypto.randomUUID(),
    baseRevision: 1,
    name: '老项目',
    document: { ...document, kind: 'video' },
  })
  expect((await (await request(`/${legacy}`, deviceB)).json()).document).not.toHaveProperty('kind')
})

it('新前端可读取对话和画布身份，老前端继续收到旧格式文档', async () => {
  const id = crypto.randomUUID()
  const sourceProjectId = crypto.randomUUID()
  const created = await request(`/${id}`, deviceA, {
    requestId: crypto.randomUUID(),
    baseRevision: 0,
    name: '衍生画布',
    document: { ...document, experience: 'canvas', sourceProjectId },
  })
  expect(created.status).toBe(200)
  const modern = await (await request(`/${id}?identity=1`, deviceB)).json()
  expect(modern.document).toMatchObject({ experience: 'canvas', sourceProjectId })
  const legacy = await (await request(`/${id}`, deviceB)).json()
  expect(legacy.document).not.toHaveProperty('experience')
  expect(legacy.document).not.toHaveProperty('sourceProjectId')
  const list = await (await request('', deviceB)).json()
  expect(list.projects[0]).toMatchObject({ id, experience: 'canvas', sourceProjectId })

  // 旧前端保存后仍保留身份，随后新前端继续能取回。
  await request(`/${id}`, deviceA, {
    requestId: crypto.randomUUID(),
    baseRevision: 1,
    name: '衍生画布',
    document,
  })
  const afterLegacyWrite = await (await request(`/${id}?identity=1`, deviceB)).json()
  expect(afterLegacyWrite.document).toMatchObject({ experience: 'canvas', sourceProjectId })
})

it('拒绝不完整媒体、未知格式及超出边界的结构，保留原文档', async () => {
  const id = crypto.randomUUID()
  const write = (doc: unknown) =>
    request(`/${id}`, deviceA, {
      requestId: crypto.randomUUID(),
      baseRevision: 0,
      name: '结构校验',
      document: doc,
    })
  for (const invalid of [
    { version: 2, elements: [] },
    { version: 1, elements: [{ id: 'image', type: 'image', fileId: 'local-only' }] },
    { version: 1, elements: [document.elements[0], document.elements[0]] },
    { version: 1, elements: [{ ...document.elements[0], x: 'broken' }] },
    { version: 1, elements: [{ ...document.elements[0], text: 'x'.repeat(10001) }] },
    { version: 1, elements: [], files: { secret: 'data:image/png;base64,AAAA' } },
  ]) {
    expect((await write(invalid)).status).toBe(400)
  }
  expect((await request(`/${id}`, deviceB)).status).toBe(404)
})

it('并发旧版本只有一份写入成功，重复请求重放原确认且不能复用请求身份改内容', async () => {
  const id = crypto.randomUUID()
  const original = { requestId: crypto.randomUUID(), baseRevision: 0, name: '原项目', document }
  const first = await (await request(`/${id}`, deviceA, original)).json()
  const competing = await Promise.all([
    request(`/${id}`, deviceA, {
      ...original,
      requestId: crypto.randomUUID(),
      baseRevision: 1,
      name: '设备 A',
    }),
    request(`/${id}`, deviceB, {
      ...original,
      requestId: crypto.randomUUID(),
      baseRevision: 1,
      name: '设备 B',
    }),
  ])
  expect(competing.map((one) => one.status).sort()).toEqual([200, 409])
  expect(await (await request(`/${id}`, deviceA, original)).json()).toEqual(first)
  expect((await request(`/${id}`, deviceA, { ...original, name: '偷换请求' })).status).toBe(409)
  expect(await (await request(`/${id}`, deviceB)).json()).toMatchObject({ revision: 2 })
})

it('项目只归所有者，匿名和其他用户不能读取或覆盖，不能伪造归属字段', async () => {
  const id = crypto.randomUUID()
  const write = { requestId: crypto.randomUUID(), baseRevision: 0, name: '私有项目', document }
  await request(`/${id}`, deviceA, write)
  const now = Date.now()
  await db.insert(schema.users).values({
    id: 'outsider',
    username: 'outsider',
    password_hash: 'fixture',
    status: 'active',
    created_at: now,
    updated_at: now,
  })
  const stranger = `${USER_SESSION_COOKIE}=${await db.transaction((tx) => createUserSession('outsider', tx))}`
  expect((await request(`/${id}`, '')).status).toBe(401)
  expect((await request(`/${id}`, '', write)).status).toBe(401)
  expect((await request(`/${id}`, stranger)).status).toBe(404)
  expect((await request(`/${id}`, stranger, write)).status).toBe(404)
  expect(await (await request('', stranger)).json()).toMatchObject({ projects: [] })
  expect(
    (await request(`/${crypto.randomUUID()}`, deviceA, { ...write, user_id: 'outsider' })).status,
  ).toBe(400)
  expect(await (await request(`/${id}`, deviceB)).json()).toMatchObject({
    revision: 1,
    name: '私有项目',
  })
})

it('目录分页有上界且只返回摘要，结构总字节与元素数有界', async () => {
  for (let n = 0; n < 3; n++)
    await request(`/${crypto.randomUUID()}`, deviceA, {
      requestId: crypto.randomUUID(),
      baseRevision: 0,
      name: `项目 ${n}`,
      document,
    })
  const page = await (await request('?limit=2', deviceB)).json()
  expect(page.projects).toHaveLength(2)
  const second = await (await request(`?limit=2&cursor=${page.nextCursor}`, deviceB)).json()
  expect(second.projects).toHaveLength(1)
  expect(second.nextCursor).toBeNull()
  expect(
    new Set([...page.projects, ...second.projects].map((one: { id: string }) => one.id)).size,
  ).toBe(3)
  for (const query of ['?limit=0', '?limit=101', '?limit=1.5', '?cursor=bad'])
    expect((await request(query, deviceB)).status).toBe(400)
  const id = crypto.randomUUID()
  const write = (elements: unknown[]) =>
    request(`/${id}`, deviceA, {
      requestId: crypto.randomUUID(),
      baseRevision: 0,
      name: '超限',
      document: { version: 1, elements },
    })
  expect(
    (
      await write(
        Array.from({ length: PROJECT_ELEMENT_MAX_COUNT + 1 }, (_, i) => ({
          ...document.elements[0],
          id: `e${i}`,
        })),
      )
    ).status,
  ).toBe(400)
  const tooBig = Array.from({ length: 60 }, (_, i) => ({
    ...document.elements[0],
    id: `e${i}`,
    text: 'x'.repeat(10000),
  }))
  expect(JSON.stringify(tooBig).length).toBeGreaterThan(PROJECT_DOCUMENT_MAX_BYTES)
  expect((await write(tooBig)).status).toBe(400)
  expect((await request(`/${id}`, deviceB)).status).toBe(404)
})

it('并发创建不能突破用户项目数量配额，原有项目仍可编辑', async () => {
  const write = { requestId: crypto.randomUUID(), baseRevision: 0, name: '容量测试', document }
  const original = crypto.randomUUID()
  await request(`/${original}`, deviceA, write)
  const results = await Promise.all(
    Array.from({ length: 3 }, () =>
      request(`/${crypto.randomUUID()}`, deviceB, { ...write, requestId: crypto.randomUUID() }),
    ),
  )
  expect(results.map((one) => one.status).sort()).toEqual([200, 200, 413])
  expect(
    (
      await request(`/${original}`, deviceA, {
        ...write,
        requestId: crypto.randomUUID(),
        baseRevision: 1,
        name: '已重命名',
      })
    ).status,
  ).toBe(200)
  expect((await (await request('', deviceB)).json()).projects).toHaveLength(3)
})

it('单击画笔产生的圆点可连同文字恢复，箭头仍需两个端点', async () => {
  const id = crypto.randomUUID()
  const dot = { id: 'dot', type: 'freedraw', points: [20, 30], stroke: '#ef4444', strokeWidth: 12 }
  const body = {
    requestId: crypto.randomUUID(),
    baseRevision: 0,
    name: '圆点标注',
    document: { version: 1, elements: [document.elements[0], dot] },
  }
  expect((await request(`/${id}`, deviceA, body)).status).toBe(200)
  expect((await (await request(`/${id}`, deviceB)).json()).document.elements).toEqual([
    document.elements[0],
    dot,
  ])
  expect(
    (
      await request(`/${id}`, deviceA, {
        ...body,
        requestId: crypto.randomUUID(),
        baseRevision: 1,
        document: { version: 1, elements: [{ ...dot, type: 'arrow' }] },
      })
    ).status,
  ).toBe(400)
})

it('另一设备删除后旧请求不复活项目，回收恢复保留内容并使旧修订失效', async () => {
  const id = crypto.randomUUID()
  const original = { requestId: crypto.randomUUID(), baseRevision: 0, name: '回收项目', document }
  await request(`/${id}`, deviceA, original)
  const lifecycle = (action: 'delete' | 'restore', cookie = deviceB) =>
    app.handle(
      new Request(`http://localhost/api/projects/${id}${action === 'restore' ? '/restore' : ''}`, {
        method: action === 'restore' ? 'POST' : 'DELETE',
        headers: { cookie },
      }),
    )
  expect((await lifecycle('delete')).status).toBe(200)
  expect((await request('', deviceA)).status).toBe(200)
  expect((await (await request('', deviceA)).json()).projects).toHaveLength(0)
  expect((await request(`/${id}`, deviceA)).status).toBe(410)
  expect((await request(`/${id}`, deviceA, original)).status).toBe(410)
  const trash = await (await request('/trash', deviceA)).json()
  expect(trash.projects).toHaveLength(1)
  expect(trash.projects[0]).toMatchObject({ id, name: '回收项目' })
  expect(trash.projects[0].restoreUntil - trash.projects[0].deletedAt).toBe(30 * 86400000)
  expect((await lifecycle('restore', '')).status).toBe(401)
  expect((await lifecycle('restore')).status).toBe(200)
  expect(await (await request(`/${id}`, deviceA)).json()).toMatchObject({
    id,
    document,
    revision: 3,
  })
  expect((await request(`/${id}`, deviceA, original)).status).toBe(409)
  expect((await (await request('/trash', deviceA)).json()).projects).toHaveLength(0)
})

it('回收项目不占数量配额、恢复时重新检查；过期项目不可恢复，旧目录游标仍返回墓碑', async () => {
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()].sort()
  const write = { requestId: crypto.randomUUID(), baseRevision: 0, name: '容量', document }
  for (const id of ids)
    await request(`/${id}`, deviceA, { ...write, requestId: crypto.randomUUID() })
  const before = await (await request('?limit=1', deviceA)).json()
  const id = ids[0]!
  expect(
    (
      await app.handle(
        new Request(`http://localhost/api/projects/${id}`, {
          method: 'DELETE',
          headers: { cookie: deviceB },
        }),
      )
    ).status,
  ).toBe(200)
  // BUG-52：删掉的项目不再占位置，删一个就能再建一个；满额时恢复要拒绝，不然会超出上限。
  expect((await request(`/${crypto.randomUUID()}`, deviceA, write)).status).toBe(200)
  expect((await request(`/${crypto.randomUUID()}`, deviceA, write)).status).toBe(413)
  const full = await app.handle(
    new Request(`http://localhost/api/projects/${id}/restore`, {
      method: 'POST',
      headers: { cookie: deviceB },
    }),
  )
  expect(full.status).toBe(413)
  expect((await full.json()).error).toBe('project_quota_exceeded')
  await db
    .update(schema.canvas_projects)
    .set({ restore_until: Date.now() - 1000 })
    .where(eq(schema.canvas_projects.id, id))
  expect(
    (
      await app.handle(
        new Request(`http://localhost/api/projects/${id}/restore`, {
          method: 'POST',
          headers: { cookie: deviceB },
        }),
      )
    ).status,
  ).toBe(410)
  expect((await request(`/${id}`, deviceA, write)).status).toBe(410)
  expect((await (await request('/trash', deviceA)).json()).projects).toHaveLength(0)
  const continued = await (await request(`?cursor=${before.nextCursor}`, deviceA)).json()
  expect(continued.deletedIds).toContain(id)
  expect(continued.projects.map((one: { id: string }) => one.id)).not.toContain(id)
})

it('chat projects without a canvas cover fall back to the latest generated image', async () => {
  const id = crypto.randomUUID()
  await request(`/${id}`, deviceA, {
    requestId: crypto.randomUUID(),
    baseRevision: 0,
    name: 'chat',
    document: { version: 1, elements: [], experience: 'chat' },
  })
  const now = Date.now()
  const conversationId = crypto.randomUUID()
  await db.insert(schema.agent_conversations).values({
    id: conversationId,
    user_id: 'project-owner',
    title: 'chat',
    created_at: now,
    updated_at: now,
  })
  await db
    .update(schema.canvas_projects)
    .set({ conversation_id: conversationId })
    .where(eq(schema.canvas_projects.id, id))
  const media = (mediaId: string, contentType: string) => ({
    id: mediaId,
    user_id: 'project-owner',
    sha256: mediaId,
    bytes: 1,
    content_type: contentType,
    status: 'ready' as const,
    reserved_bytes: 1,
    staging_key: `staging/${mediaId}`,
    expires_at: now + 60_000,
    created_at: now,
    updated_at: now,
  })
  await db
    .insert(schema.media_objects)
    .values([
      media('older-output', 'image/png'),
      media('newer-input', 'image/png'),
      media('newer-output', 'image/webp'),
    ])
  const record = (recordId: string, createdAt: number, deletedAt: number | null = null) => ({
    id: recordId,
    user_id: 'project-owner',
    provider: 'openai',
    model: 'gpt-image-2',
    status: 'completed' as const,
    prompt: 'mug',
    created_at: createdAt,
    revision: 1n,
    deleted_at: deletedAt,
    source: { kind: 'agent' as const, conversationId, turnId: 'turn', projectId: id },
  })
  await db
    .insert(schema.generation_records)
    .values([
      record('gen-old', now - 2),
      record('gen-new', now - 1),
      record('gen-hidden', now, now),
    ])
  await db.insert(schema.generation_images).values([
    { generation_id: 'gen-old', role: 'output', position: 0, media_id: 'older-output' },
    { generation_id: 'gen-new', role: 'input', position: 0, media_id: 'newer-input' },
    { generation_id: 'gen-new', role: 'output', position: 0, media_id: 'newer-output' },
    { generation_id: 'gen-hidden', role: 'output', position: 0, media_id: 'older-output' },
  ])

  const list = await (await request('', deviceB)).json()
  expect(list.projects.find((one: { id: string }) => one.id === id).coverMediaId).toBe(
    'newer-output',
  )
})

it('按最近更新翻页：复合游标不重不漏，第一页带总数与增量删除', async () => {
  // 测试配置每人最多 3 个项目（sync:user-projects），正好建满。
  const ids = Array.from({ length: 3 }, () => crypto.randomUUID())
  for (const [n, id] of ids.entries()) {
    const created = await request(`/${id}`, deviceA, {
      requestId: crypto.randomUUID(),
      baseRevision: 0,
      name: `项目 ${n}`,
      document: n < 2 ? { version: 1, elements: [], experience: 'chat' } : document,
    })
    expect(created.status).toBe(200)
  }
  // 两个同一时刻：同毫秒的靠 id 倒序分先后，每页一条，游标正好落在并列中间也不能丢。
  const stamps = [1000, 3000, 3000]
  for (const [n, id] of ids.entries())
    await db
      .update(schema.canvas_projects)
      .set({ updated_at: stamps[n]! })
      .where(eq(schema.canvas_projects.id, id))
  // 库里也可能有带微秒的时间（别处用 SQL 写的）：同一毫秒内仍按 id 倒序算并列，不被游标跳过。
  await db.execute(
    sql`UPDATE canvas_projects SET updated_at = to_timestamp(3.0004) WHERE id = ${ids[2]!}`,
  )
  const expected = ids
    .map((id, n) => ({ id, updatedAt: stamps[n]! }))
    .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1))
    .map((one) => one.id)

  const first = await (await request('?order=recent&limit=1', deviceB)).json()
  expect(first.totals).toEqual({ all: 3, chat: 2, limit: 3 })
  expect(first.deletedIds).toEqual([])
  expect(typeof first.deletedThrough).toBe('number')
  const seen = first.projects.map((one: { id: string }) => one.id)
  let cursor = first.nextCursor
  while (cursor) {
    const page = await (
      await request(`?order=recent&limit=1&cursor=${encodeURIComponent(cursor)}`, deviceB)
    ).json()
    expect(page).not.toHaveProperty('totals')
    expect(page).not.toHaveProperty('deletedIds')
    seen.push(...page.projects.map((one: { id: string }) => one.id))
    cursor = page.nextCursor
  }
  expect(seen).toEqual(expected)

  for (const bad of ['bad', 'W10', Buffer.from('[1,"x"]').toString('base64url')])
    expect((await request(`?order=recent&cursor=${bad}`, deviceB)).status).toBe(400)
  expect((await request('?order=oldest', deviceB)).status).toBe(400)

  const remove = (id: string) =>
    app.handle(
      new Request(`http://localhost/api/projects/${id}`, {
        method: 'DELETE',
        headers: { cookie: deviceA },
      }),
    )
  expect((await remove(ids[0]!)).status).toBe(200)
  const all = await (await request('?order=recent', deviceB)).json()
  expect(all.deletedIds).toEqual([ids[0]])
  expect(all.totals).toEqual({ all: 2, chat: 1, limit: 3 })
  // 截止时间往回留了余量；把这条删除挪到余量之前，模拟「上次已经下发过」。
  await db
    .update(schema.canvas_projects)
    .set({ deleted_at: all.deletedThrough - 1 })
    .where(eq(schema.canvas_projects.id, ids[0]!))
  // 只回上次截止之后删的：先前那条不再重复下发。
  const quiet = await (
    await request(`?order=recent&deletedSince=${all.deletedThrough}`, deviceB)
  ).json()
  expect(quiet.deletedIds).toEqual([])
  expect((await remove(ids[1]!)).status).toBe(200)
  const next = await (
    await request(`?order=recent&deletedSince=${all.deletedThrough}`, deviceB)
  ).json()
  expect(next.deletedIds).toEqual([ids[1]])
  expect(next.projects.map((one: { id: string }) => one.id)).not.toContain(ids[1])
  // 旧客户端不带 order 的格式不变：每页都给全部墓碑，游标仍是 id。
  const legacy = await (await request('', deviceB)).json()
  expect(new Set(legacy.deletedIds)).toEqual(new Set([ids[0], ids[1]]))
  expect(legacy).not.toHaveProperty('totals')
})

it('没出图的对话卡带首条消息摘要；只出过视频的对话拿视频当封面', async () => {
  const now = Date.now()
  const chat = async (name: string) => {
    const id = crypto.randomUUID()
    const conversationId = crypto.randomUUID()
    await request(`/${id}`, deviceA, {
      requestId: crypto.randomUUID(),
      baseRevision: 0,
      name,
      document: { version: 1, elements: [], experience: 'chat' },
    })
    await db.insert(schema.agent_conversations).values({
      id: conversationId,
      user_id: 'project-owner',
      title: name,
      created_at: now,
      updated_at: now,
    })
    await db
      .update(schema.canvas_projects)
      .set({ conversation_id: conversationId })
      .where(eq(schema.canvas_projects.id, id))
    return { id, conversationId }
  }
  const text = await chat('text-only')
  const video = await chat('video-only')
  const mixed = await chat('mixed')
  const long = '做一个 6 秒、16:9 的无对白写实短片'.repeat(10)
  await db.insert(schema.agent_messages).values([
    {
      conversation_id: text.conversationId,
      id: 'm2',
      turn_id: 't2',
      seq: 2,
      role: 'user',
      content: [{ type: 'text', text: '第二条' }],
      created_at: now,
    },
    {
      conversation_id: text.conversationId,
      id: 'm0',
      turn_id: 't1',
      seq: 0,
      role: 'assistant',
      content: [{ type: 'text', text: '助手' }],
      created_at: now,
    },
    {
      conversation_id: text.conversationId,
      id: 'm1',
      turn_id: 't1',
      seq: 1,
      role: 'user',
      content: [{ type: 'text', text: `  ${long}\n` }],
      created_at: now,
    },
    {
      conversation_id: video.conversationId,
      id: 'v1',
      turn_id: 't1',
      seq: 0,
      role: 'user',
      content: [{ type: 'text', text: '出一段视频' }],
      created_at: now,
    },
  ])
  const media = (mediaId: string, contentType: string) => ({
    id: mediaId,
    user_id: 'project-owner',
    sha256: mediaId,
    bytes: 1,
    content_type: contentType,
    status: 'ready' as const,
    reserved_bytes: 1,
    staging_key: `staging/${mediaId}`,
    expires_at: now + 60_000,
    created_at: now,
    updated_at: now,
  })
  await db
    .insert(schema.media_objects)
    .values([
      media('clip', 'video/mp4'),
      media('mixed-image', 'image/png'),
      media('mixed-clip', 'video/mp4'),
    ])
  const record = (recordId: string, conversationId: string, projectId: string, at: number) => ({
    id: recordId,
    user_id: 'project-owner',
    provider: 'openai',
    model: 'video',
    status: 'completed' as const,
    prompt: 'clip',
    created_at: at,
    revision: 1n,
    source: { kind: 'agent' as const, conversationId, turnId: 'turn', projectId },
  })
  await db
    .insert(schema.generation_records)
    .values([
      record('gen-clip', video.conversationId, video.id, now),
      record('gen-mixed-image', mixed.conversationId, mixed.id, now - 1),
      record('gen-mixed-clip', mixed.conversationId, mixed.id, now),
    ])
  await db.insert(schema.generation_images).values([
    { generation_id: 'gen-clip', role: 'output', position: 0, media_id: 'clip' },
    { generation_id: 'gen-mixed-image', role: 'output', position: 0, media_id: 'mixed-image' },
    { generation_id: 'gen-mixed-clip', role: 'output', position: 0, media_id: 'mixed-clip' },
  ])

  const page = await (await request('?order=recent', deviceB)).json()
  const find = (id: string) => page.projects.find((one: { id: string }) => one.id === id)
  expect(find(text.id).coverMediaId).toBeNull()
  expect(find(text.id).summary).toBe(`${long.slice(0, 79)}…`)
  expect(find(video.id)).toMatchObject({ coverMediaId: 'clip', coverIsVideo: true })
  expect(find(video.id)).not.toHaveProperty('summary')
  expect(find(mixed.id).coverMediaId).toBe('mixed-image')
  expect(find(mixed.id)).not.toHaveProperty('coverIsVideo')
})

it('sync:user-projects 为 0 时不限制项目数；满额 413 附带当前数量与上限', async () => {
  const quotas = config.operator.quotas as { 'sync:user-projects': number }
  const previous = quotas['sync:user-projects']
  try {
    for (let i = 0; i < 3; i++) {
      const created = await request(`/${crypto.randomUUID()}`, deviceA, {
        requestId: crypto.randomUUID(),
        baseRevision: 0,
        name: `p-${i}`,
        document,
      })
      expect(created.status).toBe(200)
    }
    const blocked = await request(`/${crypto.randomUUID()}`, deviceA, {
      requestId: crypto.randomUUID(),
      baseRevision: 0,
      name: 'p-blocked',
      document,
    })
    expect(blocked.status).toBe(413)
    expect(await blocked.json()).toEqual({
      error: 'project_quota_exceeded',
      count: 3,
      limit: 3,
    })

    quotas['sync:user-projects'] = 0
    const unlimited = await request(`/${crypto.randomUUID()}`, deviceA, {
      requestId: crypto.randomUUID(),
      baseRevision: 0,
      name: 'p-unlimited',
      document,
    })
    expect(unlimited.status).toBe(200)
    const page = await (await request('?order=recent', deviceA)).json()
    expect(page.totals).toEqual({ all: 4, chat: 0, limit: 0 })
  } finally {
    quotas['sync:user-projects'] = previous
  }
})

it('POST /api/projects/batch-delete 批量移入回收站：跳过运行中、幂等处理已删项并释放额度', async () => {
  const now = Date.now()
  const ids = Array.from({ length: 3 }, () => crypto.randomUUID())
  for (const [n, id] of ids.entries()) {
    const created = await request(`/${id}`, deviceA, {
      requestId: crypto.randomUUID(),
      baseRevision: 0,
      name: `batch-${n}`,
      document,
    })
    expect(created.status).toBe(200)
  }
  const busyConversationId = crypto.randomUUID()
  await db.insert(schema.agent_conversations).values({
    id: busyConversationId,
    user_id: 'project-owner',
    title: 'busy',
    created_at: now,
    updated_at: now,
  })
  await db
    .update(schema.canvas_projects)
    .set({ conversation_id: busyConversationId })
    .where(eq(schema.canvas_projects.id, ids[1]!))
  await db.insert(schema.tasks).values({
    id: crypto.randomUUID(),
    kind: 'queue',
    provider: 'openai-compat',
    model: 'gpt-image-2',
    status: 'in_progress',
    user_id: 'project-owner',
    agent_conversation_id: busyConversationId,
    submitted_at: now,
  })

  const missingId = crypto.randomUUID()
  const res = await app.handle(
    new Request('http://localhost/api/projects/batch-delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: deviceA },
      body: JSON.stringify({ ids: [ids[0], ids[1], ids[2], ids[0], missingId] }),
    }),
  )
  expect(res.status).toBe(200)
  const body = await res.json()
  expect(new Set(body.deletedIds)).toEqual(new Set([ids[0], ids[2]]))
  expect(body.busyIds).toEqual([ids[1]])
  expect(body.notFoundIds).toEqual([missingId])

  // 重复批量删已删除的项目保持幂等，并立即释放名额允许新建。
  const replay = await app.handle(
    new Request('http://localhost/api/projects/batch-delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: deviceA },
      body: JSON.stringify({ ids: [ids[0]] }),
    }),
  )
  expect(replay.status).toBe(200)
  expect(await replay.json()).toEqual({ deletedIds: [ids[0]], busyIds: [], notFoundIds: [] })

  const createdAfter = await request(`/${crypto.randomUUID()}`, deviceA, {
    requestId: crypto.randomUUID(),
    baseRevision: 0,
    name: 'after-batch',
    document,
  })
  expect(createdAfter.status).toBe(200)
})

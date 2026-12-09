import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createHash, randomFillSync } from 'node:crypto'
import { resolve } from 'node:path'
import { resetTestDatabase } from '@image-playground/db/testing'
import sharp from 'sharp'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'

process.env.PORT = '0'
process.env.CORS_ALLOWED_ORIGINS = 'https://app.example.com'
process.env.DATABASE_URL = await resetTestDatabase('bff_project_media')
process.env.OPERATOR_CONFIG_FILE = resolve(import.meta.dir, '../project-media-operator-config.json')
const { app } = await import('../../app')
const { db, schema, close } = await import('../../db/client')
const { createUserSession, USER_SESSION_COOKIE } = await import('../../lib/user-session')
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')

class MediaStorage extends InMemoryObjectStore {
  sign(key: string, method: 'GET' | 'PUT', _contentType?: string) {
    return `https://storage.example.test/${key}?method=${method}`
  }
}
let storage: MediaStorage
let deviceA: string
let deviceB: string
let stranger: string
beforeEach(async () => {
  await db.delete(schema.users)
  storage = new MediaStorage()
  setDurableMediaStoreForTesting(storage)
  for (const id of ['media-owner', 'media-stranger']) {
    const now = Date.now()
    await db.insert(schema.users).values({
      id,
      username: id,
      password_hash: 'fixture',
      status: 'active',
      created_at: now,
      updated_at: now,
    })
  }
  const session = async (id: string) =>
    `${USER_SESSION_COOKIE}=${await db.transaction((tx) => createUserSession(id, tx))}`
  deviceA = await session('media-owner')
  deviceB = await session('media-owner')
  stranger = await session('media-stranger')
})
afterAll(close)
function request(path: string, cookie: string, body?: unknown, method = body ? 'POST' : 'GET') {
  return app.handle(
    new Request(`http://localhost/api/${path}`, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  )
}
const key = (url: string) => new URL(url).pathname.slice(1)

it('五张并发上传确认排队完成，存储读取四张并行、第五张排队', async () => {
  const { config } = await import('../../config')
  const previousOperator = config.operator
  config.operator = {
    ...previousOperator,
    quotas: { ...previousOperator.quotas, 'sync:user-media-bytes': 4 * 1024 * 1024 },
  }
  let release!: () => void
  let secondStarted!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const overlap = new Promise<void>((resolve) => {
    secondStarted = resolve
  })
  let active = 0
  let peak = 0
  const originalRead = storage.readUpTo.bind(storage)
  let completions: Promise<Response>[] = []
  try {
    const readyBytes = await sharp({
      create: { width: 4, height: 4, channels: 4, background: '#abcdef' },
    })
      .png()
      .toBuffer()
    const readyUpload = await (
      await request('media/uploads', deviceA, {
        bytes: readyBytes.length,
        contentType: 'image/png',
        sha256: createHash('sha256').update(readyBytes).digest('hex'),
      })
    ).json()
    await storage.write(key(readyUpload.uploadUrl), readyBytes, 'image/png')
    expect((await request(`media/${readyUpload.id}/complete`, deviceA, {})).status).toBe(200)
    storage.readUpTo = async (path, maxBytes) => {
      if (!path.startsWith('staging/')) return originalRead(path, maxBytes)
      peak = Math.max(peak, ++active)
      if (active === 4) secondStarted()
      try {
        await blocked
        return await originalRead(path, maxBytes)
      } finally {
        active--
      }
    }
    const uploads: { id: string; bytes: Buffer }[] = []
    for (const color of ['#110000', '#220000', '#330000', '#440000', '#550000']) {
      const bytes = await sharp({
        create: { width: 32, height: 24, channels: 4, background: color },
      })
        .png()
        .toBuffer()
      const reserved = await request('media/uploads', deviceA, {
        bytes: bytes.length,
        contentType: 'image/png',
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
      expect(reserved.status).toBe(200)
      const upload = await reserved.json()
      await storage.write(key(upload.uploadUrl), bytes, 'image/png')
      uploads.push({ id: upload.id, bytes })
    }
    completions = uploads.map((upload) => request(`media/${upload.id}/complete`, deviceA, {}))
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        overlap,
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('storage operations did not overlap')), 2000)
        }),
      ])
    } finally {
      clearTimeout(timeout)
    }
    const replay = await Promise.race([
      request(`media/${readyUpload.id}/complete`, deviceA, {}),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('ready confirmation waited for processing')),
          1000,
        )
      }),
    ]).finally(() => clearTimeout(timeout))
    expect(replay.status).toBe(200)
    // 第五张要等前面某一张让出位置；放开之前不会有第五个读取。
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(active).toBe(4)
    release()
    expect(peak).toBe(4)
    for (const [index, response] of (await Promise.all(completions)).entries()) {
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ id: uploads[index]!.id, status: 'ready' })
      const access = await (await request(`media/${uploads[index]!.id}/access`, deviceA)).json()
      expect(await storage.read(key(access.originalUrl))).toEqual(
        new Uint8Array(uploads[index]!.bytes),
      )
    }
  } finally {
    release()
    await Promise.allSettled(completions)
    config.operator = previousOperator
  }
})

it('大原件按字节限额排队：在途合计不超过两张最大原件', async () => {
  const { config } = await import('../../config')
  const previousOperator = config.operator
  const originalRead = storage.readUpTo.bind(storage)
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  let active = 0
  let peak = 0
  let completions: Promise<Response>[] = []
  try {
    config.operator = {
      ...previousOperator,
      quotas: { ...previousOperator.quotas, 'sync:user-media-bytes': 4 * 1024 * 1024 },
    }
    const uploads: { id: string; bytes: Buffer }[] = []
    for (const color of ['#010203', '#040506', '#070809']) {
      const bytes = await sharp({
        create: { width: 64, height: 48, channels: 4, background: color },
      })
        .png()
        .toBuffer()
      const reserved = await (
        await request('media/uploads', deviceA, {
          bytes: bytes.length,
          contentType: 'image/png',
          sha256: createHash('sha256').update(bytes).digest('hex'),
        })
      ).json()
      await storage.write(key(reserved.uploadUrl), bytes, 'image/png')
      uploads.push({ id: reserved.id, bytes })
    }
    // 单张上限恰好是最大那张：限额只放得下两张，第三张要等。
    config.operator = {
      ...config.operator,
      quotas: {
        ...config.operator.quotas,
        'sync:asset-image-bytes': Math.max(...uploads.map((upload) => upload.bytes.length)),
      },
    }
    storage.readUpTo = async (path, maxBytes) => {
      if (!path.startsWith('staging/')) return originalRead(path, maxBytes)
      peak = Math.max(peak, ++active)
      try {
        await blocked
        return await originalRead(path, maxBytes)
      } finally {
        active--
      }
    }
    completions = uploads.map((upload) => request(`media/${upload.id}/complete`, deviceA, {}))
    for (let attempt = 0; active < 2 && attempt < 200; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(active).toBe(2)
    release()
    for (const response of await Promise.all(completions)) expect(response.status).toBe(200)
    expect(peak).toBe(2)
  } finally {
    release()
    storage.readUpTo = originalRead
    await Promise.allSettled(completions)
    config.operator = previousOperator
  }
})

it('上传确认后另一设备恢复图片结构，原件直读且旧上传地址不能改写已确认图片', async () => {
  const bytes = await sharp({
    create: { width: 32, height: 24, channels: 4, background: '#cc4422' },
  })
    .png()
    .toBuffer()
  const descriptor = {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    contentType: 'image/png',
  }
  const reserved = await request('media/uploads', deviceA, descriptor)
  expect(reserved.status).toBe(200)
  const upload = await reserved.json()
  expect(upload.status).toBe('pending')
  const image = {
    id: 'photo',
    type: 'image',
    mediaId: upload.id,
    x: 4,
    y: -10,
    width: 320,
    height: 240,
    rotation: 15,
    name: '产品图',
    groupId: 'group-1',
    meta: { prompt: '橙色产品图' },
  }
  const projectId = crypto.randomUUID()
  const write = {
    requestId: crypto.randomUUID(),
    baseRevision: 0,
    name: '图片项目',
    document: { version: 1, elements: [image] },
  }
  expect((await request(`projects/${projectId}`, deviceA, write, 'PUT')).status).toBe(409)
  await storage.write(key(upload.uploadUrl), bytes, 'image/png')
  const completed = await request(`media/${upload.id}/complete`, deviceA, {})
  expect(completed.status).toBe(200)
  expect(await completed.json()).toMatchObject({
    id: upload.id,
    status: 'ready',
    width: 32,
    height: 24,
  })
  expect((await request(`projects/${projectId}`, deviceA, write, 'PUT')).status).toBe(200)
  expect(await (await request(`projects/${projectId}`, deviceB)).json()).toMatchObject({
    document: write.document,
  })
  const listed = await (await request('projects', deviceB)).json()
  expect(listed.projects[0]).toMatchObject({ coverMediaId: upload.id })
  expect(listed.projects[0]).not.toHaveProperty('document')
  const access = await (await request(`media/${upload.id}/access`, deviceB)).json()
  expect(new URL(access.originalUrl).origin).toBe('https://storage.example.test')
  expect(await storage.read(key(access.originalUrl))).toEqual(new Uint8Array(bytes))
  await storage.write(key(upload.uploadUrl), new Uint8Array([1, 2, 3]), 'image/png')
  expect(await storage.read(key(access.originalUrl))).toEqual(new Uint8Array(bytes))
  expect((await request(`media/${upload.id}/access`, stranger)).status).toBe(404)
  expect((await request(`media/${upload.id}/access`, '')).status).toBe(401)
  expect((await request(`media/${upload.id}/complete`, stranger, {})).status).toBe(404)
  expect(await (await request('media/uploads', deviceB, descriptor)).json()).toMatchObject({
    id: upload.id,
    status: 'ready',
  })
})

it('两设备并发预留不能超出总容量，同一内容重复预留不重复占用', async () => {
  const descriptor = { sha256: 'a'.repeat(64), bytes: 100, contentType: 'image/png' }
  const reservations = await Promise.all([
    request('media/uploads', deviceA, descriptor),
    request('media/uploads', deviceB, { ...descriptor, sha256: 'b'.repeat(64) }),
  ])
  expect(reservations.map((response) => response.status).sort()).toEqual([200, 413])
  const successful = await reservations.find((response) => response.status === 200)!.json()
  const replay = await request('media/uploads', deviceB, {
    ...descriptor,
    sha256: reservations[0]!.status === 200 ? descriptor.sha256 : 'b'.repeat(64),
  })
  expect(replay.status).toBe(200)
  expect(await replay.json()).toMatchObject({ id: successful.id })
})

it('真实内容、字节数和摘要必须全部匹配，失败不能让另一设备引用坏图片', async () => {
  const bytes = new Uint8Array([1, 2, 3])
  const descriptor = {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    contentType: 'image/png',
  }
  const upload = await (await request('media/uploads', deviceA, descriptor)).json()
  await storage.write(key(upload.uploadUrl), bytes, 'image/png')
  expect((await request(`media/${upload.id}/complete`, deviceA, {})).status).toBe(422)
  expect((await request(`media/${upload.id}/access`, deviceB)).status).toBe(409)
  await storage.write(key(upload.uploadUrl), new Uint8Array([4, 5, 6]), 'image/png')
  expect(await (await request(`media/${upload.id}/complete`, deviceA, {})).json()).toMatchObject({
    error: 'media_hash_mismatch',
  })
  await storage.write(key(upload.uploadUrl), new Uint8Array([1]), 'image/png')
  expect(await (await request(`media/${upload.id}/complete`, deviceA, {})).json()).toMatchObject({
    error: 'media_size_mismatch',
  })
  // 比登记的大：只读到「登记字节数 + 1」就能判定，不把整份客户端写入的对象读进内存。
  storage.events.length = 0
  await storage.write(key(upload.uploadUrl), new Uint8Array([1, 2, 3, 4, 5, 6]), 'image/png')
  expect(await (await request(`media/${upload.id}/complete`, deviceA, {})).json()).toMatchObject({
    error: 'media_size_mismatch',
  })
  expect(storage.events.filter((event) => event.includes('staging/'))).toEqual([
    `write:${key(upload.uploadUrl)}`,
    `readUpTo:${key(upload.uploadUrl)}:4`,
  ])
})

it('转正后删除 staging 原件失败只记日志，上传仍然成功，残留留给存储清扫', async () => {
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#654321' } })
    .png()
    .toBuffer()
  const upload = await (
    await request('media/uploads', deviceA, {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      contentType: 'image/png',
    })
  ).json()
  await storage.write(key(upload.uploadUrl), bytes, 'image/png')
  storage.deleteFailuresRemaining = 1
  const completed = await request(`media/${upload.id}/complete`, deviceA, {})
  expect(completed.status).toBe(200)
  expect(await completed.json()).toMatchObject({ status: 'ready' })
  expect(storage.deleteFailuresRemaining).toBe(0)
  expect(storage.objects.has(key(upload.uploadUrl))).toBe(true)
  expect((await request(`media/${upload.id}/access`, deviceA)).status).toBe(200)
})

it('EXIF 方向 6 的照片按显示宽高入库', async () => {
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#123456' } })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer()
  const upload = await (
    await request('media/uploads', deviceA, {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      contentType: 'image/jpeg',
    })
  ).json()
  await storage.write(key(upload.uploadUrl), bytes, 'image/jpeg')
  const completed = await request(`media/${upload.id}/complete`, deviceA, {})
  expect(completed.status).toBe(200)
  expect(await completed.json()).toMatchObject({ status: 'ready', width: 6, height: 8 })
  expect(storage.objects.has(key(upload.uploadUrl))).toBe(false)
})

it('修复前入库的 EXIF 方向 6 旧记录：再次上传撞上时按转正的预览纠正宽高，只纠正一次（BUG-43）', async () => {
  const bytes = await sharp({
    create: { width: 16, height: 12, channels: 3, background: '#654321' },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer()
  const descriptor = {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    contentType: 'image/jpeg',
  }
  const upload = await (await request('media/uploads', deviceA, descriptor)).json()
  await storage.write(key(upload.uploadUrl), bytes, 'image/jpeg')
  expect((await request(`media/${upload.id}/complete`, deviceA, {})).status).toBe(200)
  // 模拟修复前的那条记录：按原始像素记成横的，入库早于修复上线。
  const { eq } = await import('drizzle-orm')
  const legacyAt = Date.UTC(2026, 9, 20)
  await db
    .update(schema.media_objects)
    .set({ width: 16, height: 12, created_at: legacyAt, updated_at: legacyAt })
    .where(eq(schema.media_objects.id, upload.id))
  const again = await request('media/uploads', deviceB, descriptor)
  expect(again.status).toBe(200)
  expect(await again.json()).toMatchObject({
    id: upload.id,
    status: 'ready',
    width: 12,
    height: 16,
  })
  const [row] = await db
    .select()
    .from(schema.media_objects)
    .where(eq(schema.media_objects.id, upload.id))
  expect(row).toMatchObject({ width: 12, height: 16 })
  expect(row!.updated_at).toBeGreaterThan(legacyAt)
  // 已纠正（或修复后入库）的记录不再回读预览。
  const reads = storage.events.length
  expect(await (await request('media/uploads', deviceA, descriptor)).json()).toMatchObject({
    width: 12,
    height: 16,
  })
  expect(storage.events.slice(reads).filter((event) => event.startsWith('readUpTo:'))).toEqual([])
})

it('旧记录核对：回读临时失败的下次还会再核，并发两次都交回纠正后的宽高（BUG-43）', async () => {
  const bytes = await sharp({
    create: { width: 16, height: 12, channels: 3, background: '#335577' },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer()
  const descriptor = {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    contentType: 'image/jpeg',
  }
  const upload = await (await request('media/uploads', deviceA, descriptor)).json()
  await storage.write(key(upload.uploadUrl), bytes, 'image/jpeg')
  expect((await request(`media/${upload.id}/complete`, deviceA, {})).status).toBe(200)
  const { eq } = await import('drizzle-orm')
  // 只把入库时间改旧、updated_at 仍是新的：被别的更新前移过的旧记录也要核到。
  await db
    .update(schema.media_objects)
    .set({ width: 16, height: 12, created_at: Date.UTC(2026, 9, 20) })
    .where(eq(schema.media_objects.id, upload.id))
  const [stale] = await db
    .select()
    .from(schema.media_objects)
    .where(eq(schema.media_objects.id, upload.id))
  const failing = spyOn(storage, 'readUpTo').mockRejectedValueOnce(new Error('transient'))
  try {
    // 回读失败：照旧返回旧宽高，上传本身不失败。
    expect(await (await request('media/uploads', deviceB, descriptor)).json()).toMatchObject({
      width: 16,
      height: 12,
    })
  } finally {
    failing.mockRestore()
  }
  const [first, second] = await Promise.all([
    request('media/uploads', deviceA, descriptor).then((response) => response.json()),
    request('media/uploads', deviceB, descriptor).then((response) => response.json()),
  ])
  expect(first).toMatchObject({ width: 12, height: 16 })
  expect(second).toMatchObject({ width: 12, height: 16 })
  // 另一次请求在纠正之前读到的快照，核过之后拿到的是纠正后的宽高。
  const { withOrientedSize } = await import('../../lib/projectMedia')
  expect(await withOrientedSize(stale!)).toMatchObject({ width: 12, height: 16 })
})

it('修复前入库、朝向本来就对的旧记录不改', async () => {
  const bytes = await sharp({
    create: { width: 16, height: 12, channels: 3, background: '#224466' },
  })
    .jpeg()
    .toBuffer()
  const descriptor = {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    contentType: 'image/jpeg',
  }
  const upload = await (await request('media/uploads', deviceA, descriptor)).json()
  await storage.write(key(upload.uploadUrl), bytes, 'image/jpeg')
  expect((await request(`media/${upload.id}/complete`, deviceA, {})).status).toBe(200)
  const { eq } = await import('drizzle-orm')
  const legacyAt = Date.UTC(2026, 9, 20)
  await db
    .update(schema.media_objects)
    .set({ created_at: legacyAt, updated_at: legacyAt })
    .where(eq(schema.media_objects.id, upload.id))
  expect(await (await request('media/uploads', deviceB, descriptor)).json()).toMatchObject({
    width: 16,
    height: 12,
  })
  const [row] = await db
    .select()
    .from(schema.media_objects)
    .where(eq(schema.media_objects.id, upload.id))
  expect(row).toMatchObject({ width: 16, height: 12, updated_at: legacyAt })
})

it('确认只读一次暂存原件，写好的原件和预览不再回读核对', async () => {
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 4, background: '#123456' } })
    .png()
    .toBuffer()
  const upload = await (
    await request('media/uploads', deviceA, {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      contentType: 'image/png',
    })
  ).json()
  await storage.write(key(upload.uploadUrl), bytes, 'image/png')
  storage.events.length = 0
  expect((await request(`media/${upload.id}/complete`, deviceA, {})).status).toBe(200)
  const reads = storage.events.filter((event) => /^(open|read|readUpTo|stream):/.test(event))
  expect(reads).toEqual([`readUpTo:${key(upload.uploadUrl)}:${bytes.length + 1}`])
  expect(storage.events.filter((event) => event.startsWith('write:'))).toHaveLength(2)
})

it('对象存储写入缓慢时，同一账号仍能保存画布结构；失败确认可以原身份重试', async () => {
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ffffff' } })
    .png()
    .toBuffer()
  const upload = await (
    await request('media/uploads', deviceA, {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      contentType: 'image/png',
    })
  ).json()
  await storage.write(key(upload.uploadUrl), bytes, 'image/png')
  const write = storage.write.bind(storage)
  let release!: () => void
  let entered!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  storage.write = async (key, data, type) => {
    entered()
    await blocked
    await write(key, data, type)
  }
  storage.writeFailuresRemaining = 1
  const completion = request(`media/${upload.id}/complete`, deviceA, {})
  await started
  const projectSave = request(
    `projects/${crypto.randomUUID()}`,
    deviceB,
    {
      requestId: crypto.randomUUID(),
      baseRevision: 0,
      name: '仍可编辑',
      document: { version: 1, elements: [] },
    },
    'PUT',
  )
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const status = await Promise.race([
      projectSave.then((response) => response.status),
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve('blocked'), 1000)
      }),
    ])
    expect(status).toBe(200)
  } finally {
    if (timeout) clearTimeout(timeout)
    release()
    await projectSave
    await completion
  }
  expect((await completion).status).toBe(503)
  expect((await request(`media/${upload.id}/access`, deviceB)).status).toBe(409)
  expect((await request(`media/${upload.id}/complete`, deviceB, {})).status).toBe(200)
  expect((await request(`media/${upload.id}/access`, deviceB)).status).toBe(200)
})

it('同一份字节改用正确的类型重新预留，沿用原身份并能确认', async () => {
  // 旧版前端按 data URL 上的标签申报，WebP 被报成 png，确认那一步 422。改正后的申报
  // 撞上的是当初那条预留：类型对不上就不能再把它判成坏请求，否则这张图永远上不去。
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#123456' } })
    .webp()
    .toBuffer()
  const descriptor = {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
  }
  const mislabeled = await (
    await request('media/uploads', deviceA, { ...descriptor, contentType: 'image/png' })
  ).json()
  await storage.write(key(mislabeled.uploadUrl), bytes, 'image/webp')
  const { log } = await import('../../lib/logger')
  const warning = spyOn(log, 'warn')
  try {
    expect(await (await request(`media/${mislabeled.id}/complete`, deviceA, {})).json()).toEqual({
      error: 'media_invalid_image',
    })
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'media.validation_failed',
        userId: 'media-owner',
        mediaId: mislabeled.id,
        reason: 'content_type_mismatch',
        detectedFormat: 'webp',
        declaredContentType: 'image/png',
      }),
      'uploaded image validation failed',
    )
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'media.request_rejected',
        userId: 'media-owner',
        mediaId: mislabeled.id,
        stage: 'complete',
        errorCode: 'media_invalid_image',
        status: 422,
      }),
      'media request rejected',
    )
  } finally {
    warning.mockRestore()
  }

  const corrected = await request('media/uploads', deviceA, {
    ...descriptor,
    contentType: 'image/webp',
  })

  expect(corrected.status).toBe(200)
  const upload = await corrected.json()
  expect(upload.id).toBe(mislabeled.id)
  await storage.write(key(upload.uploadUrl), bytes, 'image/webp')
  expect(await (await request(`media/${upload.id}/complete`, deviceA, {})).json()).toMatchObject({
    id: upload.id,
    status: 'ready',
  })
})

it('申报了不收的类型：400 带一行可读原因，而不是整份校验报告的 JSON', async () => {
  const response = await request('media/uploads', deviceA, {
    sha256: 'a'.repeat(64),
    bytes: 716,
    contentType: 'image/svg+xml',
  })

  expect(response.status).toBe(400)
  const body = await response.json()
  expect(body.error).toBe('invalid_request')
  expect(body.message).toStartWith('/contentType: ')
  expect(body.message).not.toContain('\n')
})

it('reserves 50 MiB originals but rejects the first byte beyond the configured file budget', async () => {
  const { config } = await import('../../config')
  const previous = config.operator
  config.operator = {
    ...previous,
    quotas: {
      ...previous.quotas,
      'sync:user-media-bytes': 512 * 1024 * 1024,
      'sync:asset-image-bytes': 50 * 1024 * 1024,
    },
  }
  try {
    const descriptor = { bytes: 50 * 1024 * 1024, sha256: 'c'.repeat(64), contentType: 'image/png' }
    expect((await request('media/uploads', deviceA, descriptor)).status).toBe(200)
    const rejected = await request('media/uploads', deviceA, {
      ...descriptor,
      bytes: descriptor.bytes + 1,
      sha256: 'd'.repeat(64),
    })
    expect(rejected.status).toBe(413)
    expect(await rejected.json()).toEqual({ error: 'media_too_large' })
  } finally {
    config.operator = previous
  }
})

it('refuses an unsafe scanline width before allocating a full decode and explains the failure', async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#abcdef' } })
    .png()
    .toBuffer()
  const safe = await sharp(bytes).metadata()
  const metadata = spyOn(sharp.prototype, 'metadata').mockResolvedValue({
    ...safe,
    width: 1_000_000,
    height: 100,
  })
  try {
    const reserved = await request('media/uploads', deviceA, {
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      contentType: 'image/png',
    })
    const upload = await reserved.json()
    await storage.write(key(upload.uploadUrl), bytes, 'image/png')
    const completed = await request(`media/${upload.id}/complete`, deviceA, {})
    expect(completed.status).toBe(422)
    expect(await completed.json()).toEqual({ error: 'media_image_processing_limit' })
    expect((await request(`media/${upload.id}/access`, deviceA)).status).toBe(409)
  } finally {
    metadata.mockRestore()
  }
})

it('confirms an actual 48 MiB PNG and retains its original alongside a small preview', async () => {
  const { config } = await import('../../config')
  const previous = config.operator
  config.operator = {
    ...previous,
    quotas: {
      ...previous.quotas,
      'sync:user-media-bytes': 512 * 1024 * 1024,
      'sync:asset-image-bytes': 50 * 1024 * 1024,
    },
  }
  try {
    const pixels = randomFillSync(Buffer.alloc(4096 * 4096 * 3))
    const bytes = await sharp(pixels, { raw: { width: 4096, height: 4096, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer()
    expect(bytes.length).toBeGreaterThan(48 * 1024 * 1024)
    expect(bytes.length).toBeLessThan(50 * 1024 * 1024)
    const reserved = await request('media/uploads', deviceA, {
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      contentType: 'image/png',
    })
    expect(reserved.status).toBe(200)
    const upload = await reserved.json()
    await storage.write(key(upload.uploadUrl), bytes, 'image/png')
    const completed = await request(`media/${upload.id}/complete`, deviceA, {})
    expect(completed.status).toBe(200)
    expect(await completed.json()).toMatchObject({ status: 'ready' })
    const access = await request(`media/${upload.id}/access`, deviceA)
    expect(access.status).toBe(200)
    const urls = await access.json()
    expect(
      createHash('sha256')
        .update(await storage.read(key(urls.originalUrl)))
        .digest('hex'),
    ).toBe(createHash('sha256').update(bytes).digest('hex'))
    const preview = await sharp(await storage.read(key(urls.previewUrl))).metadata()
    expect(preview.width).toBeLessThanOrEqual(1024)
    expect(preview.height).toBeLessThanOrEqual(1024)
  } finally {
    config.operator = previous
  }
}, 30_000)

describe('confirmation coordination', () => {
  let restoreQuota: (() => void) | undefined
  beforeEach(async () => {
    const { config } = await import('../../config')
    const previous = config.operator
    config.operator = {
      ...previous,
      quotas: { ...previous.quotas, 'sync:user-media-bytes': 8 * 1024 * 1024 },
    }
    restoreQuota = () => {
      config.operator = previous
    }
  })
  afterEach(() => restoreQuota?.())
  async function pendingConfirmation(color = '#654321') {
    const bytes = await sharp({ create: { width: 8, height: 8, channels: 4, background: color } })
      .png()
      .toBuffer()
    const upload = await (
      await request('media/uploads', deviceA, {
        bytes: bytes.length,
        contentType: 'image/png',
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
    ).json()
    await storage.write(key(upload.uploadUrl), bytes, 'image/png')
    return upload as { id: string; uploadUrl: string }
  }

  it('排队期间被重新预留改大的图，按锁内读到的新大小重新申请处理位', async () => {
    const { mediaProcessingUsageForTesting } = await import('../../lib/projectMedia')
    const blockers = await Promise.all(
      ['#100000', '#200000', '#300000', '#400000'].map((color) => pendingConfirmation(color)),
    )
    const bytes = await sharp({
      create: { width: 8, height: 8, channels: 4, background: '#0f0f0f' },
    })
      .png()
      .toBuffer()
    const descriptor = {
      bytes: 10,
      contentType: 'image/png',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    const target = await (await request('media/uploads', deviceA, descriptor)).json()
    await storage.write(key(target.uploadUrl), bytes, 'image/png')
    const originalRead = storage.readUpTo.bind(storage)
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let releaseTarget!: () => void
    const targetHeld = new Promise<void>((resolve) => {
      releaseTarget = resolve
    })
    let targetReading!: () => void
    const reading = new Promise<void>((resolve) => {
      targetReading = resolve
    })
    const blockerKeys = new Set(blockers.map((upload) => key(upload.uploadUrl)))
    storage.readUpTo = async (path, maxBytes) => {
      if (blockerKeys.has(path)) await blocked
      if (path === key(target.uploadUrl)) {
        targetReading()
        await targetHeld
      }
      return originalRead(path, maxBytes)
    }
    const busy = blockers.map((upload) => request(`media/${upload.id}/complete`, deviceA, {}))
    try {
      for (let attempt = 0; mediaProcessingUsageForTesting().active < 4 && attempt < 200; attempt++)
        await new Promise((resolve) => setTimeout(resolve, 10))
      const confirmation = request(`media/${target.id}/complete`, deviceA, {})
      await new Promise((resolve) => setTimeout(resolve, 50))
      // 申报错了大小，排队期间改正：同一摘要复用原记录，只改字节数。
      const corrected = await request('media/uploads', deviceA, {
        ...descriptor,
        bytes: bytes.length,
      })
      expect((await corrected.json()).id).toBe(target.id)
      release()
      for (const response of await Promise.all(busy)) expect(response.status).toBe(200)
      await reading
      // 只剩这一张在读：计入的是改正后的大小，而不是排队时的 10 字节。
      expect(mediaProcessingUsageForTesting()).toEqual({ active: 1, bytes: bytes.length })
      releaseTarget()
      expect((await confirmation).status).toBe(200)
    } finally {
      release()
      releaseTarget()
      storage.readUpTo = originalRead
      await Promise.allSettled(busy)
    }
  })

  it('读取期间预留的申报被改了：不发布旧产物，按新申报重做', async () => {
    const { eq } = await import('drizzle-orm')
    const bytes = await sharp({
      create: { width: 8, height: 8, channels: 4, background: '#1e1e1e' },
    })
      .png()
      .toBuffer()
    const descriptor = {
      bytes: bytes.length,
      contentType: 'image/png',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    const target = await (await request('media/uploads', deviceA, descriptor)).json()
    await storage.write(key(target.uploadUrl), bytes, 'image/png')
    const originalReadUpTo = storage.readUpTo.bind(storage)
    let releaseTarget!: () => void
    const targetHeld = new Promise<void>((resolve) => {
      releaseTarget = resolve
    })
    let targetReading!: () => void
    const reading = new Promise<void>((resolve) => {
      targetReading = resolve
    })
    let reads = 0
    const hold = async (path: string) => {
      if (path === key(target.uploadUrl) && reads++ === 0) {
        targetReading()
        await targetHeld
      }
    }
    storage.readUpTo = async (path, maxBytes) => {
      await hold(path)
      return originalReadUpTo(path, maxBytes)
    }
    try {
      const confirmation = request(`media/${target.id}/complete`, deviceA, {})
      await reading
      // 第一次读按 png 申报进行中，同一摘要被重新预留成 jpeg（只锁用户行，不拿对象锁）。
      const changed = await request('media/uploads', deviceA, {
        ...descriptor,
        contentType: 'image/jpeg',
      })
      expect((await changed.json()).id).toBe(target.id)
      releaseTarget()
      // 按 png 解出来的产物不能发布成 jpeg；重做时按新申报校验，类型对不上报无效图片。
      const response = await confirmation
      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ error: 'media_invalid_image' })
      expect(reads).toBe(2)
      const [row] = await db
        .select()
        .from(schema.media_objects)
        .where(eq(schema.media_objects.id, target.id))
      expect(row).toMatchObject({ status: 'pending', content_type: 'image/jpeg' })
    } finally {
      releaseTarget()
      storage.readUpTo = originalReadUpTo
    }
  })

  it('same-image confirmations share processing, preserve ownership and leave capacity for other images', async () => {
    const upload = await pendingConfirmation()
    const other = await pendingConfirmation('#abcdef')
    const originalRead = storage.readUpTo.bind(storage)
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const reading = new Promise<void>((resolve) => {
      started = resolve
    })
    let reads = 0
    storage.readUpTo = async (path, maxBytes) => {
      if (path === key(upload.uploadUrl)) {
        reads++
        started()
        await blocked
      }
      return originalRead(path, maxBytes)
    }
    const first = request(`media/${upload.id}/complete`, deviceA, {})
    await reading
    const copies = Array.from({ length: 12 }, () =>
      request(`media/${upload.id}/complete`, deviceB, {}),
    )
    try {
      expect((await request(`media/${upload.id}/complete`, stranger, {})).status).toBe(404)
      expect((await request(`media/${other.id}/complete`, deviceA, {})).status).toBe(200)
    } finally {
      release()
    }
    for (const response of await Promise.all([first, ...copies])) {
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ id: upload.id, status: 'ready' })
    }
    expect(reads).toBe(1)
  })

  it('a cross-instance object lock is waited out without blocking an unrelated confirmation', async () => {
    const { withMediaObjectLock } = await import('../../lib/mediaObjectLock')
    const upload = await pendingConfirmation()
    const other = await pendingConfirmation('#abcdef')
    let unlock!: () => void
    let locked!: () => void
    const held = new Promise<void>((resolve) => {
      locked = resolve
    })
    const blocker = new Promise<void>((resolve) => {
      unlock = resolve
    })
    const lock = withMediaObjectLock(upload.id, async () => {
      locked()
      await blocker
      return true
    })
    await held
    const pending = request(`media/${upload.id}/complete`, deviceA, {})
    let settled = false
    void pending.then(() => {
      settled = true
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(settled).toBe(false)
      expect((await request(`media/${other.id}/complete`, deviceA, {})).status).toBe(200)
    } finally {
      unlock()
      await lock
    }
    expect((await pending).status).toBe(200)
  })

  it('shared storage failure stays a 503 and a later confirmation can retry', async () => {
    const upload = await pendingConfirmation()
    const originalRead = storage.readUpTo.bind(storage)
    let release!: () => void
    let started!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const reading = new Promise<void>((resolve) => {
      started = resolve
    })
    storage.readUpTo = async () => {
      started()
      await blocked
      throw new Error('storage offline')
    }
    const first = request(`media/${upload.id}/complete`, deviceA, {})
    await reading
    const second = request(`media/${upload.id}/complete`, deviceB, {})
    await new Promise((resolve) => setTimeout(resolve, 50))
    release()
    for (const response of await Promise.all([first, second])) {
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'media_storage_unavailable' })
    }
    storage.readUpTo = originalRead
    expect((await request(`media/${upload.id}/complete`, deviceA, {})).status).toBe(200)
  })

  it('observes another instance publishing ready even when all local processing slots are occupied', async () => {
    const { eq } = await import('drizzle-orm')
    const { withMediaObjectLock } = await import('../../lib/mediaObjectLock')
    const target = await pendingConfirmation()
    expect((await request(`media/${target.id}/complete`, deviceA, {})).status).toBe(200)
    await db
      .update(schema.media_objects)
      .set({ status: 'pending' })
      .where(eq(schema.media_objects.id, target.id))
    const busy = await Promise.all(
      ['#112233', '#445566', '#778899', '#aabbcc'].map((color) => pendingConfirmation(color)),
    )
    const originalRead = storage.readUpTo.bind(storage)
    let releaseBusy!: () => void
    const blocked = new Promise<void>((resolve) => {
      releaseBusy = resolve
    })
    let occupied!: () => void
    const occupiedSlots = new Promise<void>((resolve) => {
      occupied = resolve
    })
    let reads = 0
    storage.readUpTo = async (path, maxBytes) => {
      if (path.startsWith('staging/')) {
        if (++reads === 4) occupied()
        await blocked
      }
      return originalRead(path, maxBytes)
    }
    const local = busy.map((upload) => request(`media/${upload.id}/complete`, deviceA, {}))
    await occupiedSlots
    let unlock!: () => void
    let locked!: () => void
    const held = new Promise<void>((resolve) => {
      locked = resolve
    })
    const blocker = new Promise<void>((resolve) => {
      unlock = resolve
    })
    const lock = withMediaObjectLock(target.id, async () => {
      locked()
      await blocker
      return true
    })
    await held
    const confirmation = request(`media/${target.id}/complete`, deviceA, {})
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise((resolve) => setTimeout(resolve, 100))
      await db
        .update(schema.media_objects)
        .set({ status: 'ready' })
        .where(eq(schema.media_objects.id, target.id))
      unlock()
      await lock
      const response = await Promise.race([
        confirmation,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('ready media waited for local processing')),
            2000,
          )
        }),
      ])
      expect(response.status).toBe(200)
      expect(reads).toBe(4)
    } finally {
      clearTimeout(timeout)
      unlock()
      releaseBusy()
      await Promise.allSettled([...local, confirmation, lock])
    }
  })

  it('bounds distinct lock waiters, lets duplicates join at capacity, and releases admission afterward', async () => {
    const locks = await import('../../lib/mediaObjectLock')
    const { completeMedia } = await import('../../lib/projectMedia')
    const uploads = []
    for (let i = 0; i < 11; i++)
      uploads.push(await pendingConfirmation(`#${(0x100000 + i).toString(16)}`))
    const originalLock = locks.withMediaObjectLock
    let blocked = true
    const lock = spyOn(locks, 'withMediaObjectLock').mockImplementation(async (...args) =>
      blocked ? undefined : originalLock(...args),
    )
    const pending = uploads.slice(0, 10).map((upload) => completeMedia('media-owner', upload.id))
    try {
      for (let attempt = 0; lock.mock.calls.length < 10 && attempt < 100; attempt++)
        await new Promise((resolve) => setTimeout(resolve, 10))
      expect(lock.mock.calls.length).toBeGreaterThanOrEqual(10)
      pending.push(completeMedia('media-owner', uploads[0]!.id))
      await expect(completeMedia('media-stranger', uploads[0]!.id)).rejects.toMatchObject({
        status: 404,
      })
      await expect(completeMedia('media-owner', uploads[10]!.id)).rejects.toMatchObject({
        status: 503,
        reason: 'confirmation_capacity_full',
      })
      blocked = false
      for (const result of await Promise.all(pending)) expect(result.status).toBe('ready')
      expect((await completeMedia('media-owner', uploads[10]!.id)).status).toBe('ready')
    } finally {
      blocked = false
      await Promise.allSettled(pending)
      lock.mockRestore()
    }
  })

  it('bounds cross-instance lock waiting and identifies the lock timeout separately from queue pressure', async () => {
    const { withMediaObjectLock } = await import('../../lib/mediaObjectLock')
    const { log } = await import('../../lib/logger')
    const upload = await pendingConfirmation()
    let unlock!: () => void
    let locked!: () => void
    const held = new Promise<void>((resolve) => {
      locked = resolve
    })
    const blocker = new Promise<void>((resolve) => {
      unlock = resolve
    })
    const lock = withMediaObjectLock(upload.id, async () => {
      locked()
      await blocker
      return true
    })
    await held
    let ticks = 0
    const clock = spyOn(performance, 'now').mockImplementation(() => (ticks++ === 0 ? 0 : 60_001))
    const logged = spyOn(log, 'info')
    try {
      const { completeMedia } = await import('../../lib/projectMedia')
      await expect(completeMedia('media-owner', upload.id)).rejects.toMatchObject({
        status: 503,
        reason: 'object_lock_timeout',
      })
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'media.confirmation_finished',
          lockContended: true,
          outcome: 'failed',
          reason: 'object_lock_timeout',
        }),
        'media confirmation finished',
      )
    } finally {
      clock.mockRestore()
      logged.mockRestore()
      unlock()
      await lock
    }
  })
})

it('生成结果里的 GIF 和 SVG 能入库，预览用第一帧或栅格', async () => {
  const { storeMedia } = await import('../../lib/projectMedia')
  const frame = async (color: string) =>
    sharp({ create: { width: 16, height: 16, channels: 4, background: color } })
      .png()
      .toBuffer()
  const gif = await sharp([await frame('#ff0000'), await frame('#00ff00')], {
    join: { animated: true },
  })
    .gif()
    .toBuffer()
  const storedGif = await storeMedia('media-owner', gif, 'image/gif')
  expect(storedGif).toMatchObject({
    contentType: 'image/gif',
    status: 'ready',
    width: 16,
    height: 16,
  })

  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="#c33"/></svg>',
  )
  const storedSvg = await storeMedia('media-owner', svg, 'image/svg+xml')
  expect(storedSvg).toMatchObject({
    contentType: 'image/svg+xml',
    status: 'ready',
    width: 32,
    height: 24,
  })
})

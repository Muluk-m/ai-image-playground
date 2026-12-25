import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resetTestDatabase } from '@image-playground/db/testing'

const databaseUrl = await resetTestDatabase('bff_inspiration_repoint')
process.env.PORT = '0'
process.env.CORS_ALLOWED_ORIGINS = 'https://app.example.com'
process.env.DATABASE_URL = databaseUrl
process.env.INTERNAL_API_TOKEN = 'inspiration-repoint-test-token'
process.env.OPERATOR_CONFIG_FILE = resolve(import.meta.dir, '../login-only-operator-config.json')
process.env.UPSTREAM_BASE_URL = 'http://localhost:9999'
process.env.UPSTREAM_API_KEY = 'test'
process.env.OPENAI_API_KEY = 'test'
process.env.PUBLIC_ASSET_BASE_URL = 'https://assets.test.example'

const { app } = await import('../../app')
const { close: closeDb, db, schema } = await import('../../db/client')
const { initChannels, _setChannelsForTesting } = await import('../../lib/channels')
const channelsFile = resolve(import.meta.dir, '../../../channels.json')
initChannels(channelsFile)

const bffRoot = resolve(import.meta.dir, '../../..')
const scriptPath = resolve(bffRoot, 'scripts/inspiration-repoint.ts')

const service = { authorization: 'Bearer inspiration-repoint-test-token' }
function request(path: string, method = 'GET', body?: unknown, authenticated = true) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...(authenticated ? service : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )
}

async function runRepoint(mapData: unknown, extraArgs: string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'repoint-test-'))
  try {
    const mapFile = join(dir, 'map.json')
    await writeFile(mapFile, JSON.stringify(mapData, null, 2))
    const proc = Bun.spawn([process.execPath, 'run', scriptPath, mapFile, ...extraArgs], {
      cwd: bffRoot,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        CHANNELS_FILE: channelsFile,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { exitCode, stdout, stderr }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

beforeEach(async () => {
  await db.delete(schema.inspiration_publications)
  await db.delete(schema.inspiration_items)
  await db.delete(schema.inspiration_categories)
  await db.delete(schema.operator_audits)
  expect(
    (
      await request('/internal/admin/inspiration-categories', 'POST', {
        id: 'travel',
        name: '旅行与手账',
        sort: 1,
      })
    ).status,
  ).toBe(201)
})

afterAll(async () => {
  _setChannelsForTesting([])
  await closeDb()
})

describe('inspiration-repoint script', () => {
  it('repoints cover, image, and optional referenceImages atomically while keeping unmodified references and dimensions', async () => {
    const withRefs = {
      id: 'travel-journal',
      kind: 'showcase',
      featured: true,
      title: '旅行手账',
      description: null,
      categoryId: 'travel',
      prompt: '把旅行照片转成手绘手账',
      recommendedProvider: 'openai-compat',
      recommendedModel: 'gpt-image-2.5-flare',
      params: { size: 'auto', n: 1 },
      tags: ['旅行'],
      coverKey: 'https://legacy-cdn.example/journal.png',
      imageKey: 'https://legacy-cdn.example/journal.png',
      referenceImages: [
        {
          key: 'https://legacy-cdn.example/before.png',
          name: '旅行原图',
        },
      ],
      skillName: null,
      sourceUrl: null,
      author: null,
      thumbWidth: 1024,
      thumbHeight: 1536,
      sort: 1,
    }
    const keepRefs = {
      ...withRefs,
      id: 'poster-keep-refs',
      title: '保留原参考图',
      coverKey: 'https://legacy-cdn.example/poster.png',
      imageKey: 'https://legacy-cdn.example/poster.png',
      referenceImages: [
        { key: 'https://assets.muvloom.online/inspirations/existing-ref.jpg', name: '既有参考' },
      ],
      sort: 2,
    }

    for (const item of [withRefs, keepRefs]) {
      expect((await request('/internal/admin/inspirations', 'POST', item)).status).toBe(201)
      expect(
        (
          await request(`/internal/admin/inspirations/${item.id}/status`, 'POST', {
            status: 'published',
          })
        ).status,
      ).toBe(200)
    }

    const map = {
      'travel-journal': {
        cover: 'https://assets.muvloom.online/inspirations/migrated/travel-journal-new.png',
        image: 'https://assets.muvloom.online/inspirations/migrated/travel-journal-new.png',
        referenceImages: [
          {
            key: 'https://assets.muvloom.online/inspirations/migrated/travel-before-new.jpg',
            name: ' 旅行原图 ',
          },
        ],
      },
      'poster-keep-refs': {
        cover: 'https://assets.muvloom.online/inspirations/migrated/poster-new.jpg',
        image: 'https://assets.muvloom.online/inspirations/migrated/poster-new.jpg',
      },
    }

    const dry = await runRepoint(map)
    expect(dry.exitCode).toBe(0)
    expect(dry.stdout).toContain('DRY RUN: 2 to update, 0 already pointing, 0 problems')

    const applied = await runRepoint(map, ['--apply', '--operator', 'ops-test'])
    expect(applied.exitCode).toBe(0)
    expect(applied.stdout).toContain('Updated 2 items;')

    const manifest = await (
      await request('/api/inspirations/manifest', 'GET', undefined, false)
    ).json()
    const journal = manifest.items.find((entry: { id: string }) => entry.id === 'travel-journal')
    const poster = manifest.items.find((entry: { id: string }) => entry.id === 'poster-keep-refs')
    expect(journal).toMatchObject({
      thumbnailUrl: 'https://assets.muvloom.online/inspirations/migrated/travel-journal-new.png',
      imageUrl: 'https://assets.muvloom.online/inspirations/migrated/travel-journal-new.png',
      referenceImages: [
        {
          name: '旅行原图',
          url: 'https://assets.muvloom.online/inspirations/migrated/travel-before-new.jpg',
        },
      ],
      thumbWidth: 1024,
      thumbHeight: 1536,
    })
    expect(poster).toMatchObject({
      thumbnailUrl: 'https://assets.muvloom.online/inspirations/migrated/poster-new.jpg',
      imageUrl: 'https://assets.muvloom.online/inspirations/migrated/poster-new.jpg',
      referenceImages: [
        { name: '既有参考', url: 'https://assets.muvloom.online/inspirations/existing-ref.jpg' },
      ],
      thumbWidth: 1024,
      thumbHeight: 1536,
    })

    // Re-running the same map is an idempotent no-op.
    const rerun = await runRepoint(map, ['--apply', '--operator', 'ops-test'])
    expect(rerun.exitCode).toBe(0)
    expect(rerun.stdout).toContain('APPLY: 0 to update, 2 already pointing, 0 problems')
  })

  it('rejects disallowed hosts inside referenceImages without writing anything', async () => {
    expect(
      (
        await request('/internal/admin/inspirations', 'POST', {
          id: 'bad-ref',
          kind: 'showcase',
          featured: false,
          title: '非法参考图域名',
          description: null,
          categoryId: 'travel',
          prompt: '测试校验',
          recommendedProvider: 'openai-compat',
          recommendedModel: 'gpt-image-2.5-flare',
          params: { size: 'auto', n: 1 },
          tags: [],
          coverKey: 'https://assets.muvloom.online/inspirations/old.jpg',
          imageKey: 'https://assets.muvloom.online/inspirations/old.jpg',
          referenceImages: [],
          skillName: null,
          sourceUrl: null,
          author: null,
          sort: 1,
        })
      ).status,
    ).toBe(201)

    const result = await runRepoint(
      {
        'bad-ref': {
          cover: 'https://assets.muvloom.online/inspirations/new.jpg',
          image: 'https://assets.muvloom.online/inspirations/new.jpg',
          referenceImages: [
            { key: 'https://evil.example/ref.jpg', name: 'bad' },
            { key: 'https://assets.muvloom.online/inspirations/dup.jpg', name: 'first' },
            { key: 'https://assets.muvloom.online/inspirations/dup.jpg', name: 'x'.repeat(257) },
          ],
        },
      },
      ['--apply'],
    )
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('referenceImages[0].key host evil.example not allowed')
    expect(result.stdout).toContain('referenceImages[2].key duplicates an earlier reference')
    expect(result.stdout).toContain(
      'referenceImages[2].name must be a non-empty string of at most 256 characters',
    )
  })
})

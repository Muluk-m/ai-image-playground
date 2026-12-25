import { describe, expect, it } from 'bun:test'
import {
  buildMigrationPlan,
  bytesEqual,
  deriveMigratedKey,
  detectImageContentType,
  readResponseCapped,
} from '../../../scripts/inspiration-migrate-lib'

describe('inspiration-migrate-lib', () => {
  it('detects common image formats from magic bytes and rejects non-images', () => {
    expect(
      detectImageContentType(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
      ),
    ).toBe('image/png')
    expect(
      detectImageContentType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])),
    ).toBe('image/jpeg')
    expect(
      detectImageContentType(
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
      ),
    ).toBe('image/webp')
    expect(
      detectImageContentType(new TextEncoder().encode('<html>404 not found</html>')),
    ).toBeNull()
  })

  it('derives normalized destination keys and rejects unsafe paths', () => {
    expect(
      deriveMigratedKey(
        'https://legacy-cdn.example/cdn-cgi/image/width=480,quality=85,format=jpeg/assets/a.jpg',
        'inspirations/migrated',
      ),
    ).toBe('inspirations/migrated/assets/a.jpg')
    expect(deriveMigratedKey('https://assets.muvloom.online/billing/qr.png', '')).toBe(
      'billing/qr.png',
    )
    expect(() =>
      deriveMigratedKey('https://legacy-cdn.example/../secret.png', 'inspirations/migrated'),
    ).toThrow(/unsafe path segment/)
    expect(() =>
      deriveMigratedKey('https://legacy-cdn.example/%2e%2e/secret.png', 'inspirations/migrated'),
    ).toThrow(/unsafe path segment/)
    expect(() =>
      deriveMigratedKey('https://legacy-cdn.example/readme.txt', 'inspirations/migrated'),
    ).toThrow(/unsupported image extension/)
    expect(() => deriveMigratedKey('https://legacy-cdn.example/a.png', '../archive')).toThrow(
      /unsafe prefix/,
    )
    expect(() =>
      deriveMigratedKey('https://legacy-cdn.example/a.png', 'inspirations//bad'),
    ).toThrow(/unsafe prefix/)
    expect(() =>
      deriveMigratedKey(
        `https://legacy-cdn.example/${'a'.repeat(500)}.png`,
        'inspirations/migrated',
      ),
    ).toThrow(/exceeds max length/)
  })

  it('builds a deduplicated migration plan and repoint map for covers, images, references, and extra URLs', () => {
    const plan = buildMigrationPlan({
      rows: [
        {
          id: 'item-1',
          coverKey: 'https://legacy-cdn.example/assets/cover-1.jpg?w=320&q=85',
          imageKey: 'https://legacy-cdn.example/assets/cover-1.jpg',
          referenceImages: [
            { key: 'https://legacy-cdn.example/refs/before-1.png', name: '原图' },
            { key: 'https://assets.muvloom.online/inspirations/already.png', name: '已迁移' },
          ],
        },
        {
          id: 'item-already',
          coverKey: 'https://assets.muvloom.online/inspirations/already.jpg',
          imageKey: 'https://assets.muvloom.online/inspirations/already.jpg',
          referenceImages: [],
        },
      ],
      sourceHosts: new Set(['legacy-cdn.example']),
      targetBaseUrl: 'https://assets.muvloom.online/',
      prefix: 'inspirations/migrated',
      extraUrls: ['https://assets.muvloom.online/billing/wechat.png?v=1'],
    })

    expect(plan.skippedItems).toEqual(['item-already'])
    expect(plan.objects).toEqual([
      {
        sourceUrl: 'https://assets.muvloom.online/billing/wechat.png',
        destKey: 'billing/wechat.png',
        publicUrl: 'https://assets.muvloom.online/billing/wechat.png',
      },
      {
        sourceUrl: 'https://legacy-cdn.example/assets/cover-1.jpg',
        destKey: 'inspirations/migrated/assets/cover-1.jpg',
        publicUrl: 'https://assets.muvloom.online/inspirations/migrated/assets/cover-1.jpg',
      },
      {
        sourceUrl: 'https://legacy-cdn.example/refs/before-1.png',
        destKey: 'inspirations/migrated/refs/before-1.png',
        publicUrl: 'https://assets.muvloom.online/inspirations/migrated/refs/before-1.png',
      },
    ])
    expect(plan.repointMap).toEqual({
      'item-1': {
        cover: 'https://assets.muvloom.online/inspirations/migrated/assets/cover-1.jpg',
        image: 'https://assets.muvloom.online/inspirations/migrated/assets/cover-1.jpg',
        referenceImages: [
          {
            key: 'https://assets.muvloom.online/inspirations/migrated/refs/before-1.png',
            name: '原图',
          },
          { key: 'https://assets.muvloom.online/inspirations/already.png', name: '已迁移' },
        ],
      },
    })
  })

  it('percent-encodes special characters in public URLs and resolves bare keys in mixed rows', () => {
    const plan = buildMigrationPlan({
      rows: [
        {
          id: 'item-encoded',
          coverKey: 'https://legacy-cdn.example/my%20cover%231.jpg',
          imageKey: 'https://legacy-cdn.example/cdn-cgi/image/width=480/my%20cover%231.jpg',
          referenceImages: [],
        },
        {
          id: 'item-mixed-bare',
          coverKey: 'inspirations/2026-10-01/existing.png',
          imageKey: null,
          referenceImages: [
            { key: 'https://legacy-cdn.example/ref%20a.png', name: '旧外链参考' },
            { key: 'inspirations/2026-10-01/local ref.png', name: '裸键参考' },
          ],
        },
      ],
      sourceHosts: new Set(['legacy-cdn.example']),
      targetBaseUrl: 'https://assets.muvloom.online',
      prefix: 'inspirations/migrated',
    })

    expect(plan.objects).toEqual([
      {
        sourceUrl: 'https://legacy-cdn.example/my%20cover%231.jpg',
        destKey: 'inspirations/migrated/my cover#1.jpg',
        publicUrl: 'https://assets.muvloom.online/inspirations/migrated/my%20cover%231.jpg',
      },
      {
        sourceUrl: 'https://legacy-cdn.example/ref%20a.png',
        destKey: 'inspirations/migrated/ref a.png',
        publicUrl: 'https://assets.muvloom.online/inspirations/migrated/ref%20a.png',
      },
    ])
    expect(plan.verifyExistingKeys).toEqual([
      'inspirations/2026-10-01/existing.png',
      'inspirations/2026-10-01/local ref.png',
    ])
    expect(plan.repointMap).toEqual({
      'item-encoded': {
        cover: 'https://assets.muvloom.online/inspirations/migrated/my%20cover%231.jpg',
        image: 'https://assets.muvloom.online/inspirations/migrated/my%20cover%231.jpg',
      },
      'item-mixed-bare': {
        cover: 'https://assets.muvloom.online/inspirations/2026-10-01/existing.png',
        image: 'https://assets.muvloom.online/inspirations/2026-10-01/existing.png',
        referenceImages: [
          {
            key: 'https://assets.muvloom.online/inspirations/migrated/ref%20a.png',
            name: '旧外链参考',
          },
          {
            key: 'https://assets.muvloom.online/inspirations/2026-10-01/local%20ref.png',
            name: '裸键参考',
          },
        ],
      },
    })
  })

  it('deduplicates referenceImages whose URLs normalize to the same destination key', () => {
    const plan = buildMigrationPlan({
      rows: [
        {
          id: 'item-dup-refs',
          coverKey: 'https://legacy-cdn.example/cover.jpg',
          imageKey: 'https://legacy-cdn.example/cover.jpg',
          referenceImages: [
            { key: 'https://legacy-cdn.example/ref.jpg?w=320', name: '原图' },
            {
              key: 'https://legacy-cdn.example/cdn-cgi/image/width=480/ref.jpg',
              name: '缩略图重复项',
            },
          ],
        },
      ],
      sourceHosts: new Set(['legacy-cdn.example']),
      targetBaseUrl: 'https://assets.muvloom.online',
    })

    expect(plan.repointMap['item-dup-refs']?.referenceImages).toEqual([
      {
        key: 'https://assets.muvloom.online/inspirations/migrated/ref.jpg',
        name: '原图',
      },
    ])
  })

  it('enforces response byte cap and compares byte slices accurately', async () => {
    const ok = await readResponseCapped(new Response(new Uint8Array([1, 2, 3])), 4)
    expect(bytesEqual(ok, new Uint8Array([1, 2, 3]))).toBe(true)
    expect(bytesEqual(ok, new Uint8Array([1, 2, 4]))).toBe(false)

    await expect(
      readResponseCapped(new Response('hello', { headers: { 'content-length': '100' } }), 10),
    ).rejects.toThrow(/exceeds max size/)

    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(6))
        controller.enqueue(new Uint8Array(6))
        controller.close()
      },
    })
    await expect(readResponseCapped(new Response(bigStream), 10)).rejects.toThrow(
      /exceeds max size/,
    )
  })
})

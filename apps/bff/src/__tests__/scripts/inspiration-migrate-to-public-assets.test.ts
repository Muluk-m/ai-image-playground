import { describe, expect, it } from 'bun:test'
import {
  buildMigrationPlan,
  deriveMigratedKey,
  detectImageContentType,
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
      deriveMigratedKey('https://legacy-cdn.example/readme.txt', 'inspirations/migrated'),
    ).toThrow(/unsupported image extension/)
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
})

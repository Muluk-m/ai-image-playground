import { beforeEach, describe, expect, it } from 'vitest'
import {
  aspectLabel,
  clearRatioCache,
  dimensionsForItem,
  inspirationCoverOriginalUrl,
  inspirationCoverReportSrc,
  inspirationImageUrl,
  ratioForItem,
  rememberRatio,
} from '../../../../features/inspiration/lib/imageRatio'
import type { InspirationItem } from '../../../../features/inspiration/types'

function item(extra: Partial<InspirationItem> = {}): InspirationItem {
  return {
    id: 'card',
    kind: 'showcase',
    title: 'Card',
    prompt: 'prompt',
    thumbnailUrl: 'https://example.com/card.jpg',
    params: { size: '1024x1536' },
    recommendedModel: 'gpt-image-2',
    recommendedProvider: 'openai-compat',
    category: '摄影与写实',
    ...extra,
  }
}

describe('image ratios', () => {
  beforeEach(() => clearRatioCache())

  it('prefers a remembered measurement over the manifest and params', () => {
    rememberRatio('card', 800, 800)
    expect(dimensionsForItem(item({ thumbWidth: 400, thumbHeight: 600 }))).toEqual({
      width: 800,
      height: 800,
    })
  })

  it('uses manifest dimensions before params.size, and ignores auto', () => {
    expect(
      dimensionsForItem(item({ thumbWidth: 400, thumbHeight: 600, params: { size: 'auto' } })),
    ).toEqual({ width: 400, height: 600 })
    expect(dimensionsForItem(item({ width: 200, height: 100 }))).toEqual({
      width: 200,
      height: 100,
    })
    expect(ratioForItem(item({ params: { size: 'auto' } }))).toBeCloseTo(0.75)
  })

  it('names common aspects and rewrites only verified public asset widths', () => {
    expect(aspectLabel(1600, 900)).toBe('16:9')
    expect(aspectLabel(1000, 1000)).toBe('1:1')
    expect(
      inspirationImageUrl(
        'https://assets.muvloom.online/inspirations/migrated/image-playground-banana/19778.jpg',
        480,
      ),
    ).toBe(
      'https://assets.muvloom.online/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/migrated/image-playground-banana/19778.jpg',
    )
    expect(inspirationImageUrl('https://example.com/a.jpg', 480)).toBe('https://example.com/a.jpg')
  })

  it('forces jpeg via cdn-cgi for verified inspiration hosts and leaves other hosts alone', () => {
    expect(
      inspirationImageUrl(
        'https://assets.muvloom.online/inspirations/migrated/r26-25-c2dece10aadf.jpg?w=320&q=85',
        480,
      ),
    ).toBe(
      'https://assets.muvloom.online/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/migrated/r26-25-c2dece10aadf.jpg',
    )
    expect(
      inspirationImageUrl(
        'https://assets.muvloom.online/inspirations/migrated/assets/i25-01-ed38ef508d5c.jpg?w=320&q=85',
        1400,
      ),
    ).toBe(
      'https://assets.muvloom.online/cdn-cgi/image/width=1400,quality=85,format=jpeg/inspirations/migrated/assets/i25-01-ed38ef508d5c.jpg',
    )
    expect(
      inspirationImageUrl(
        'https://assets.muvloom.online/cdn-cgi/image/width=320,quality=85,format=auto/inspirations/migrated/r26-02-377418ba3149.jpg',
        480,
      ),
    ).toBe(
      'https://assets.muvloom.online/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/migrated/r26-02-377418ba3149.jpg',
    )
    expect(
      inspirationImageUrl('https://assets.muvloom.online/inspirations/2026-09-28/cover.png', 480),
    ).toBe(
      'https://assets.muvloom.online/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/2026-09-28/cover.png',
    )
    expect(
      inspirationImageUrl(
        'https://assets.muvloom.online/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/2026-09-28/cover.png',
        1400,
      ),
    ).toBe(
      'https://assets.muvloom.online/cdn-cgi/image/width=1400,quality=85,format=jpeg/inspirations/2026-09-28/cover.png',
    )
    expect(inspirationImageUrl('https://other-cdn.example/inspirations/cover.png', 480)).toBe(
      'https://other-cdn.example/inspirations/cover.png',
    )
    expect(inspirationImageUrl('not a url', 480)).toBe('not a url')
    expect(
      inspirationImageUrl(
        'https://assets.muvloom.online/inspirations/migrated/r26-25-c2dece10aadf.jpg',
        0,
      ),
    ).toBe('https://assets.muvloom.online/inspirations/migrated/r26-25-c2dece10aadf.jpg')
  })

  it('unwraps cdn-cgi paths for verified inspiration hosts when resolving original fallback URLs', () => {
    const stubThumb = (src: string) =>
      ({ src, baseURI: 'https://muvloom.online/explore' }) as HTMLImageElement
    expect(
      inspirationCoverOriginalUrl(
        'https://assets.muvloom.online/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/2026-09-28/cover.png',
        stubThumb(
          'https://assets.muvloom.online/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/2026-09-28/cover.png',
        ),
      ),
    ).toBe('https://assets.muvloom.online/inspirations/2026-09-28/cover.png')
    expect(
      inspirationCoverOriginalUrl(
        'https://assets.muvloom.online/cdn-cgi/image/width=480/https://evil.example/secret.jpg',
        stubThumb('https://assets.muvloom.online/other.jpg'),
      ),
    ).toBeUndefined()
    expect(
      inspirationCoverOriginalUrl(
        'https://assets.muvloom.online/cdn-cgi/image/width=480/',
        stubThumb('https://assets.muvloom.online/other.jpg'),
      ),
    ).toBeUndefined()
  })

  it('strips query and hash from cover error report URLs', () => {
    expect(
      inspirationCoverReportSrc(
        'https://assets.muvloom.online/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/migrated/r26-25-c2dece10aadf.jpg',
      ),
    ).toBe(
      'https://assets.muvloom.online/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/migrated/r26-25-c2dece10aadf.jpg',
    )
    expect(
      inspirationCoverReportSrc('https://example.com/covers/a.jpg?token=secret&sig=abc#x'),
    ).toBe('https://example.com/covers/a.jpg')
    expect(inspirationCoverReportSrc('not a url')).toBe('<invalid-url>')
    expect(inspirationCoverReportSrc('data:image/jpeg;base64,abc')).toBe('<invalid-url>')
    expect(inspirationCoverReportSrc('blob:https://test.muvloom.online/123')).toBe('<invalid-url>')
  })
})

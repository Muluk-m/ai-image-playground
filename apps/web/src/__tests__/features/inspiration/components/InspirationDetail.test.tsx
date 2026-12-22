// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import InspirationCard from '../../../../features/inspiration/components/InspirationCard'
import InspirationDetail from '../../../../features/inspiration/components/InspirationDetail'
import { useInspirationStore } from '../../../../features/inspiration/store'
import type { InspirationItem } from '../../../../features/inspiration/types'

const legacyPng =
  'https://muvloom-inspiration-assets.deepclick.com/inspirations/2026-09-28/cover.png'
const legacy480 =
  'https://muvloom-inspiration-assets.deepclick.com/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/2026-09-28/cover.png'
const legacy1400 =
  'https://muvloom-inspiration-assets.deepclick.com/cdn-cgi/image/width=1400,quality=85,format=jpeg/inspirations/2026-09-28/cover.png'
const refPng = 'https://muvloom-inspiration-assets.deepclick.com/inspirations/2026-09-28/before.png'
const ref1400 =
  'https://muvloom-inspiration-assets.deepclick.com/cdn-cgi/image/width=1400,quality=85,format=jpeg/inspirations/2026-09-28/before.png'

const singleItem: InspirationItem = {
  id: 'travel-photo-2026-01',
  kind: 'showcase',
  title: '旧域名单图案例',
  prompt: 'a scenic photo',
  thumbnailUrl: legacyPng,
  imageUrl: legacyPng,
  params: { size: '1024x1536' },
  recommendedModel: 'gpt-image-2.5-flare',
  recommendedProvider: 'openai-compat',
  category: '摄影与写实',
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  useInspirationStore.setState({
    items: [],
    detailItemId: null,
    detailFallback: null,
    selectedGroup: null,
    selectedCategory: null,
    searchKeyword: '',
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  useInspirationStore.setState({ items: [], detailItemId: null, detailFallback: null })
})

it('卡片回退原图后打开单图详情：变换图失败时同样自动回退一次原图且不被延迟预加载覆盖', async () => {
  const preloads: Array<{ onload: (() => void) | null; src: string }> = []
  const OriginalImage = globalThis.Image
  vi.spyOn(globalThis, 'Image').mockImplementation(function MockImage() {
    const mock = { onload: null as (() => void) | null, src: '' }
    preloads.push(mock)
    return mock as unknown as HTMLImageElement
  } as unknown as typeof OriginalImage)

  useInspirationStore.setState({ items: [singleItem], detailItemId: null })
  const openDetail = () => useInspirationStore.getState().showDetail(singleItem.id)
  await act(async () =>
    root.render(
      <>
        <InspirationCard item={singleItem} pinned={false} onClick={openDetail} />
        <InspirationDetail />
      </>,
    ),
  )

  const cardImg = host.querySelector('[data-testid="inspiration-card"] img') as HTMLImageElement
  expect(cardImg.src).toBe(legacy480)
  act(() => {
    cardImg.dispatchEvent(new Event('error'))
  })
  const fallbackCardImg = host.querySelector(
    '[data-testid="inspiration-card"] img',
  ) as HTMLImageElement
  expect(fallbackCardImg.src).toBe(legacyPng)

  const openButton = host.querySelector('button[aria-label="旧域名单图案例"]') as HTMLButtonElement
  act(() => {
    openButton.click()
  })

  const detailImg = () =>
    document.body.querySelector('[data-testid="inspiration-detail"] img') as HTMLImageElement
  expect(detailImg().src).toBe(legacy480)
  expect(preloads[0]?.src).toBe(legacy1400)

  act(() => {
    detailImg().dispatchEvent(new Event('error'))
  })
  expect(detailImg().src).toBe(legacyPng)

  // 原图已成功显示后，即使预加载回调晚到也不会覆盖原图。
  act(() => {
    detailImg().dispatchEvent(new Event('load'))
    preloads[0]?.onload?.()
  })
  expect(detailImg().src).toBe(legacyPng)
})

it('单图详情 480px 瞬时失败且原图回退也失败时，允许采用已预加载成功的 1400px 大图', async () => {
  const preloads: Array<{ onload: (() => void) | null; src: string }> = []
  const OriginalImage = globalThis.Image
  vi.spyOn(globalThis, 'Image').mockImplementation(function MockImage() {
    const mock = { onload: null as (() => void) | null, src: '' }
    preloads.push(mock)
    return mock as unknown as HTMLImageElement
  } as unknown as typeof OriginalImage)

  useInspirationStore.setState({ items: [singleItem], detailItemId: singleItem.id })
  await act(async () => root.render(<InspirationDetail />))

  const detailImg = () =>
    document.body.querySelector('[data-testid="inspiration-detail"] img') as HTMLImageElement
  expect(detailImg().src).toBe(legacy480)

  // 480px 失败切入原图回退期间 1400px 预加载成功，随后原图也失败 → 自动落到可用的 1400px 大图且不循环。
  act(() => {
    detailImg().dispatchEvent(new Event('error'))
  })
  expect(detailImg().src).toBe(legacyPng)

  act(() => {
    preloads[0]?.onload?.()
  })
  expect(detailImg().src).toBe(legacyPng)

  act(() => {
    detailImg().dispatchEvent(new Event('error'))
  })
  expect(detailImg().src).toBe(legacy1400)

  act(() => {
    detailImg().dispatchEvent(new Event('error'))
  })
  expect(detailImg().src).toBe(legacy1400)
})

it('双栏参考图对比详情默认走 1400px JPEG 变换，失败后各自回退一次原图', async () => {
  const compareItem: InspirationItem = {
    ...singleItem,
    id: 'gpt-image-2-travel-journal-edit',
    referenceImages: [{ name: 'before.png', url: refPng }],
  }
  useInspirationStore.setState({
    items: [compareItem],
    detailItemId: compareItem.id,
  })
  await act(async () => root.render(<InspirationDetail />))

  const figures = () => [
    ...document.body.querySelectorAll<HTMLImageElement>(
      '[data-testid="inspiration-detail"] figure img',
    ),
  ]
  expect(figures().map((img) => img.src)).toEqual([ref1400, legacy1400])

  act(() => {
    for (const img of figures()) img.dispatchEvent(new Event('error'))
  })
  expect(figures().map((img) => img.src)).toEqual([refPng, legacyPng])

  act(() => {
    for (const img of figures()) img.dispatchEvent(new Event('error'))
  })
  expect(figures().map((img) => img.src)).toEqual([refPng, legacyPng])
})

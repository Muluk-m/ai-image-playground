// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import InspirationCard from '../../../../features/inspiration/components/InspirationCard'
import type { InspirationItem } from '../../../../features/inspiration/types'
import { reportClientError } from '../../../../lib/errorReporting'

vi.mock('../../../../lib/errorReporting', () => ({ reportClientError: vi.fn() }))

const thumbnailUrl = 'https://cms-r2.deepclick.com/test-cover.jpg'
const resizedUrl =
  'https://cms-r2.deepclick.com/cdn-cgi/image/width=480,quality=85,format=jpeg/test-cover.jpg'
const originalUrl = 'https://example.com/original.png?sig=private'
const item: InspirationItem = {
  id: 'cover',
  kind: 'showcase',
  title: '测试封面',
  prompt: 'test',
  thumbnailUrl,
  imageUrl: originalUrl,
  params: { size: '1024x1024' },
  recommendedModel: 'gpt-image-2.5-flare',
  recommendedProvider: 'openai-compat',
  category: '摄影与写实',
}

let host: HTMLDivElement
let root: Root
const open = vi.fn()
const measured = vi.fn()

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const render = (cover = item) =>
  act(() =>
    root.render(
      <InspirationCard item={cover} pinned={false} onClick={open} onMeasured={measured} />,
    ),
  )
const image = () => host.querySelector('img')
const fail = () =>
  act(() => {
    image()!.dispatchEvent(new Event('error'))
  })
const retry = () =>
  [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === '重试')

it('falls back once to the original and keeps it after successful decode', () => {
  render()
  expect(image()?.src).toBe(resizedUrl)
  fail()
  expect(image()?.src).toBe(originalUrl)
  expect(retry()).toBeUndefined()
  Object.defineProperties(image()!, {
    naturalWidth: { value: 1086 },
    naturalHeight: { value: 1448 },
  })
  act(() => {
    image()!.dispatchEvent(new Event('load'))
  })
  expect(measured).toHaveBeenCalledWith(1086, 1448)
  expect(image()?.src).toBe(originalUrl)
  expect(reportClientError).not.toHaveBeenCalled()
})

it('offers manual retry after both fail, reports once without secrets, and does not open the card', () => {
  render()
  fail()
  fail()
  expect(image()).toBeNull()
  expect(host.textContent).toContain('封面加载失败')
  expect(reportClientError).toHaveBeenCalledTimes(1)
  expect(reportClientError).toHaveBeenCalledWith(
    'error',
    expect.objectContaining({ message: 'inspiration_cover_failed' }),
    expect.objectContaining({ itemId: item.id, src: 'https://example.com/original.png' }),
  )
  retry()!.focus()
  act(() => retry()!.click())
  expect(image()?.src).toBe(resizedUrl)
  expect(document.activeElement?.getAttribute('aria-label')).toBe(item.title)
  expect(open).not.toHaveBeenCalled()
  fail()
  expect(image()?.src).toBe(originalUrl)
  expect(reportClientError).toHaveBeenCalledTimes(1)
})

it('loads same-origin originals with their signature but reports only resolved paths', () => {
  const cover = {
    ...item,
    thumbnailUrl: '/preview.jpg?token=private#preview',
    imageUrl: '/full.jpg?sig=private#full',
  }
  render(cover)
  fail()
  expect(image()?.src).toBe(`${location.origin}${cover.imageUrl}`)
  fail()
  expect(reportClientError).toHaveBeenCalledWith('error', expect.any(Error), {
    operation: 'inspiration.cover',
    itemId: item.id,
    src: `${location.origin}/full.jpg`,
    thumbnailSrc: `${location.origin}/preview.jpg`,
    fallbackAttempted: true,
  })
  render({ ...cover, imageUrl: '/replacement.jpg' })
  expect(image()?.src).toBe(`${location.origin}${cover.thumbnailUrl}`)
  fail()
  expect(image()?.src).toBe(`${location.origin}/replacement.jpg`)
  render({ ...cover, id: 'another', imageUrl: '/replacement.jpg' })
  expect(image()?.src).toBe(`${location.origin}${cover.thumbnailUrl}`)
})

it('skips the same request written as absolute and relative URLs with different fragments', () => {
  render({
    ...item,
    thumbnailUrl: '/photo.jpg?token=private#preview',
    imageUrl: `${location.origin}/photo.jpg?token=private#full`,
  })
  fail()
  expect(retry()).toBeDefined()
  expect(reportClientError).toHaveBeenCalledWith(
    'error',
    expect.any(Error),
    expect.objectContaining({
      src: `${location.origin}/photo.jpg`,
      thumbnailSrc: `${location.origin}/photo.jpg`,
      fallbackAttempted: false,
    }),
  )
})

it('preserves a different query on the same path for fallback', () => {
  render({ ...item, thumbnailUrl: '/photo.jpg?w=160', imageUrl: '/photo.jpg?sig=original' })
  fail()
  expect(image()?.src).toBe(`${location.origin}/photo.jpg?sig=original`)
  expect(reportClientError).not.toHaveBeenCalled()
})

it('does not request a non-HTTP fallback or expose its contents', () => {
  render({ ...item, imageUrl: 'data:image/png;base64,private' })
  fail()
  expect(retry()).toBeDefined()
  expect(reportClientError).toHaveBeenCalledWith('error', expect.any(Error), {
    operation: 'inspiration.cover',
    itemId: item.id,
    src: resizedUrl,
    thumbnailSrc: resizedUrl,
    fallbackAttempted: false,
  })
})

it('uses the raw CMS thumbnail when there is no separate original', () => {
  render({ ...item, thumbnailUrl: resizedUrl, imageUrl: undefined })
  fail()
  expect(image()?.src).toBe(thumbnailUrl)
})

it('resizes legacy muvloom-inspiration-assets PNGs and falls back to raw PNG before reporting', () => {
  const legacyPng =
    'https://muvloom-inspiration-assets.deepclick.com/inspirations/2026-09-28/cover.png'
  const legacyResized =
    'https://muvloom-inspiration-assets.deepclick.com/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/2026-09-28/cover.png'
  render({ ...item, id: 'travel-photo-2026-01', thumbnailUrl: legacyPng, imageUrl: legacyPng })
  expect(image()?.src).toBe(legacyResized)
  fail()
  expect(image()?.src).toBe(legacyPng)
  expect(reportClientError).not.toHaveBeenCalled()
  fail()
  expect(image()).toBeNull()
  expect(reportClientError).toHaveBeenCalledWith('error', expect.any(Error), {
    operation: 'inspiration.cover',
    itemId: 'travel-photo-2026-01',
    src: legacyPng,
    thumbnailSrc: legacyResized,
    fallbackAttempted: true,
  })
})

it('does not retry the same URL automatically and resets if the source changes', () => {
  render({ ...item, thumbnailUrl: originalUrl })
  fail()
  expect(image()).toBeNull()
  expect(retry()).toBeDefined()
  render()
  expect(image()?.src).toBe(resizedUrl)
  expect(retry()).toBeUndefined()
})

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
const fail = () => act(() => image()!.dispatchEvent(new Event('error')))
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
  act(() => image()!.dispatchEvent(new Event('load')))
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
})

it('uses the raw CMS thumbnail when there is no separate original', () => {
  render({ ...item, thumbnailUrl: resizedUrl, imageUrl: undefined })
  fail()
  expect(image()?.src).toBe(thumbnailUrl)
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

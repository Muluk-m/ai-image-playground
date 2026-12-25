// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  awaitGenerationVisible,
  noteGenerationVisible,
  settleGenerationVisible,
} from '../../lib/generationVisibility'

const track = vi.hoisted(() => vi.fn())
vi.mock('../../lib/posthog', () => ({ trackProductEvent: track }))

const imageAt = (top: number) => {
  const image = document.createElement('img')
  image.getBoundingClientRect = () => ({ top, bottom: top + 100, left: 0, right: 100 }) as DOMRect
  return image
}
beforeEach(() => track.mockClear())
afterEach(() => vi.useRealTimers())

it('视口内的首图只报一次', () => {
  awaitGenerationVisible('t1', performance.now())
  noteGenerationVisible('t1', imageAt(10))
  noteGenerationVisible('t1', imageAt(10))
  expect(track.mock.calls).toEqual([
    ['generation_visible', { task_id: 't1', total_ms: expect.any(Number) }],
  ])
})

it('懒加载提前取到的屏外图片不报，之后滚到也不补报', () => {
  awaitGenerationVisible('t2', performance.now())
  noteGenerationVisible('t2', imageAt(window.innerHeight + 200))
  noteGenerationVisible('t2', imageAt(10))
  expect(track).not.toHaveBeenCalled()
})

it('不是这次打开里发起的任务不报', () => {
  noteGenerationVisible('unknown', imageAt(10))
  expect(track).not.toHaveBeenCalled()
})

it('完成时卡片没挂载，用户过后才滚回来的不报', () => {
  vi.useFakeTimers()
  awaitGenerationVisible('t3', performance.now())
  settleGenerationVisible('t3')
  vi.advanceTimersByTime(60_000)
  noteGenerationVisible('t3', imageAt(10))
  expect(track).not.toHaveBeenCalled()
})

it('交付后紧接着画出来的照常报', () => {
  vi.useFakeTimers()
  awaitGenerationVisible('t4', performance.now())
  settleGenerationVisible('t4')
  vi.advanceTimersByTime(500)
  noteGenerationVisible('t4', imageAt(10))
  expect(track).toHaveBeenCalledTimes(1)
})

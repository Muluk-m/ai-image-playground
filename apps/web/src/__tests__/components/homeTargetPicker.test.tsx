// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import HomeTargetPicker from '../../components/creation/HomeTargetPicker'
import { resetSeenFeatures } from '../../lib/featureDiscovery'
import { useStore } from '../../store'

vi.mock('../../lib/clientCapabilities', async (original) => ({
  ...(await original<typeof import('../../lib/clientCapabilities')>()),
  isClientCapabilityEnabled: () => true,
}))
vi.mock('../../lib/channels/videoChannels', async (original) => ({
  ...(await original<typeof import('../../lib/channels/videoChannels')>()),
  isVideoModeAvailable: () => true,
}))

function press(target: Element, key: string) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
}

it('lists every creation route in one picker and keeps the shared draft when switching', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // 「批量生图」的 NEW 提示按日期到期，固定在上线窗口内。
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 24) })
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.releasePointerCapture = vi.fn()
  const previous = useStore.getState()
  resetSeenFeatures()
  const references = [{ id: 'kept', dataUrl: 'data:image/png;base64,AA' }]
  useStore.setState({ createTarget: 'video', prompt: 'keep this idea', inputImages: references })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    act(() => root.render(<HomeTargetPicker />))
    const trigger = () => host.querySelector<HTMLElement>('[role="combobox"]')!
    expect(trigger().getAttribute('aria-label')).toBe('选择创作方式')
    expect(trigger().textContent).toContain('视频生成')
    // 未体验批量生图前，父级选择器右上角亮一颗芽绿点
    expect(trigger().querySelector('[data-slot="feature-dot"]')).not.toBeNull()
    for (const target of ['canvas', 'chat', 'generate', 'batch'] as const) {
      press(trigger(), 'Enter')
      const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
      expect(options.map((option) => option.textContent)).toEqual([
        '智能创作',
        '图片生成',
        '批量生图NEW',
        '视频生成',
        '画布创作',
      ])
      const label = {
        canvas: '画布创作',
        chat: '智能创作',
        generate: '图片生成',
        batch: '批量生图',
      }[target]
      const option = options.find((one) => one.textContent?.startsWith(label))!
      act(() => option.focus())
      press(option, 'Enter')
      expect(useStore.getState().createTarget).toBe(target)
      expect(useStore.getState().prompt).toBe('keep this idea')
      expect(useStore.getState().inputImages).toEqual(references)
      expect(trigger().textContent).toContain(label)
    }
    // 选中体验「批量生图」后，父级绿点自动消隐
    expect(trigger().querySelector('[data-slot="feature-dot"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    host.remove()
    resetSeenFeatures()
    useStore.setState(previous)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

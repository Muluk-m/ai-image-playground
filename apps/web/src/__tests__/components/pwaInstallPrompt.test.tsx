// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import PwaInstallPrompt from '../../components/PwaInstallPrompt'
import { setLocale } from '../../i18n'
import {
  _resetPwaInstallForTesting,
  type BeforeInstallPromptEvent,
  installPwaPromptCapture,
} from '../../lib/pwaInstall'
import { useStore } from '../../store'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const IOS_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const IOS_CHROME_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1'
const IOS_WECHAT_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50'
const ANDROID_CHROME_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'
const DESKTOP_MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

function mockEnvironment({
  ua,
  mobileViewport = true,
  standalone = false,
}: {
  ua: string
  mobileViewport?: boolean
  standalone?: boolean
}) {
  Object.defineProperty(window.navigator, 'userAgent', { value: ua, configurable: true })
  Object.defineProperty(window.navigator, 'maxTouchPoints', {
    value: mobileViewport ? 5 : 0,
    configurable: true,
  })
  window.matchMedia = vi.fn((query: string) => ({
    matches:
      query === '(max-width: 767px)'
        ? mobileViewport
        : query === '(display-mode: standalone)'
          ? standalone
          : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
}

describe('PwaInstallPrompt', () => {
  let host: HTMLDivElement
  let root: Root
  const originalUa = window.navigator.userAgent
  const originalTouch = window.navigator.maxTouchPoints
  const originalMatchMedia = window.matchMedia

  beforeEach(() => {
    localStorage.clear()
    _resetPwaInstallForTesting()
    useStore.setState({ appMode: 'image', toast: null })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    act(() => root.unmount())
    host.remove()
    _resetPwaInstallForTesting()
    Object.defineProperty(window.navigator, 'userAgent', { value: originalUa, configurable: true })
    Object.defineProperty(window.navigator, 'maxTouchPoints', {
      value: originalTouch,
      configurable: true,
    })
    window.matchMedia = originalMatchMedia
    await setLocale('zh-CN')
    vi.restoreAllMocks()
  })

  it('does not render on desktop viewport', () => {
    mockEnvironment({ ua: DESKTOP_MAC_UA, mobileViewport: false })
    act(() => root.render(<PwaInstallPrompt />))
    expect(host.querySelector('aside')).toBeNull()
  })

  it('does not render in standalone display mode', () => {
    mockEnvironment({ ua: IOS_SAFARI_UA, mobileViewport: true, standalone: true })
    act(() => root.render(<PwaInstallPrompt />))
    expect(host.querySelector('aside')).toBeNull()
  })

  it('triggers native Android install prompt and shows success toast when accepted', async () => {
    mockEnvironment({ ua: ANDROID_CHROME_UA, mobileViewport: true })
    installPwaPromptCapture()

    const prompt = vi.fn(async () => {})
    const event = new Event('beforeinstallprompt', { cancelable: true }) as BeforeInstallPromptEvent
    event.prompt = prompt
    event.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' })
    window.dispatchEvent(event)

    act(() => root.render(<PwaInstallPrompt />))
    const installButton = host.querySelector<HTMLButtonElement>('aside button')
    expect(installButton?.textContent).toBe('安装')

    await act(async () => {
      installButton?.click()
    })

    expect(prompt).toHaveBeenCalledTimes(1)
    expect(host.querySelector('aside')).toBeNull()
    expect(useStore.getState().toast?.message).toBe('已添加到主屏幕')
  })

  it('falls back to manual guide in one click when native Android prompt throws', async () => {
    mockEnvironment({ ua: ANDROID_CHROME_UA, mobileViewport: true })
    installPwaPromptCapture()

    const event = new Event('beforeinstallprompt', { cancelable: true }) as BeforeInstallPromptEvent
    event.prompt = vi.fn(async () => {
      throw new DOMException('NotAllowedError')
    })
    event.userChoice = Promise.resolve({ outcome: 'dismissed', platform: 'web' })
    window.dispatchEvent(event)

    act(() => root.render(<PwaInstallPrompt />))
    const installButton = host.querySelector<HTMLButtonElement>('aside button')
    await act(async () => {
      installButton?.click()
    })

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('添加到主屏幕')
    expect(dialog?.textContent).toContain('菜单')
  })

  it('opens manual install guide on Android when native beforeinstallprompt is absent', async () => {
    mockEnvironment({ ua: ANDROID_CHROME_UA, mobileViewport: true })
    act(() => root.render(<PwaInstallPrompt />))

    const installButton = host.querySelector<HTMLButtonElement>('aside button')
    expect(installButton?.textContent).toBe('安装')

    await act(async () => {
      installButton?.click()
    })

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('添加到主屏幕')
    expect(dialog?.textContent).toContain('菜单')

    const doneButton = dialog?.querySelector<HTMLButtonElement>('button:last-of-type')
    act(() => {
      doneButton?.click()
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it('opens iOS Safari step-by-step guide overlay and closes on Escape', async () => {
    mockEnvironment({ ua: IOS_SAFARI_UA, mobileViewport: true })
    act(() => root.render(<PwaInstallPrompt />))

    const installButton = host.querySelector<HTMLButtonElement>('aside button')
    await act(async () => {
      installButton?.click()
    })

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('分享')
    expect(dialog?.textContent).toContain('添加到主屏幕')
    expect(dialog?.textContent).toContain('添加')

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it('shows browser toolbar share guide on third-party iOS browsers like Chrome', async () => {
    mockEnvironment({ ua: IOS_CHROME_UA, mobileViewport: true })
    act(() => root.render(<PwaInstallPrompt />))

    const installButton = host.querySelector<HTMLButtonElement>('aside button')
    await act(async () => {
      installButton?.click()
    })

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('浏览器工具栏')
    expect(dialog?.textContent).toContain('添加到主屏幕')
  })

  it('guides iOS in-app browsers like WeChat to open in Safari first', async () => {
    mockEnvironment({ ua: IOS_WECHAT_UA, mobileViewport: true })
    act(() => root.render(<PwaInstallPrompt />))

    const installButton = host.querySelector<HTMLButtonElement>('aside button')
    await act(async () => {
      installButton?.click()
    })

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('先在 Safari 中打开')
  })

  it('hides when dismissed and stays hidden across remounts', () => {
    mockEnvironment({ ua: IOS_SAFARI_UA, mobileViewport: true })
    act(() => root.render(<PwaInstallPrompt />))

    const closeButton = host.querySelector<HTMLButtonElement>('button[aria-label="关闭安装提示"]')
    expect(closeButton).not.toBeNull()
    act(() => {
      closeButton?.click()
    })
    expect(host.querySelector('aside')).toBeNull()

    act(() => root.unmount())
    root = createRoot(host)
    act(() => root.render(<PwaInstallPrompt />))
    expect(host.querySelector('aside')).toBeNull()
  })

  it('hides in canvas mode and updates copy when locale changes to English', async () => {
    mockEnvironment({ ua: IOS_SAFARI_UA, mobileViewport: true })
    act(() => root.render(<PwaInstallPrompt />))
    expect(host.querySelector('aside')?.textContent).toContain('安装幕芽')

    await act(async () => {
      await setLocale('en')
    })
    expect(host.querySelector('aside')?.textContent).toContain('Install Muvloom')

    act(() => {
      useStore.setState({ appMode: 'canvas' })
    })
    expect(host.querySelector('aside')).toBeNull()
  })
})

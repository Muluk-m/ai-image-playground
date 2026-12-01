// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  _resetPwaInstallForTesting,
  type BeforeInstallPromptEvent,
  detectPwaPlatform,
  dismissPwaInstall,
  getPwaInstallSnapshot,
  installPwaPromptCapture,
  isPwaDismissCooldownActive,
  isStandaloneDisplayMode,
  PWA_DISMISS_COOLDOWN_MS,
  triggerNativePwaInstall,
} from '../../lib/pwaInstall'

function setUserAgent(ua: string, maxTouchPoints = 0, platform = ''): void {
  Object.defineProperty(window.navigator, 'userAgent', { value: ua, configurable: true })
  Object.defineProperty(window.navigator, 'maxTouchPoints', {
    value: maxTouchPoints,
    configurable: true,
  })
  Object.defineProperty(window.navigator, 'platform', { value: platform, configurable: true })
}

function createPromptEvent(outcome: 'accepted' | 'dismissed' = 'accepted') {
  const prompt = vi.fn(async () => {})
  const event = new Event('beforeinstallprompt', { cancelable: true }) as BeforeInstallPromptEvent
  event.prompt = prompt
  event.userChoice = Promise.resolve({ outcome, platform: 'web' })
  return { event, prompt }
}

describe('pwaInstall', () => {
  const originalUa = window.navigator.userAgent
  const originalTouch = window.navigator.maxTouchPoints
  const originalPlatform = window.navigator.platform

  beforeEach(() => {
    localStorage.clear()
    _resetPwaInstallForTesting()
  })

  afterEach(() => {
    _resetPwaInstallForTesting()
    setUserAgent(originalUa, originalTouch, originalPlatform)
    vi.restoreAllMocks()
  })

  it('classifies mobile and desktop platforms accurately', () => {
    expect(
      detectPwaPlatform({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        maxTouchPoints: 5,
      }),
    ).toBe('ios-safari')

    expect(
      detectPwaPlatform({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        maxTouchPoints: 5,
        platform: 'MacIntel',
      }),
    ).toBe('ios-safari')

    expect(
      detectPwaPlatform({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1',
        maxTouchPoints: 5,
      }),
    ).toBe('ios-other')

    expect(
      detectPwaPlatform({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50',
        maxTouchPoints: 5,
      }),
    ).toBe('ios-other')

    expect(
      detectPwaPlatform({
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
        maxTouchPoints: 5,
      }),
    ).toBe('android')

    expect(
      detectPwaPlatform({
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; ALN-AL00; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.50',
        maxTouchPoints: 5,
      }),
    ).toBe('android-inapp')

    expect(
      detectPwaPlatform({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        maxTouchPoints: 0,
        platform: 'MacIntel',
      }),
    ).toBe('unsupported')
  })

  it('detects standalone display modes and android-app referrer', () => {
    const fakeWin = {
      matchMedia: (q: string) => ({ matches: q === '(display-mode: standalone)' }),
      navigator: {},
    } as unknown as Window
    expect(isStandaloneDisplayMode(fakeWin, { referrer: '' } as Document)).toBe(true)

    const iosStandaloneWin = {
      matchMedia: () => ({ matches: false }),
      navigator: { standalone: true },
    } as unknown as Window
    expect(isStandaloneDisplayMode(iosStandaloneWin, { referrer: '' } as Document)).toBe(true)

    const twaWin = {
      matchMedia: () => ({ matches: false }),
      navigator: {},
    } as unknown as Window
    expect(
      isStandaloneDisplayMode(twaWin, {
        referrer: 'android-app://online.muvloom.app/',
      } as Document),
    ).toBe(true)

    expect(
      isStandaloneDisplayMode(twaWin, { referrer: 'https://muvloom.online/' } as Document),
    ).toBe(false)
  })

  it('persists dismissal cooldown and expires after 7 days', () => {
    const t0 = 1_700_000_000_000
    expect(isPwaDismissCooldownActive(t0)).toBe(false)
    dismissPwaInstall(t0)
    expect(isPwaDismissCooldownActive(t0 + 1000)).toBe(true)
    expect(isPwaDismissCooldownActive(t0 + PWA_DISMISS_COOLDOWN_MS - 1)).toBe(true)
    expect(isPwaDismissCooldownActive(t0 + PWA_DISMISS_COOLDOWN_MS)).toBe(false)
  })

  it('captures beforeinstallprompt on Android only and consumes it once', async () => {
    setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    )
    installPwaPromptCapture()
    const desktopPrompt = createPromptEvent('accepted')
    window.dispatchEvent(desktopPrompt.event)
    expect(desktopPrompt.event.defaultPrevented).toBe(false)
    expect(getPwaInstallSnapshot().canPromptNative).toBe(false)

    setUserAgent(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
      5,
    )
    const androidPrompt = createPromptEvent('accepted')
    window.dispatchEvent(androidPrompt.event)
    expect(androidPrompt.event.defaultPrevented).toBe(true)
    expect(getPwaInstallSnapshot().canPromptNative).toBe(true)

    const outcome = await triggerNativePwaInstall()
    expect(androidPrompt.prompt).toHaveBeenCalledTimes(1)
    expect(outcome).toBe('accepted')
    expect(getPwaInstallSnapshot().installed).toBe(true)
    expect(getPwaInstallSnapshot().canPromptNative).toBe(false)
    expect(await triggerNativePwaInstall()).toBe('unavailable')
  })

  it('marks dismissed for the current session when native prompt is declined', async () => {
    setUserAgent(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
      5,
    )
    installPwaPromptCapture()
    const declined = createPromptEvent('dismissed')
    window.dispatchEvent(declined.event)

    const outcome = await triggerNativePwaInstall()
    expect(outcome).toBe('dismissed')
    expect(getPwaInstallSnapshot().dismissed).toBe(true)
    // Declining native prompt hides only for this session without setting 7-day cooldown.
    expect(isPwaDismissCooldownActive()).toBe(false)
  })

  it('hides on appinstalled event and clears deferred prompt', () => {
    setUserAgent(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
      5,
    )
    installPwaPromptCapture()
    const { event } = createPromptEvent('accepted')
    window.dispatchEvent(event)
    expect(getPwaInstallSnapshot().canPromptNative).toBe(true)

    window.dispatchEvent(new Event('appinstalled'))
    expect(getPwaInstallSnapshot().installed).toBe(true)
    expect(getPwaInstallSnapshot().canPromptNative).toBe(false)
  })
})

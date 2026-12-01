/**
 * 移动端 PWA 安装引导的平台探测、原生安装事件捕获与冷却期状态。
 *
 * 浏览器可能在 React 挂载前就派发 `beforeinstallprompt`，因此启动时尽早调用
 * `installPwaPromptCapture()` 接住事件，只对窄屏移动端抑制默认迷你提示条，不打扰桌面与宽屏平板。
 */
import { safeLocalStorage } from './authScope'

export type PwaInstallPlatform =
  | 'android'
  | 'android-inapp'
  | 'ios-safari'
  | 'ios-browser'
  | 'ios-inapp'
  | 'unsupported'

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
}

export interface PwaEnvironment {
  userAgent: string
  maxTouchPoints: number
  platform?: string
}

export interface PwaInstallSnapshot {
  platform: PwaInstallPlatform
  standalone: boolean
  canPromptNative: boolean
  dismissed: boolean
  installed: boolean
}

const DISMISSED_AT_KEY = 'aip.pwaInstallDismissedAt'
export const PWA_DISMISS_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000
export const PWA_MOBILE_VIEWPORT_QUERY = '(max-width: 767px)'

const IN_APP_BROWSER_RE =
  /MicroMessenger|DingTalk|Lark|Feishu|Weibo|QQ\/|FBAN|FBAV|Instagram|Line\//i
const ANDROID_WEBVIEW_RE = /; wv\)/i
const IOS_THIRD_PARTY_BROWSER_RE = /CriOS|FxiOS|EdgiOS|OPiOS|UCBrowser|Quark|Baidu|DuckDuckGo/i

let deferredPrompt: BeforeInstallPromptEvent | null = null
let installedInSession = false
let dismissedInSession = false
let captureInstalled = false
let cachedSnapshot: PwaInstallSnapshot | null = null
const listeners = new Set<() => void>()

function emitChange(): void {
  cachedSnapshot = null
  for (const listener of listeners) listener()
}

export function detectPwaPlatform(env?: PwaEnvironment): PwaInstallPlatform {
  const source: PwaEnvironment | null =
    env ??
    (typeof navigator === 'undefined'
      ? null
      : {
          userAgent: navigator.userAgent ?? '',
          maxTouchPoints: navigator.maxTouchPoints ?? 0,
          platform: navigator.platform ?? '',
        })
  if (!source) return 'unsupported'

  const ua = source.userAgent
  const isIos =
    /iPhone|iPod|iPad/i.test(ua) ||
    ((/Macintosh/i.test(ua) || source.platform === 'MacIntel') && source.maxTouchPoints > 1)

  if (isIos) {
    if (IN_APP_BROWSER_RE.test(ua)) return 'ios-inapp'
    if (IOS_THIRD_PARTY_BROWSER_RE.test(ua)) return 'ios-browser'
    // Safari UA 带 Safari/ 且不含上述标识；其余未知内置 WebView 归为 ios-inapp。
    if (/Safari\//i.test(ua)) return 'ios-safari'
    return 'ios-inapp'
  }

  if (/Android/i.test(ua)) {
    if (IN_APP_BROWSER_RE.test(ua) || ANDROID_WEBVIEW_RE.test(ua)) return 'android-inapp'
    return 'android'
  }

  return 'unsupported'
}

export function isStandaloneDisplayMode(
  win: Window | undefined = typeof window === 'undefined' ? undefined : window,
  doc: Document | undefined = typeof document === 'undefined' ? undefined : document,
): boolean {
  if (!win) return false
  if (
    win.matchMedia?.('(display-mode: standalone)').matches ||
    win.matchMedia?.('(display-mode: fullscreen)').matches ||
    win.matchMedia?.('(display-mode: minimal-ui)').matches
  ) {
    return true
  }
  const nav = win.navigator as Navigator & { standalone?: boolean }
  if (nav?.standalone === true) return true
  if (doc?.referrer?.startsWith('android-app://')) return true
  return false
}

export function isPwaDismissCooldownActive(now: number = Date.now()): boolean {
  const raw = safeLocalStorage.getItem(DISMISSED_AT_KEY)
  if (!raw) return false
  const timestamp = Number(raw)
  if (!Number.isFinite(timestamp) || timestamp <= 0) return false
  return now - timestamp < PWA_DISMISS_COOLDOWN_MS
}

export function dismissPwaInstall(now: number = Date.now()): void {
  dismissedInSession = true
  safeLocalStorage.setItem(DISMISSED_AT_KEY, String(now))
  emitChange()
}

export function dismissPwaInstallForSession(): void {
  dismissedInSession = true
  emitChange()
}

export function getPwaInstallSnapshot(): PwaInstallSnapshot {
  if (cachedSnapshot) return cachedSnapshot
  const platform = detectPwaPlatform()
  const standalone = isStandaloneDisplayMode()
  const dismissed = dismissedInSession || isPwaDismissCooldownActive()
  cachedSnapshot = {
    platform,
    standalone,
    canPromptNative: platform === 'android' && deferredPrompt !== null,
    dismissed,
    installed: installedInSession,
  }
  return cachedSnapshot
}

export function subscribePwaInstall(listener: () => void): () => void {
  installPwaPromptCapture()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function handleBeforeInstallPrompt(event: Event): void {
  if (detectPwaPlatform() !== 'android') return
  // 宽屏 Android（平板/折叠屏展开态 ≥768px）不会渲染自定义移动端引导条，不拦截浏览器默认提示。
  if (typeof window === 'undefined' || !window.matchMedia?.(PWA_MOBILE_VIEWPORT_QUERY).matches) {
    return
  }
  const promptEvent = event as BeforeInstallPromptEvent
  if (typeof promptEvent.prompt !== 'function') return
  event.preventDefault()
  deferredPrompt = promptEvent
  // 浏览器再次发出可安装信号，说明当前未安装；清掉本会话的残留标记。
  installedInSession = false
  emitChange()
}

function handleAppInstalled(): void {
  deferredPrompt = null
  installedInSession = true
  emitChange()
}

let standaloneQuery: MediaQueryList | null = null
const handleStandaloneChange = () => emitChange()

export function installPwaPromptCapture(): void {
  if (captureInstalled || typeof window === 'undefined') return
  captureInstalled = true
  window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
  window.addEventListener('appinstalled', handleAppInstalled)
  standaloneQuery = window.matchMedia?.('(display-mode: standalone)') ?? null
  standaloneQuery?.addEventListener?.('change', handleStandaloneChange)
}

export async function triggerNativePwaInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const promptEvent = deferredPrompt
  if (!promptEvent) return 'unavailable'
  // BeforeInstallPromptEvent 按规范只能消费一次；先置空防止重复点击二次调用。
  deferredPrompt = null
  emitChange()
  try {
    await promptEvent.prompt()
    const choice = await promptEvent.userChoice
    if (choice?.outcome === 'accepted') {
      installedInSession = true
      emitChange()
      return 'accepted'
    }
    dismissedInSession = true
    emitChange()
    return 'dismissed'
  } catch {
    // prompt() 抛错（如手势失效或事件已失效）时回退为 unavailable，让同一次点击直接弹出手动引导。
    emitChange()
    return 'unavailable'
  }
}

/** 仅供测试：清理模块级捕获状态与监听。 */
export function _resetPwaInstallForTesting(): void {
  if (captureInstalled && typeof window !== 'undefined') {
    window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
    window.removeEventListener('appinstalled', handleAppInstalled)
    standaloneQuery?.removeEventListener?.('change', handleStandaloneChange)
  }
  captureInstalled = false
  standaloneQuery = null
  deferredPrompt = null
  installedInSession = false
  dismissedInSession = false
  cachedSnapshot = null
  listeners.clear()
}

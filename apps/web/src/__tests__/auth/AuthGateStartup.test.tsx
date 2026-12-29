// @vitest-environment jsdom
import { IDBFactory } from 'fake-indexeddb'
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOOT_STAGE_EVENT } from '../../boot/constants'
import { allCapabilitiesOff } from '../fixtures/capabilities'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

const SESSION_HINT = 'image_playground_signed_in'

function clearSessionHint() {
  document.cookie = `${SESSION_HINT}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT`
}

function markSessionHint() {
  document.cookie = `${SESSION_HINT}=1; Path=/`
}

beforeEach(() => {
  vi.resetModules()
  history.replaceState(null, '', '/')
  localStorage.clear()
  sessionStorage.clear()
  clearSessionHint()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      switch (new URL(input, 'https://bff.example.com').pathname) {
        case '/runtime-config.json':
          return Response.json({ bff: { enabled: true, baseUrl: 'https://bff.example.com' } })
        case '/api/capabilities':
          return Response.json({ ...allCapabilitiesOff(), 'accounts:login': true })
        case '/api/auth/me':
          return Response.json({ user: { id: 'alice', username: 'alice', status: 'active' } })
        case '/api/auth/refresh':
          return Response.json({
            ok: true,
            access_expires_at: Date.now() + 7 * 24 * 60 * 60 * 1000,
          })
        case '/api/auth/oauth/providers':
          return Response.json({
            providers: [],
            loginMethods: { password: true, registration: false },
          })
        case '/api/channels':
          return Response.json({ channels: [] })
        default:
          throw new Error(`unexpected startup request: ${input}`)
      }
    }),
  )
  // Keep AuthGate and its entire eager import graph real. Only replace the lazy workspace's
  // unrelated rendering; its actual store must hydrate at the same post-authentication seam.
  vi.doMock('../../App', async () => {
    const { useStore } = await import('../../store')
    return {
      default: function Workspace() {
        const dismissed = useStore((s) => s.libraryCoachDismissed)
        return <main data-testid="workspace" data-coach-dismissed={String(dismissed)} />
      },
    }
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(async () => {
  vi.useRealTimers()
  clearSessionHint()
  await act(async () => root.unmount())
  host.remove()
  vi.doUnmock('../../App')
  vi.unstubAllGlobals()
})

/**
 * Fakes only the timer functions, before boot so AuthGate's retry backoff (1s, then 2s) is
 * scheduled on the fake clock. The clock still follows real time, so fetch, IndexedDB and React
 * keep their own scheduling; advanceRetryClock then jumps over the backoff without waiting.
 */
function useRetryClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
}

async function advanceRetryClock(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function saveCoachState(key: string, dismissed: boolean) {
  localStorage.setItem(
    key,
    JSON.stringify({
      version: 1,
      state: {
        inspirationCoachDismissed: true,
        libraryCoachDismissed: dismissed,
        libraryPanelOpened: false,
      },
    }),
  )
}

async function boot(expectReady = true) {
  // Match main.tsx: static AuthGate imports precede capability discovery and identity lookup.
  const { AuthGate } = await import('../../auth/AuthGate')
  const { loadRuntimeConfig } = await import('../../lib/runtimeConfig')
  const { preloadChannels } = await import('../../lib/channels/bootstrapChannels')
  const { bootstrapClientCapabilities } = await import('../../lib/clientCapabilities')
  await loadRuntimeConfig()
  preloadChannels(true, 'https://bff.example.com')
  await bootstrapClientCapabilities(true, 'https://bff.example.com')
  let accountDataStarted = false
  const onStage = (event: Event) => {
    if ('detail' in event && event.detail === 'account-data') accountDataStarted = true
  }
  document.addEventListener(BOOT_STAGE_EVENT, onStage)
  await act(async () =>
    root.render(
      <StrictMode>
        <AuthGate />
      </StrictMode>,
    ),
  )
  await act(async () => vi.dynamicImportSettled())
  try {
    await vi.waitFor(async () => {
      await act(async () => {})
      if (expectReady) expect(host.querySelector('[data-testid="workspace"]')).not.toBeNull()
      else expect(accountDataStarted).toBe(true)
    })
  } finally {
    document.removeEventListener(BOOT_STAGE_EVENT, onStage)
  }
}

function coachDismissed(): string | null | undefined {
  return host.querySelector('[data-testid="workspace"]')?.getAttribute('data-coach-dismissed')
}

it.each([
  true,
  false,
])('opens the workspace while credits are pending (signed in: %s)', async (signedIn) => {
  if (signedIn) markSessionHint()
  const request = vi.mocked(fetch)
  const original = request.getMockImplementation()!
  let finish!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => {
    finish = resolve
  })
  request.mockImplementation(async (...args) => {
    const url = String(args[0])
    if (url.endsWith('/api/capabilities')) {
      return Response.json({
        ...allCapabilitiesOff(),
        'accounts:login': true,
        'billing:credits': true,
      })
    }
    if (url.endsWith('/api/billing/account')) return pending
    return original(...args)
  })
  try {
    await boot()
    expect(
      request.mock.calls.filter(([url]) => String(url).endsWith('/api/billing/account')),
    ).toHaveLength(signedIn ? 1 : 0)
  } finally {
    finish(Response.json({}, { status: 503 }))
  }
})

describe('authenticated startup coach state', () => {
  it('keeps a returning user’s coach dismissed instead of reading anonymous defaults', async () => {
    markSessionHint()
    saveCoachState('image-playground', false)
    saveCoachState('image-playground:user-alice', true)

    await boot()

    expect(coachDismissed()).toBe('true')
    expect(
      vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/api/channels')),
    ).toHaveLength(1)
  })

  it('does not inherit an anonymous visitor’s dismissal for a user who has not seen the coach', async () => {
    markSessionHint()
    saveCoachState('image-playground', true)
    saveCoachState('image-playground:user-alice', false)

    await boot()

    expect(coachDismissed()).toBe('false')
  })
})

describe('fallback startup', () => {
  it('opens the existing user workspace without requesting login or adoption', async () => {
    saveCoachState('image-playground', false)
    saveCoachState('image-playground:user-alice', true)
    const fetchMock = vi.mocked(fetch)
    const original = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (...args) => {
      if (String(args[0]).endsWith('/api/capabilities'))
        return Response.json({ ...allCapabilitiesOff(), 'accounts:local-recovery': true })
      if (String(args[0]).endsWith('/api/channels'))
        return Response.json({ channels: [{ id: 'public-model', models: [] }] })
      return original(...args)
    })
    await boot()
    expect(coachDismissed()).toBe('true')
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/auth/'))).toBe(false)
    const { getStoredChannels } = await import('../../lib/channels/channelStore')
    expect(getStoredChannels().map((channel) => channel.id)).toEqual(['public-model'])
    const { scopedStorageName } = await import('../../lib/authScope')
    expect(scopedStorageName('image-playground')).toBe('image-playground:user-alice')
    const { AUTH_SESSION_EXPIRED_EVENT } = await import('../../lib/authClient')
    await act(async () => window.dispatchEvent(new Event(AUTH_SESSION_EXPIRED_EVENT)))
    expect(host.querySelector('[data-testid="workspace"]')).not.toBeNull()
  })
})

describe('connection recovery', () => {
  it('retries a failed channel request and opens the workspace without a click', async () => {
    markSessionHint()
    let channelsAvailable = false
    const fetchMock = vi.mocked(fetch)
    const original = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (...args) => {
      if (String(args[0]).endsWith('/api/channels') && !channelsAvailable)
        return Response.json({ error: 'unavailable' }, { status: 503 })
      return original(...args)
    })

    useRetryClock()
    await boot(false)
    expect(host.textContent).toContain('正在准备工作台')
    await advanceRetryClock(1100)
    expect(host.textContent).toContain('连接暂时中断')
    expect(host.querySelector('section[aria-live="polite"]')).not.toBeNull()

    channelsAvailable = true
    await advanceRetryClock(2100)
    expect(host.querySelector('[data-testid="workspace"]')).not.toBeNull()
  })
})

it('opens an agent-enabled workspace without a migration request', async () => {
  markSessionHint()
  const fetchMock = vi.mocked(fetch)
  const original = fetchMock.getMockImplementation()!
  fetchMock.mockImplementation(async (...args) => {
    if (String(args[0]).endsWith('/api/capabilities'))
      return Response.json({ ...allCapabilitiesOff(), 'accounts:login': true, 'agent:chat': true })
    return original(...args)
  })

  await boot()
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/conversations/adopt'))).toBe(
    false,
  )
})

describe('anonymous startup', () => {
  /** 401 的 /api/auth/me 不再是拦路虎：访客照样进工作台，channel 清单也照拉。 */
  async function bootAnonymously(): Promise<void> {
    const fetchMock = vi.mocked(fetch)
    const original = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (...args) => {
      if (String(args[0]).endsWith('/api/auth/me'))
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      return original(...args)
    })
    await boot()
  }

  it('retries channel discovery for a visitor after a temporary failure', async () => {
    let channelsAvailable = false
    const fetchMock = vi.mocked(fetch)
    const original = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (...args) => {
      if (String(args[0]).endsWith('/api/auth/me'))
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      if (String(args[0]).endsWith('/api/channels') && !channelsAvailable)
        return Response.json({ error: 'unavailable' }, { status: 503 })
      return original(...args)
    })

    useRetryClock()
    await boot(false)
    expect(host.querySelector('[data-testid="workspace"]')).toBeNull()
    channelsAvailable = true
    await advanceRetryClock(1100)
    expect(host.querySelector('[data-testid="workspace"]')).not.toBeNull()
  })

  it('mounts the workspace for a visitor without a session', async () => {
    history.replaceState(null, '', '/pricing')
    await bootAnonymously()

    const calls = vi.mocked(fetch).mock.calls
    expect(calls.some(([url]) => String(url).includes('/api/auth/me'))).toBe(false)
    expect(calls.some(([url]) => String(url).includes('/api/channels'))).toBe(true)
    const { scopedStorageName } = await import('../../lib/authScope')
    expect(scopedStorageName('image-playground')).toBe('image-playground')
    expect(document.body.querySelector('.auth-dialog')).toBeNull()
  })

  it('opens the login dialog when a logged-out visitor lands on /image', async () => {
    history.replaceState(null, '', '/image')
    await bootAnonymously()

    expect(host.querySelector('[data-testid="workspace"]')).not.toBeNull()
    expect(document.body.querySelector('.auth-dialog')).not.toBeNull()
  })

  it('does not open the login dialog for a signed-in user on /image', async () => {
    markSessionHint()
    history.replaceState(null, '', '/image')
    await boot()

    expect(host.querySelector('[data-testid="workspace"]')).not.toBeNull()
    expect(document.body.querySelector('.auth-dialog')).toBeNull()
  })

  it('does not reopen the login dialog after it is dismissed in the same session', async () => {
    history.replaceState(null, '', '/image')
    await bootAnonymously()
    expect(document.body.querySelector('.auth-dialog')).not.toBeNull()

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭登录框"]')?.click()
    })
    expect(document.body.querySelector('.auth-dialog')).toBeNull()

    await act(async () => {
      history.pushState(null, '', '/pricing')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(document.body.querySelector('.auth-dialog')).toBeNull()

    await act(async () => {
      history.pushState(null, '', '/image')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(document.body.querySelector('.auth-dialog')).toBeNull()

    const { requireAccount } = await import('../../auth/loginPrompt')
    await act(async () => {
      requireAccount()
    })
    expect(document.body.querySelector('.auth-dialog')).not.toBeNull()
  })

  it('does not open the login dialog on excluded routes', async () => {
    history.replaceState(null, '', '/pricing')
    await bootAnonymously()
    expect(document.body.querySelector('.auth-dialog')).toBeNull()

    for (const path of ['/terms', '/privacy', '/device', '/connect', '/changelog']) {
      await act(async () => {
        history.pushState(null, '', path)
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      expect(document.body.querySelector('.auth-dialog'), path).toBeNull()
    }

    await act(async () => {
      history.pushState(null, '', '/image')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(document.body.querySelector('.auth-dialog')).not.toBeNull()
  })

  it('does not reopen the login dialog when sessionStorage cannot persist dismissal', async () => {
    history.replaceState(null, '', '/image')
    await bootAnonymously()
    expect(document.body.querySelector('.auth-dialog')).not.toBeNull()

    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    })
    try {
      await act(async () => {
        document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭登录框"]')?.click()
      })
      expect(document.body.querySelector('.auth-dialog')).toBeNull()

      await act(async () => {
        history.pushState(null, '', '/pricing')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      await act(async () => {
        history.pushState(null, '', '/image')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      expect(document.body.querySelector('.auth-dialog')).toBeNull()
    } finally {
      setItem.mockRestore()
    }
  })

  it('does not auto-open the login dialog for crawlers', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (compatible; Googlebot/2.1)',
    )
    history.replaceState(null, '', '/image')
    await bootAnonymously()

    expect(host.querySelector('[data-testid="workspace"]')).not.toBeNull()
    expect(document.body.querySelector('.auth-dialog')).toBeNull()
  })
  it('opens the login intent after anonymous boot and removes only that parameter', async () => {
    history.replaceState(null, '', '/image?login=1&from=website#draft')
    await bootAnonymously()

    expect(document.body.querySelector('.auth-dialog')).not.toBeNull()
    expect(window.location.href).toContain('/image?from=website#draft')
  })

  it('consumes a login intent for a signed-in user without opening a dialog', async () => {
    markSessionHint()
    history.replaceState(null, '', '/explore?login=1&from=website#draft')
    await boot()

    expect(document.body.querySelector('.auth-dialog')).toBeNull()
    expect(window.location.href).toContain('/explore?from=website#draft')
  })

  it('opens the login dialog when a gated action asks for an account', async () => {
    history.replaceState(null, '', '/pricing')
    await bootAnonymously()
    const { requireAccount } = await import('../../auth/loginPrompt')

    let allowed = true
    await act(async () => {
      allowed = requireAccount()
    })

    expect(allowed).toBe(false)
    expect(document.body.querySelector('.auth-dialog')).not.toBeNull()
    expect(host.querySelector('[data-testid="workspace"]')).not.toBeNull()
  })

  it('closing the login dialog cancels the interrupted send', async () => {
    history.replaceState(null, '', '/pricing')
    await bootAnonymously()
    const { queuePendingSubmission, hasPendingSubmission } = await import(
      '../../auth/pendingSubmission'
    )
    const { requireAccount } = await import('../../auth/loginPrompt')
    await queuePendingSubmission({
      kind: 'heroCanvas',
      draft: { prompt: 'a blue lantern', references: [] },
    })
    await act(async () => {
      requireAccount()
    })
    expect(document.body.querySelector('.auth-dialog')).not.toBeNull()
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭登录框"]')?.click()
    })
    await vi.waitFor(async () => expect(await hasPendingSubmission()).toBe(false))
    expect(document.body.querySelector('.auth-dialog')).toBeNull()
  })

  it('keeps the workspace up and offers a re-login when the session expires', async () => {
    markSessionHint()
    await boot()
    const { AUTH_SESSION_EXPIRED_EVENT } = await import('../../lib/authClient')

    await act(async () => window.dispatchEvent(new Event(AUTH_SESSION_EXPIRED_EVENT)))

    expect(host.querySelector('[data-testid="workspace"]')).not.toBeNull()
    const card = host.textContent ?? ''
    expect(card).toContain('登录状态已失效')

    const relogin = Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '重新登录',
    )
    await act(async () => relogin?.click())

    expect(document.body.querySelector('.auth-dialog')).not.toBeNull()
  })
})

describe('session refresh on startup', () => {
  const ROTATED_AT = 'image-playground.session-rotated-at'

  function count(path: string): number {
    return vi
      .mocked(fetch)
      .mock.calls.filter(
        ([url]) => new URL(String(url), 'https://bff.example.com').pathname === path,
      ).length
  }

  function stubAuth(handle: (path: string) => Response | undefined): void {
    const fetchMock = vi.mocked(fetch)
    const original = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (...args) => {
      const path = new URL(String(args[0]), 'https://bff.example.com').pathname
      return handle(path) ?? original(...args)
    })
  }

  it('keeps a valid access session without rotating when it rotated recently', async () => {
    markSessionHint()
    localStorage.setItem(ROTATED_AT, String(Date.now()))
    await boot()
    expect(count('/api/auth/me')).toBeGreaterThan(0)
    expect(count('/api/auth/refresh')).toBe(0)
  })

  it('rotates once for a session with no rotation record, such as a pre-chain legacy login', async () => {
    markSessionHint()
    await boot()
    expect(count('/api/auth/refresh')).toBe(1)
    expect(Number(localStorage.getItem(ROTATED_AT))).toBeGreaterThan(0)
  })

  it('rotates only after the access session is rejected, then signs the user in', async () => {
    markSessionHint()
    localStorage.setItem(ROTATED_AT, String(Date.now()))
    let accessValid = false
    stubAuth((path) => {
      if (path === '/api/auth/me' && !accessValid)
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      if (path === '/api/auth/refresh') accessValid = true
      return undefined
    })
    await boot()
    expect(count('/api/auth/refresh')).toBe(1)
    expect(host.textContent ?? '').not.toContain('登录状态已失效')
  })

  it('offers a re-login when both access and refresh are rejected', async () => {
    markSessionHint()
    stubAuth((path) =>
      path === '/api/auth/me' || path === '/api/auth/refresh'
        ? Response.json({ error: 'unauthorized' }, { status: 401 })
        : undefined,
    )
    await boot()
    expect(count('/api/auth/refresh')).toBe(1)
    expect(host.textContent ?? '').toContain('登录状态已失效')
  })

  it('does not report an expired session when refresh fails for a transient reason', async () => {
    markSessionHint()
    stubAuth((path) => {
      if (path === '/api/auth/me') return Response.json({ error: 'unauthorized' }, { status: 401 })
      if (path === '/api/auth/refresh')
        return Response.json({ error: 'bad_gateway' }, { status: 502 })
      return undefined
    })
    await boot()
    expect(host.textContent ?? '').not.toContain('登录状态已失效')
  })
})

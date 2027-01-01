// @vitest-environment jsdom
import { OAUTH_SESSION_QUERY_PARAM, USER_SESSION_HINT_COOKIE } from '@image-playground/shared'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EARLY_REQUESTS_KEY, LAST_USER_KEY } from '../../boot/constants'
import { takeEarlyCapabilities, takeEarlyUser } from '../../boot/earlyRequests'
import * as inline from '../../boot/earlyRequestsPlugin'
import {
  accessRefreshDue,
  discardStartupUser,
  noteBrowserSession,
  preloadCurrentUser,
  shouldProbeSession,
  takeStartupUser,
} from '../../lib/authClient'
import {
  bootstrapClientCapabilities,
  isClientCapabilityEnabled,
} from '../../lib/clientCapabilities'
import { getRuntimeConfig, loadRuntimeConfig } from '../../lib/runtimeConfig'
import { allCapabilitiesOff } from '../fixtures/capabilities'

const BASE = 'https://bff.example.com'
const USER = { id: 'user-1', username: 'tester' }
const calls: string[] = []
let config: () => Response
let me: () => Promise<Response>

function run() {
  window.Function(inline.EARLY_REQUESTS_SCRIPT)()
}
const count = (path: string) => calls.filter((url) => url.endsWith(path)).length

beforeEach(() => {
  calls.length = 0
  config = () => Response.json({ bff: { enabled: true, baseUrl: `${BASE}/` } })
  me = async () => Response.json({ user: USER })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      calls.push(input)
      if (input.endsWith('/runtime-config.json')) return config()
      if (input.endsWith('/api/capabilities'))
        return Response.json({ ...allCapabilitiesOff(), 'accounts:login': true })
      return me()
    }),
  )
})

afterEach(async () => {
  discardStartupUser()
  noteBrowserSession(null)
  Reflect.deleteProperty(window, EARLY_REQUESTS_KEY)
  localStorage.clear()
  document.cookie = `${USER_SESSION_HINT_COOKIE}=; max-age=0`
  history.replaceState(null, '', '/')
  await bootstrapClientCapabilities(false, '')
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('starts config, capabilities and the session lookup once, and the app reuses all three', async () => {
  localStorage.setItem(LAST_USER_KEY, JSON.stringify(USER.id))
  run()
  await loadRuntimeConfig()
  expect(getRuntimeConfig().bff.enabled).toBe(true)
  preloadCurrentUser()
  await bootstrapClientCapabilities(true, BASE, true)
  expect(isClientCapabilityEnabled('accounts:login')).toBe(true)
  await expect(takeStartupUser()).resolves.toEqual(USER)
  expect(calls).toEqual(['/runtime-config.json', `${BASE}/api/capabilities`, `${BASE}/api/auth/me`])

  // 重试不能拿到旧结果。
  await bootstrapClientCapabilities(true, BASE, true)
  expect(count('/api/capabilities')).toBe(2)
})

it('asks for the config again when the early request fails', async () => {
  let failed = false
  config = () => {
    if (!failed) {
      failed = true
      throw new TypeError('offline')
    }
    return Response.json({ bff: { enabled: true, baseUrl: BASE } })
  }
  run()
  await expect(loadRuntimeConfig()).resolves.toMatchObject({ bff: { enabled: true } })
  expect(calls).toEqual(['/runtime-config.json', '/runtime-config.json'])
})

it('asks for the config again after a temporary server error, but accepts a missing file', async () => {
  let status = 503
  config = () => {
    const current = status
    status = 200
    return Response.json({ bff: { enabled: true, baseUrl: BASE } }, { status: current })
  }
  run()
  await expect(loadRuntimeConfig()).resolves.toMatchObject({ bff: { enabled: true } })
  expect(count('/runtime-config.json')).toBe(2)

  calls.length = 0
  config = () => new Response('', { status: 404 })
  run()
  await expect(loadRuntimeConfig()).resolves.toMatchObject({ bff: { enabled: false } })
  expect(count('/runtime-config.json')).toBe(1)
})

/** 一直不返回、只响应取消的请求。 */
const hang = (init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('x', 'AbortError')))
  })

it('times out a hanging config request without AbortSignal.timeout', async () => {
  vi.useFakeTimers()
  const native = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout')
  Reflect.deleteProperty(AbortSignal, 'timeout')
  try {
    let requests = 0
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: string, init?: RequestInit) =>
        ++requests === 1
          ? hang(init)
          : Promise.resolve(Response.json({ bff: { enabled: false, baseUrl: BASE } })),
      ),
    )
    run()
    if (native) Object.defineProperty(AbortSignal, 'timeout', native)
    const loaded = loadRuntimeConfig()
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(loaded).resolves.toMatchObject({ bff: { baseUrl: BASE } })
    expect(requests).toBe(2)
  } finally {
    if (native) Object.defineProperty(AbortSignal, 'timeout', native)
    vi.useRealTimers()
  }
})

it.each([
  [
    'network failure',
    () => {
      throw new TypeError('offline')
    },
  ],
  ['server error', () => Response.json({ error: 'unavailable' }, { status: 503 })],
])('retries capabilities immediately when the early request hits a %s', async (_name, fail) => {
  vi.useFakeTimers()
  try {
    let attempts = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.endsWith('/runtime-config.json')) return config()
        if (input.endsWith('/api/capabilities')) {
          attempts++
          if (attempts === 1) return fail()
          return Response.json({ ...allCapabilitiesOff(), 'accounts:login': true })
        }
        return me()
      }),
    )
    run()
    await loadRuntimeConfig()
    await bootstrapClientCapabilities(true, BASE, true)
    expect(attempts).toBe(2)
    expect(isClientCapabilityEnabled('accounts:login')).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('cancels a hanging early capability request once a retry answers', async () => {
  vi.useFakeTimers()
  try {
    let signal: AbortSignal | null | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string, init?: RequestInit) => {
        if (input.endsWith('/runtime-config.json')) return Promise.resolve(config())
        if (signal) return Promise.resolve(Response.json(allCapabilitiesOff()))
        signal = init?.signal
        return hang(init)
      }),
    )
    run()
    await loadRuntimeConfig()
    const ready = bootstrapClientCapabilities(true, BASE, true)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await ready
    expect(signal?.aborted).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('asks for the user again after a network failure but keeps an unauthorized answer', async () => {
  localStorage.setItem(LAST_USER_KEY, JSON.stringify(USER.id))
  let failed = false
  me = async () => {
    if (failed) return Response.json({ user: USER })
    failed = true
    throw new TypeError('offline')
  }
  run()
  await loadRuntimeConfig()
  preloadCurrentUser()
  await expect(takeStartupUser()).resolves.toEqual(USER)
  expect(count('/api/auth/me')).toBe(2)

  calls.length = 0
  me = async () => Response.json({ error: 'unauthorized' }, { status: 401 })
  run()
  await loadRuntimeConfig()
  preloadCurrentUser()
  await expect(takeStartupUser()).rejects.toMatchObject({ status: 401 })
  expect(count('/api/auth/me')).toBe(1)
})

it('drops the early user when another tab switched accounts before the app started', async () => {
  const farExpiry = Date.now() + 7 * 24 * 60 * 60 * 1000
  const soonExpiry = Date.now() + 60_000
  const other = { id: 'someone-else', username: 'other' }
  localStorage.setItem(LAST_USER_KEY, JSON.stringify(USER.id))
  me = async () => Response.json({ user: USER, access_expires_at: soonExpiry })
  run()
  await loadRuntimeConfig()
  await vi.waitFor(() => expect(count('/api/auth/me')).toBe(1))
  localStorage.setItem(LAST_USER_KEY, JSON.stringify(other.id))
  me = async () => Response.json({ user: other, access_expires_at: farExpiry })
  preloadCurrentUser()
  await vi.waitFor(() => expect(count('/api/auth/me')).toBe(2))
  expect(accessRefreshDue()).toBe(false)
  await expect(takeStartupUser()).resolves.toEqual(other)
  expect(count('/api/auth/me')).toBe(2)
})

it('ignores an early user older than five seconds and reuses the fresh lookup', async () => {
  const farExpiry = Date.now() + 7 * 24 * 60 * 60 * 1000
  const soonExpiry = Date.now() + 60_000
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  localStorage.setItem(LAST_USER_KEY, JSON.stringify(USER.id))
  me = async () => Response.json({ user: USER, access_expires_at: soonExpiry })
  run()
  await loadRuntimeConfig()
  await vi.waitFor(() => expect(count('/api/auth/me')).toBe(1))
  now += 5_001
  me = async () => Response.json({ user: USER, access_expires_at: farExpiry })
  preloadCurrentUser()
  await vi.waitFor(() => expect(count('/api/auth/me')).toBe(2))
  expect(accessRefreshDue()).toBe(false)
  await expect(takeStartupUser()).resolves.toEqual(USER)
  expect(count('/api/auth/me')).toBe(2)
})

it('reuses the fallback user lookup after the early request fails later', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  localStorage.setItem(LAST_USER_KEY, JSON.stringify(USER.id))
  let rejectEarly: (error: Error) => void = () => {}
  const pending = new Promise<Response>((_resolve, reject) => {
    rejectEarly = reject
  })
  let meCalls = 0
  me = async () => {
    meCalls++
    if (meCalls === 1) return pending
    return Response.json({ user: USER })
  }
  run()
  await loadRuntimeConfig()
  now += 4_000
  preloadCurrentUser()
  now += 2_000
  rejectEarly(new TypeError('offline'))
  await vi.waitFor(() => expect(count('/api/auth/me')).toBe(2))
  await expect(takeStartupUser()).resolves.toEqual(USER)
  expect(count('/api/auth/me')).toBe(2)
})

it('only talks to the API origin configured for this site', async () => {
  config = () =>
    Response.json({
      bff: { enabled: true, baseUrl: BASE, baseUrlsByOrigin: { [location.origin]: 'https://b' } },
    })
  run()
  await loadRuntimeConfig()
  expect(calls).toContain('https://b/api/capabilities')
  expect(count(`${BASE}/api/capabilities`)).toBe(0)
  expect(takeEarlyCapabilities(BASE)).toBeUndefined()
  expect(takeEarlyUser(BASE)).toBeUndefined()

  calls.length = 0
  config = () => Response.json({ bff: { enabled: false, baseUrl: BASE } })
  run()
  await loadRuntimeConfig()
  expect(calls).toEqual(['/runtime-config.json'])
})

it.each([
  ['non-canonical key', { 'https://SITE.example:443/': 'https://b.example' }],
  ['non-canonical value', { 'https://site.example': 'https://b.example/' }],
  ['invalid entry', { 'https://site.example': 'not a url' }],
  ['wrong shape', ['https://b.example']],
  ['null', null],
])('leaves the API origin to the app when the mapping has a %s', async (_name, origins) => {
  localStorage.setItem(LAST_USER_KEY, JSON.stringify(USER.id))
  config = () => Response.json({ bff: { enabled: true, baseUrl: BASE, baseUrlsByOrigin: origins } })
  run()
  await loadRuntimeConfig()
  expect(calls).toEqual(['/runtime-config.json'])
})

it.each([
  ['guest', () => {}],
  ['remembered user', () => localStorage.setItem(LAST_USER_KEY, '"user-1"')],
  ['confirmed guest', () => localStorage.setItem(LAST_USER_KEY, 'null')],
  ['corrupt mark', () => localStorage.setItem(LAST_USER_KEY, '{')],
  [
    'hint cookie',
    () => {
      document.cookie = `${USER_SESSION_HINT_COOKIE}=1`
    },
  ],
  ['OAuth landing', () => history.replaceState(null, '', '/?auth_session=1')],
  ['other OAuth value', () => history.replaceState(null, '', '/?auth_session=0')],
])('looks up the session under the same condition as the app: %s', async (_name, arrange) => {
  arrange()
  run()
  await loadRuntimeConfig()
  expect(count('/api/auth/me') === 1).toBe(shouldProbeSession())
})

it('spells the shared cookie and query names correctly', () => {
  expect(inline.OAUTH_SESSION_QUERY_PARAM).toBe(OAUTH_SESSION_QUERY_PARAM)
  expect(inline.USER_SESSION_HINT_COOKIE).toBe(USER_SESSION_HINT_COOKIE)
})

it('is inlined only into the workspace entry', () => {
  const plugin = inline.earlyRequestsPlugin()
  expect(plugin.transformIndexHtml('<div id="boot"></div>')).toHaveLength(1)
  expect(plugin.transformIndexHtml('<div id="root"></div>')).toBeUndefined()
})

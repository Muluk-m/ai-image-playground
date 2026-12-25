// @vitest-environment jsdom
import { IDBFactory } from 'fake-indexeddb'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setSignedIn } from '../../auth/loginPrompt'
import type * as ClientCapabilities from '../../lib/clientCapabilities'
import { readGptPremiumBody, useGptPremiumLocked } from '../../lib/gptPremium'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const account = vi.hoisted(() => ({ id: 'gemini-member' }))
vi.mock('../../auth/AuthContext', () => ({ useAuth: () => ({ user: account }) }))
vi.mock('../../lib/clientCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof ClientCapabilities>()),
  isClientCapabilityEnabled: () => true,
}))
vi.mock('../../lib/runtimeConfig', () => ({ bffBaseUrl: () => '' }))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('readGptPremiumBody', () => {
  it('reads the member tier and high-quality flags', () => {
    expect(
      readGptPremiumBody({
        premium: false,
        member: false,
        maxTier: '2K',
        highQuality: false,
      }),
    ).toMatchObject({
      premium: false,
      member: false,
      maxTier: '2K',
      highQuality: false,
      locked: true,
      memberOnly: true,
    })
    expect(
      readGptPremiumBody({ premium: true, member: true, maxTier: '4K', highQuality: true }),
    ).toMatchObject({
      maxTier: '4K',
      highQuality: true,
      locked: false,
      memberOnly: false,
    })
  })

  it('keeps an older payload that only sends premium', () => {
    expect(readGptPremiumBody({ premium: true })).toMatchObject({
      member: true,
      maxTier: '4K',
      highQuality: true,
    })
    expect(readGptPremiumBody({ premium: false })).toMatchObject({
      member: false,
      maxTier: '2K',
      highQuality: false,
    })
  })
})

it('renews an expired session instead of treating a member as locked', async () => {
  account.id = 'expired-session-member'
  setSignedIn(true)
  vi.stubGlobal('indexedDB', new IDBFactory())
  const requested: string[] = []
  let renewed = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      requested.push(url)
      if (url.endsWith('/api/auth/refresh')) {
        renewed = true
        return Response.json({ ok: true })
      }
      return renewed
        ? Response.json({ premium: true, member: true, maxTier: '4K', highQuality: true })
        : new Response(null, { status: 401 })
    }),
  )
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(MembershipProbe)))
    await vi.waitFor(() => expect(host.textContent).toBe('4K'))
    expect(requested.filter((url) => url.endsWith('/api/auth/refresh'))).toHaveLength(1)
  } finally {
    act(() => root.unmount())
    setSignedIn(false)
  }
})

function MembershipProbe() {
  const access = useGptPremiumLocked('gemini-nano-banana-2.1', false)
  return access.settled ? access.maxTier : 'pending'
}

it.each([true, false])('reads Gemini membership with GPT off: %s', async (member) => {
  account.id = `gemini-member-${member}`
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ premium: false, member, maxTier: '2K', highQuality: false })),
      ),
  )
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(MembershipProbe)))
    expect(host.textContent).toBe(member ? '4K' : '2K')
  } finally {
    act(() => root.unmount())
  }
})

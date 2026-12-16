// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoginDialog } from '../../auth/LoginDialog'
import { setLocale } from '../../i18n'
import { bootstrapClientCapabilities } from '../../lib/clientCapabilities'
import { _setRuntimeConfigForTesting } from '../../lib/runtimeConfig'
import { allCapabilitiesOff } from '../fixtures/capabilities'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  setLocale('zh-CN')
  _setRuntimeConfigForTesting({ bff: { enabled: true, baseUrl: 'https://api.example.com' } })
  window.history.replaceState(null, '', '/')
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  await bootstrapClientCapabilities(false, '')
})

async function requestResetExpecting(response: () => Response): Promise<string> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      if (String(input).includes('/api/capabilities')) {
        return Response.json({ ...allCapabilitiesOff(), 'accounts:email-verification': true })
      }
      if (String(input).includes('/api/auth/password-reset/request')) return response()
      if (
        String(input).includes('/api/auth/login-options') ||
        String(input).includes('login-methods')
      ) {
        return Response.json({
          providers: [],
          loginMethods: { password: true, registration: true },
        })
      }
      return Response.json({ providers: [], loginMethods: { password: true, registration: true } })
    }),
  )
  await bootstrapClientCapabilities(true, 'https://api.example.com')
  await act(async () => {
    root.render(<LoginDialog onClose={vi.fn()} />)
  })
  const forgot = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
    b.textContent?.includes('忘记密码'),
  )
  expect(forgot).toBeDefined()
  await act(async () => {
    forgot!.click()
  })
  const email = document.body.querySelector<HTMLInputElement>(
    'input[type="email"], input[autocomplete="username"], input[autocomplete="email"]',
  )
  expect(email).not.toBeNull()
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(email, 'someone@example.com')
    email!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    document.body
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  await act(async () => {})
  return document.body.textContent ?? ''
}

describe('LoginDialog password reset rate limit message', () => {
  it('shows the wait in minutes when the 429 carries retry_after', async () => {
    const text = await requestResetExpecting(() =>
      Response.json({ error: 'rate_limited', retry_after: 1500 }, { status: 429 }),
    )
    expect(text).toContain('请求过于频繁，请 25 分钟后再试。')
  })

  it('shows the wait in seconds when under a minute', async () => {
    const text = await requestResetExpecting(() =>
      Response.json({ error: 'rate_limited', retry_after: 42 }, { status: 429 }),
    )
    expect(text).toContain('请求过于频繁，请 42 秒后再试。')
  })

  it('falls back to the generic message when retry_after is absent', async () => {
    const text = await requestResetExpecting(() =>
      Response.json({ error: 'rate_limited' }, { status: 429 }),
    )
    expect(text).toContain('请求过于频繁，请稍后再试。')
  })
})

import { describe, expect, it } from 'bun:test'

process.env.ADMIN_PASSWORD = 'test-pass-1234'
process.env.ADMIN_COOKIE_SECRET = 'test-cookie-secret-32-bytes-min!!'
process.env.BFF_INTERNAL_URL = 'http://bff.test:37377'
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? ''
process.env.INTERNAL_API_TOKEN = 'fixture-service-credential-alpha'
delete process.env.ADMIN_CORS_ALLOWED_ORIGINS
delete process.env.ADMIN_FRONTEND_ORIGIN

const { config, getAdminCapabilities, loadAdminCapabilities } = await import(
  '../../../server/config'
)

describe('admin CORS config', () => {
  it('does not open credentialed CORS when the frontend origin is missing', () => {
    expect(config.corsOrigins).toBe('')
  })
})

describe('loadAdminCapabilities', () => {
  it('starts the read-only skeleton without a service credential when login is disabled', async () => {
    const requests: Array<{ url: string; authorization: string | null }> = []
    const disabledFetch = async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('authorization'),
      })
      return Response.json({ 'accounts:login': false, 'accounts:sync': false })
    }

    delete process.env.INTERNAL_API_TOKEN
    try {
      await loadAdminCapabilities(disabledFetch)
      expect(getAdminCapabilities()).toEqual({ accountsLogin: false, accountsSync: false })
      expect(() => config.assertValid()).not.toThrow()
      expect(requests).toEqual([
        { url: 'http://bff.test:37377/api/capabilities', authorization: null },
      ])
    } finally {
      process.env.INTERNAL_API_TOKEN = 'fixture-service-credential-alpha'
    }
  })

  it('denies sync when the manifest omits it', async () => {
    await loadAdminCapabilities(async () => Response.json({ 'accounts:login': true }))
    expect(getAdminCapabilities()).toEqual({ accountsLogin: true, accountsSync: false })
  })

  it('requires the service credential when login is enabled', async () => {
    const enabledFetch = async () =>
      Response.json({ 'accounts:login': true, 'accounts:sync': true })

    await loadAdminCapabilities(enabledFetch)
    delete process.env.INTERNAL_API_TOKEN
    try {
      expect(getAdminCapabilities()).toEqual({ accountsLogin: true, accountsSync: true })
      expect(() => config.assertValid()).toThrow('Missing env: INTERNAL_API_TOKEN')
    } finally {
      process.env.INTERNAL_API_TOKEN = 'fixture-service-credential-alpha'
    }
  })
})

describe('config.posthogProjectUrl', () => {
  const withProjectUrl = (value: string | undefined): string => {
    const previous = process.env.POSTHOG_PROJECT_URL
    if (value === undefined) delete process.env.POSTHOG_PROJECT_URL
    else process.env.POSTHOG_PROJECT_URL = value
    try {
      return config.posthogProjectUrl
    } finally {
      if (previous === undefined) delete process.env.POSTHOG_PROJECT_URL
      else process.env.POSTHOG_PROJECT_URL = previous
    }
  }

  it('is empty when unset, so the errors page hides the PostHog links', () => {
    expect(withProjectUrl(undefined)).toBe('')
    expect(withProjectUrl('   ')).toBe('')
  })

  it('keeps an http(s) project URL and strips trailing slashes', () => {
    expect(withProjectUrl('https://us.posthog.com/project/797563')).toBe(
      'https://us.posthog.com/project/797563',
    )
    expect(withProjectUrl('https://us.posthog.com/project/797563///')).toBe(
      'https://us.posthog.com/project/797563',
    )
    expect(withProjectUrl('http://localhost:8010/project/1/')).toBe(
      'http://localhost:8010/project/1',
    )
  })

  it('drops credentials, query and hash instead of passing them into links', () => {
    expect(withProjectUrl('https://user:pw@us.posthog.com/project/1?x=1#y')).toBe(
      'https://us.posthog.com/project/1',
    )
  })

  it('rejects non-http(s) schemes and unparseable values', () => {
    expect(withProjectUrl('javascript:alert(1)')).toBe('')
    expect(withProjectUrl('ftp://us.posthog.com/project/1')).toBe('')
    expect(withProjectUrl('us.posthog.com/project/1')).toBe('')
    expect(withProjectUrl('not a url')).toBe('')
  })
})

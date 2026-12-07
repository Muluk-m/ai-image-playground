import { describe, expect, it } from 'bun:test'
import {
  ANALYTICS_EVENTS,
  analyticsLengthBucket,
  parseAnalyticsClientConfig,
  sanitizeAnalyticsUrl,
} from '../analytics'

const KEY = 'phc_testProjectKey0123456789abcdefABCDEF'

describe('analytics catalog', () => {
  it('names every event in snake_case object_action form', () => {
    for (const name of Object.keys(ANALYTICS_EVENTS)) {
      expect(name).toMatch(/^[a-z]+(_[a-z]+)+$/)
    }
  })
})

describe('parseAnalyticsClientConfig', () => {
  it('accepts a well-formed config', () => {
    expect(
      parseAnalyticsClientConfig({
        projectKey: KEY,
        host: 'https://us.i.posthog.com/',
        environment: 'prod',
        sessionReplay: true,
      }),
    ).toEqual({
      projectKey: KEY,
      host: 'https://us.i.posthog.com',
      environment: 'prod',
      sessionReplay: true,
    })
  })

  it('rejects missing, private or malformed values', () => {
    expect(parseAnalyticsClientConfig(null)).toBeNull()
    expect(
      parseAnalyticsClientConfig({
        projectKey: 'phx_secret',
        host: 'https://a.b',
        environment: 'prod',
      }),
    ).toBeNull()
    expect(
      parseAnalyticsClientConfig({ projectKey: KEY, host: 'http://a.b', environment: 'prod' }),
    ).toBeNull()
    expect(
      parseAnalyticsClientConfig({
        projectKey: KEY,
        host: 'https://a.b/path',
        environment: 'prod',
      }),
    ).toBeNull()
    expect(
      parseAnalyticsClientConfig({ projectKey: KEY, host: 'https://a.b', environment: 'PROD!' }),
    ).toBeNull()
  })
})

describe('sanitizeAnalyticsUrl', () => {
  it('keeps attribution parameters and drops everything else', () => {
    expect(
      sanitizeAnalyticsUrl(
        'https://muvloom.online/p/abc?code=oauth-secret&utm_source=x&ref=friend&login=1#token',
      ),
    ).toBe('https://muvloom.online/p/abc?utm_source=x&ref=friend')
    expect(sanitizeAnalyticsUrl('https://muvloom.online/image')).toBe(
      'https://muvloom.online/image',
    )
    expect(sanitizeAnalyticsUrl('not a url')).toBeNull()
  })
})

describe('analyticsLengthBucket', () => {
  it('reports buckets instead of lengths', () => {
    expect(analyticsLengthBucket(0)).toBe('0')
    expect(analyticsLengthBucket(12)).toBe('1-20')
    expect(analyticsLengthBucket(400)).toBe('101-500')
    expect(analyticsLengthBucket(9000)).toBe('2000+')
  })
})

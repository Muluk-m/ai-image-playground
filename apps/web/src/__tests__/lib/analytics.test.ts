import type { AnalyticsClientConfig } from '@image-playground/shared'
import type { PostHog } from 'posthog-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  _resetAnalyticsForTesting,
  identifyAnalyticsUser,
  posthogOptions,
  privacySignalsOptOut,
  resetAnalytics,
  sanitizeCapturedProperties,
  startAnalytics,
  trackEvent,
} from '../../lib/analytics'

const CONFIG: AnalyticsClientConfig = {
  projectKey: 'phc_testProjectKey0123456789abcdefABCDEF',
  host: 'https://us.i.posthog.com',
  environment: 'prod',
  sessionReplay: false,
}

function fakePostHog() {
  let distinctId = 'anon-1'
  const client = {
    init: vi.fn(),
    register: vi.fn(),
    capture: vi.fn(),
    identify: vi.fn((id: string) => {
      distinctId = id
    }),
    reset: vi.fn(),
    get_distinct_id: () => distinctId,
  }
  return { client, load: async () => ({ default: client as unknown as PostHog }) }
}

afterEach(() => {
  _resetAnalyticsForTesting()
  vi.unstubAllGlobals()
})

describe('startAnalytics', () => {
  it('never loads the SDK without a config and drops queued calls', async () => {
    const { client, load } = fakePostHog()
    const loader = vi.fn(load)
    trackEvent('pricing_viewed', { surface: 'page' })
    await startAnalytics(null, loader)
    trackEvent('pricing_viewed', { surface: 'page' })
    expect(loader).not.toHaveBeenCalled()
    expect(client.capture).not.toHaveBeenCalled()
  })

  it('stays off when the browser sends Do Not Track', async () => {
    vi.stubGlobal('navigator', { ...navigator, doNotTrack: '1' })
    const { load } = fakePostHog()
    const loader = vi.fn(load)
    await startAnalytics(CONFIG, loader)
    expect(loader).not.toHaveBeenCalled()
  })

  it('initialises once, then replays calls queued before the SDK loaded', async () => {
    const { client, load } = fakePostHog()
    trackEvent('login_prompt_shown', { reason: 'gated-action' })
    identifyAnalyticsUser('user-1')
    await startAnalytics(CONFIG, load)
    await startAnalytics(CONFIG, load)
    identifyAnalyticsUser('user-1')
    resetAnalytics()

    expect(client.init).toHaveBeenCalledTimes(1)
    expect(client.init.mock.calls[0]![0]).toBe(CONFIG.projectKey)
    expect(client.register).toHaveBeenCalledWith(
      expect.objectContaining({ environment: 'prod', event_source: 'web' }),
    )
    expect(client.capture).toHaveBeenCalledWith('login_prompt_shown', { reason: 'gated-action' })
    expect(client.identify).toHaveBeenCalledTimes(1)
    expect(client.identify).toHaveBeenCalledWith('user-1')
    expect(client.reset).toHaveBeenCalledTimes(1)
  })
})

describe('posthogOptions', () => {
  it('keeps autocapture, surveys, flags and replay off by default and masks replay content', () => {
    const options = posthogOptions(CONFIG)
    expect(options).toMatchObject({
      api_host: CONFIG.host,
      ui_host: 'https://us.posthog.com',
      person_profiles: 'identified_only',
      capture_pageview: 'history_change',
      capture_pageleave: true,
      autocapture: false,
      disable_surveys: true,
      advanced_disable_flags: true,
      disable_session_recording: true,
      respect_dnt: true,
    })
    expect(options.session_recording?.maskAllInputs).toBe(true)
    expect(options.session_recording?.blockSelector).toContain('img')
    expect(posthogOptions({ ...CONFIG, sessionReplay: true }).disable_session_recording).toBe(false)
  })
})

describe('sanitizeCapturedProperties', () => {
  it('strips query strings and fragments from URL properties', () => {
    expect(
      sanitizeCapturedProperties({
        $current_url: 'https://muvloom.online/image?login=1&utm_source=x#frag',
        $referrer: '$direct',
        $initial_referrer: 'https://accounts.google.com/o/oauth2?code=secret',
        other: 'kept',
      }),
    ).toEqual({
      $current_url: 'https://muvloom.online/image?utm_source=x',
      $referrer: '$direct',
      $initial_referrer: 'https://accounts.google.com/o/oauth2',
      other: 'kept',
    })
  })
  it('also cleans first-touch and session-entry URLs nested in $set / $set_once', () => {
    const out = sanitizeCapturedProperties({
      $session_entry_url: 'https://muvloom.online/oauth/callback?code=abc&state=1',
      $set: { $current_url: 'https://muvloom.online/?invite=XYZ' },
      $set_once: {
        $initial_current_url: 'https://muvloom.online/?invite=XYZ&ref=x',
        $initial_referrer: '$direct',
      },
    })
    expect(out).toEqual({
      $session_entry_url: 'https://muvloom.online/oauth/callback',
      $set: { $current_url: 'https://muvloom.online/' },
      $set_once: {
        $initial_current_url: 'https://muvloom.online/?ref=x',
        $initial_referrer: '$direct',
      },
    })
  })
})

describe('privacySignalsOptOut', () => {
  it('honours Do Not Track and Global Privacy Control', () => {
    expect(privacySignalsOptOut({ doNotTrack: '1' } as Navigator)).toBe(true)
    expect(
      privacySignalsOptOut({ doNotTrack: null, globalPrivacyControl: true } as Navigator & {
        globalPrivacyControl: boolean
      }),
    ).toBe(true)
    expect(privacySignalsOptOut({ doNotTrack: null } as Navigator, {} as Window)).toBe(false)
  })
})

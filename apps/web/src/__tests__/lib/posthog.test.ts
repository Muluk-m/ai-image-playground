// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockPostHog = vi.hoisted(() => ({
  init: vi.fn(),
  register: vi.fn(),
  identify: vi.fn(),
  reset: vi.fn(),
  captureException: vi.fn(),
  _isIdentified: vi.fn(() => false),
}))

vi.mock('posthog-js', () => ({ default: mockPostHog }))

import {
  _resetPostHogForTesting,
  capturePostHogException,
  identifyPostHogUser,
  initPostHog,
  resetPostHogUser,
  sanitizePostHogEvent,
} from '../../lib/posthog'

function setHostAndAgent(hostname: string, userAgent: string): void {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...window.location, hostname },
  })
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: userAgent,
  })
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('posthog integration', () => {
  const originalLocation = window.location
  const originalUserAgent = navigator.userAgent

  beforeEach(() => {
    _resetPostHogForTesting()
    vi.clearAllMocks()
    mockPostHog._isIdentified.mockReturnValue(false)
    setHostAndAgent('muvloom.online', 'Mozilla/5.0 Chrome/130.0.0.0')
  })

  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent })
  })

  it('skips initialization on localhost and drops buffered exceptions', async () => {
    setHostAndAgent('localhost', 'Mozilla/5.0 Chrome/130.0.0.0')
    capturePostHogException(new Error('early'))
    initPostHog({ apiKey: 'phc_test', apiHost: 'https://us.i.posthog.com', environment: 'test' })
    await flushMicrotasks()
    expect(mockPostHog.init).not.toHaveBeenCalled()
    expect(mockPostHog.captureException).not.toHaveBeenCalled()
  })

  it('skips initialization for HeadlessChrome automation', async () => {
    setHostAndAgent('muvloom.online', 'Mozilla/5.0 HeadlessChrome/130.0.0.0')
    initPostHog({ apiKey: 'phc_test', apiHost: 'https://us.i.posthog.com', environment: 'prod' })
    await flushMicrotasks()
    expect(mockPostHog.init).not.toHaveBeenCalled()
  })

  it('lazy-loads posthog-js, registers super props, and flushes queued identify & exceptions', async () => {
    const earlyError = new Error('boom')
    capturePostHogException(earlyError, { error_kind: 'error', trace_id: 'a'.repeat(32) })
    identifyPostHogUser({ id: 'u_1', username: 'alice', nickname: 'Alice' })

    initPostHog({
      apiKey: 'phc_test',
      apiHost: 'https://us.i.posthog.com',
      environment: 'prod',
    })
    await vi.waitFor(() => {
      expect(mockPostHog.init).toHaveBeenCalledTimes(1)
    })

    expect(mockPostHog.init).toHaveBeenCalledWith(
      'phc_test',
      expect.objectContaining({
        api_host: 'https://us.i.posthog.com',
        capture_exceptions: false,
        mask_all_text: true,
        person_profiles: 'identified_only',
        before_send: sanitizePostHogEvent,
        session_recording: expect.objectContaining({
          maskAllInputs: true,
          maskTextSelector: expect.stringContaining('[contenteditable]'),
        }),
      }),
    )
    expect(mockPostHog.register).toHaveBeenCalledWith(
      expect.objectContaining({ environment: 'prod', device_id: expect.any(String) }),
    )
    expect(mockPostHog.identify).toHaveBeenCalledWith('u_1', {
      username: 'alice',
      name: 'Alice',
    })
    expect(mockPostHog.captureException).toHaveBeenCalledWith(earlyError, {
      error_kind: 'error',
      trace_id: 'a'.repeat(32),
    })

    // Repeated identify for same user is deduplicated; reset clears it.
    identifyPostHogUser({ id: 'u_1', username: 'alice' })
    expect(mockPostHog.identify).toHaveBeenCalledTimes(1)
    resetPostHogUser()
    expect(mockPostHog.reset).toHaveBeenCalledTimes(1)
    identifyPostHogUser({ id: 'u_1', username: 'alice' })
    expect(mockPostHog.identify).toHaveBeenCalledTimes(2)
  })

  it('applies queued reset once posthog-js finishes loading and respects onlyIfIdentified', async () => {
    mockPostHog._isIdentified.mockReturnValue(true)
    resetPostHogUser({ onlyIfIdentified: true })

    initPostHog({ apiKey: 'phc_test', apiHost: 'https://us.i.posthog.com', environment: 'prod' })
    await vi.waitFor(() => {
      expect(mockPostHog.reset).toHaveBeenCalledTimes(1)
    })

    mockPostHog._isIdentified.mockReturnValue(false)
    resetPostHogUser({ onlyIfIdentified: true })
    expect(mockPostHog.reset).toHaveBeenCalledTimes(1)
  })

  it('strips query parameters from URL properties in before_send', () => {
    const sanitized = sanitizePostHogEvent({
      uuid: 'evt_1',
      event: '$pageview',
      timestamp: new Date(),
      properties: {
        $current_url: 'https://muvloom.online/workspace?reset_token=secret123#/projects',
        $referrer: 'https://muvloom.online/login?apiKey=sk-secret',
        $set_once: {
          $initial_current_url: 'https://muvloom.online/?code=oauth-secret',
          $initial_referrer: 'https://example.com/path?token=abc',
        },
      },
    })
    expect(sanitized?.properties).toEqual({
      $current_url: 'https://muvloom.online/workspace#/projects',
      $referrer: 'https://muvloom.online/login',
      $set_once: {
        $initial_current_url: 'https://muvloom.online/',
        $initial_referrer: 'https://example.com/path',
      },
    })
  })
})

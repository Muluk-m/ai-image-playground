// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockPostHog = vi.hoisted(() => ({
  init: vi.fn(),
  capture: vi.fn(),
  register: vi.fn(),
  identify: vi.fn(),
  reset: vi.fn(),
  captureException: vi.fn(),
  _isIdentified: vi.fn(() => false),
}))

vi.mock('posthog-js', () => ({ default: mockPostHog }))

import {
  _resetErrorReportingForTesting,
  configureErrorReporting,
  flushClientErrors,
  reportClientError,
} from '../../lib/errorReporting'
import {
  _resetPostHogForTesting,
  capturePostHogException,
  hasSensitiveQuery,
  identifyPostHogUser,
  initPostHog,
  resetPostHogUser,
  sanitizePostHogEvent,
  trackEvent,
} from '../../lib/posthog'

function setHostAndAgent(hostname: string, userAgent: string, search = ''): void {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...window.location, hostname, search },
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
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    )
    mockPostHog._isIdentified.mockReturnValue(false)
    setHostAndAgent('muvloom.online', 'Mozilla/5.0 Chrome/130.0.0.0')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent })
  })

  it('buffers product events until the SDK loads, then sends them directly', async () => {
    initPostHog({ apiKey: 'phc_test', apiHost: 'https://us.i.posthog.com', environment: 'test' })
    trackEvent({ event: 'output_reused', properties: { action: 'edit' } })
    await vi.waitFor(() => expect(mockPostHog.capture).toHaveBeenCalledTimes(1))
    trackEvent({ event: 'output_downloaded', properties: { count: 2, failed_count: 0 } })
    expect(mockPostHog.capture.mock.calls).toEqual([
      ['output_reused', { action: 'edit' }],
      ['output_downloaded', { count: 2, failed_count: 0 }],
    ])
  })

  it('retains the click that first opens website auth until capabilities arrive', async () => {
    const properties = { page: 'download', locale: 'en', placement: 'navigation' }
    trackEvent({ event: 'website_cta_clicked', properties })
    expect(mockPostHog.capture).not.toHaveBeenCalled()
    initPostHog({ apiKey: 'fixture', apiHost: 'https://us.i.posthog.com' })
    await vi.waitFor(() => {
      expect(mockPostHog.capture).toHaveBeenCalledExactlyOnceWith('website_cta_clicked', properties)
    })
  })

  it.each([
    ['blocked', () => Promise.reject(new TypeError('Failed to fetch')), 2, '/i/v0/e/'],
    [
      'answering with an error',
      async () => new Response(null, { status: 404 }),
      1,
      '/api/telemetry/i/v0/e/',
    ],
  ])('sends events to the right place when the relay is %s', async (_, probe, attempts, path) => {
    const fetchMock = vi.fn(probe)
    vi.stubGlobal('fetch', fetchMock)
    initPostHog({ apiKey: 'phc_test', apiHost: 'https://us.i.posthog.com' })
    await vi.waitFor(() => expect(mockPostHog.init).toHaveBeenCalledTimes(1))
    expect(fetchMock).toHaveBeenCalledTimes(attempts)
    const rewrite = mockPostHog.init.mock.calls[0]![1].rewriteRequestPath
    expect(rewrite(new URL('https://us.i.posthog.com/i/v0/e/')).pathname).toBe(path)
  })

  it('keeps the relay after one dropped probe', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    initPostHog({ apiKey: 'phc_test', apiHost: 'https://us.i.posthog.com' })
    await vi.waitFor(() => expect(mockPostHog.init).toHaveBeenCalledTimes(1))
    const rewrite = mockPostHog.init.mock.calls[0]![1].rewriteRequestPath
    expect(rewrite(new URL('https://us.i.posthog.com/e/')).pathname).toBe('/api/telemetry/e/')
  })

  it('drops product events when PostHog is not configured', async () => {
    trackEvent({ event: 'output_reused', properties: { action: 'edit' } })
    initPostHog(null)
    trackEvent({ event: 'output_reused', properties: { action: 'edit' } })
    await flushMicrotasks()
    expect(mockPostHog.capture).not.toHaveBeenCalled()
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
    identifyPostHogUser({ id: 'u_1' })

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
        capture_pageview: 'history_change',
        autocapture: false,
        mask_all_text: true,
        person_profiles: 'identified_only',
        before_send: sanitizePostHogEvent,
        disable_session_recording: false,
        session_recording: expect.objectContaining({
          maskAllInputs: true,
          maskTextSelector: '*',
          blockSelector: 'img, picture, video, canvas, image, [data-ph-block]',
        }),
      }),
    )
    const rewrite = mockPostHog.init.mock.calls[0]![1].rewriteRequestPath
    const batch = rewrite(new URL('https://us.i.posthog.com/i/v0/e/?compression=gzip-js'))
    expect(batch.pathname).toBe('/api/telemetry/i/v0/e/')
    expect(batch.search).toBe('?compression=gzip-js')
    for (const endpoint of [
      'https://us-assets.i.posthog.com/static/recorder.js',
      'https://us.i.posthog.com/flags/',
      'https://other.example/e/',
    ]) {
      expect(rewrite(new URL(endpoint)).href).toBe(endpoint)
    }
    const { maskAttributeFn } = mockPostHog.init.mock.calls[0]![1].session_recording
    expect(maskAttributeFn('aria-label', '一只猫')).toBe('***')
    expect(maskAttributeFn('style', 'color: red; background: url("blob:x")')).toBe(
      'color: red; background: none',
    )
    expect(maskAttributeFn('class', 'card')).toBe('card')
    expect(mockPostHog.register).toHaveBeenCalledWith(
      expect.objectContaining({ environment: 'prod', device_id: expect.any(String) }),
    )
    expect(mockPostHog.identify).toHaveBeenCalledWith('u_1')
    expect(mockPostHog.captureException).toHaveBeenCalledWith(earlyError, {
      error_kind: 'error',
      trace_id: 'a'.repeat(32),
    })

    // Repeated identify for same user is deduplicated; reset clears it.
    identifyPostHogUser({ id: 'u_1' })
    expect(mockPostHog.identify).toHaveBeenCalledTimes(1)
    resetPostHogUser()
    expect(mockPostHog.reset).toHaveBeenCalledTimes(1)
    identifyPostHogUser({ id: 'u_1' })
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
      $current_url: 'https://muvloom.online/workspace',
      $referrer: 'https://muvloom.online/login',
      $set_once: {
        $initial_current_url: 'https://muvloom.online/',
        $initial_referrer: 'https://example.com/path',
      },
    })
  })

  it('groups private canvas paths and removes nested performance URLs', () => {
    const url = 'https://muvloom.online/p/private?code=one#draft'
    const result = sanitizePostHogEvent({
      event: '$web_vitals',
      uuid: 'x',
      timestamp: new Date(),
      properties: {
        $pathname: '/p/private',
        $web_vitals_LCP_event: {
          navigationURL: url,
          attribution: { url: 'https://example.org/private.jpg' },
        },
      },
    })
    expect(result?.properties).toEqual({
      $pathname: '/p/:projectId',
      $web_vitals_LCP_event: {
        navigationURL: 'https://muvloom.online/p/:projectId',
        attribution: {},
      },
    })
  })

  it('buffers submissions while loading and drops unknown scalar properties', async () => {
    initPostHog({ apiKey: 'phc_test', apiHost: 'https://us.i.posthog.com', environment: 'prod' })
    const properties = { task_id: 'task', delivery_ms: 300, prompt: 'sensitive prompt' }
    trackEvent({ event: 'generation_result_visible', properties })
    await vi.waitFor(() =>
      expect(mockPostHog.capture).toHaveBeenCalledWith('generation_result_visible', {
        task_id: 'task',
        delivery_ms: 300,
      }),
    )
  })

  it('disables session recording when URL carries sensitive query credentials', async () => {
    expect(hasSensitiveQuery('?reset_token=abc')).toBe(true)
    expect(hasSensitiveQuery('?apiKey=sk-123')).toBe(true)
    expect(hasSensitiveQuery('?code=oauth')).toBe(true)
    expect(hasSensitiveQuery('?tab=explore')).toBe(false)

    setHostAndAgent('muvloom.online', 'Mozilla/5.0 Chrome/130.0.0.0', '?reset_token=secret')
    initPostHog({ apiKey: 'phc_test', apiHost: 'https://us.i.posthog.com', environment: 'prod' })
    await vi.waitFor(() => {
      expect(mockPostHog.init).toHaveBeenCalledTimes(1)
    })
    expect(mockPostHog.init).toHaveBeenCalledWith(
      'phc_test',
      expect.objectContaining({
        disable_session_recording: true,
      }),
    )
  })

  it('forwards only sanitized error & allowlisted context from reportClientError to PostHog', async () => {
    _resetErrorReportingForTesting()
    configureErrorReporting('')
    initPostHog({ apiKey: 'phc_test', apiHost: 'https://us.i.posthog.com', environment: 'prod' })
    await vi.waitFor(() => {
      expect(mockPostHog.init).toHaveBeenCalledTimes(1)
    })

    const upstreamSecret = 'Bearer sk-secret-upstream-token'
    const err = Object.assign(new Error('request failed'), { cause: new Error(upstreamSecret) })
    reportClientError('error', err, {
      stage: 'capabilities',
      operation: 'canvas.scene.save',
      itemId: 'travel-photo-2026-01',
      fallbackAttempted: true,
      phase: 'generating',
      visibility: 'visible',
      failureKind: 'timeout',
      online: true,
      elapsedMs: 12000,
      streak: 3,
      attempt: 2,
      index: 0,
      src: 'https://example.com/private.png',
      thumbnailSrc: 'https://example.com/thumb.png',
      secretField: upstreamSecret,
    })

    expect(mockPostHog.captureException).toHaveBeenCalledTimes(1)
    const [capturedErr, capturedProps] = mockPostHog.captureException.mock.calls[0]!
    expect(capturedErr).toBeInstanceOf(Error)
    expect(capturedErr.message).toBe('request failed')
    expect(JSON.stringify(capturedProps)).not.toContain(upstreamSecret)
    expect(JSON.stringify(capturedProps)).not.toContain('example.com')
    expect(capturedProps).toMatchObject({
      error_kind: 'error',
      error_context: {
        stage: 'capabilities',
        operation: 'canvas.scene.save',
        itemId: 'travel-photo-2026-01',
        fallbackAttempted: true,
        phase: 'generating',
        visibility: 'visible',
        failureKind: 'timeout',
        online: true,
        elapsedMs: 12000,
        streak: 3,
        attempt: 2,
        index: 0,
      },
    })

    // Non-Error rejection object with credentials is not passed raw to PostHog.
    reportClientError('rejection', { token: upstreamSecret })
    expect(mockPostHog.captureException).toHaveBeenCalledTimes(2)
    const [rejectionErr] = mockPostHog.captureException.mock.calls[1]!
    expect(rejectionErr).toBeInstanceOf(Error)
    expect(rejectionErr.message).toBe('Non-error rejection')
    expect(JSON.stringify(rejectionErr)).not.toContain(upstreamSecret)
  })

  it('skips PostHog captureException when posthog: false while still flushing to BFF', async () => {
    _resetErrorReportingForTesting()
    const sendBeacon = vi.fn(() => true)
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: sendBeacon })
    try {
      configureErrorReporting('https://api.example.test')
      initPostHog({ apiKey: 'phc_test', apiHost: 'https://us.i.posthog.com', environment: 'prod' })
      await vi.waitFor(() => {
        expect(mockPostHog.init).toHaveBeenCalledTimes(1)
      })

      reportClientError(
        'error',
        new Error('queue poll-timeout'),
        { operation: 'queue.stall', stage: 'poll-timeout', elapsedMs: 10000 },
        { posthog: false },
      )
      flushClientErrors()

      expect(sendBeacon).toHaveBeenCalledTimes(1)
      expect(mockPostHog.captureException).not.toHaveBeenCalled()
    } finally {
      Reflect.deleteProperty(navigator, 'sendBeacon')
    }
  })
})

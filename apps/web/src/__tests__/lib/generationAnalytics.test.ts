// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { setClientStorageScope } from '../../lib/authScope'
import {
  generationIntent,
  generationRequest,
  mediaFetchStarted,
  observeGenerationResult,
  recordGenerationDelivery,
} from '../../lib/generationAnalytics'
import { trackEvent } from '../../lib/posthog'

vi.mock('../../lib/posthog', () => ({ productAnalyticsEnabled: () => true, trackEvent: vi.fn() }))
afterEach(() => {
  setClientStorageScope(null)
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

it('links fan-out to one intent and counts only the first loaded result visible in the foreground', () => {
  let now = 10
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  let intersect: (entries: { isIntersecting: boolean; intersectionRatio: number }[]) => void =
    () => {
      throw new Error('observer missing')
    }
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof intersect) {
        intersect = callback
      }
      observe() {}
      disconnect() {}
    },
  )
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  const intent = generationIntent('batch', 'model', 2, 2, 1, false)
  const first = generationRequest(intent, 'one')
  const second = generationRequest(intent, 'two')
  now = 30
  first?.('task')
  first?.()
  second?.()
  now = 100
  const finish = mediaFetchStarted('task')
  now = 140
  finish?.(2)
  const img = document.createElement('img')
  document.body.append(img)
  observeGenerationResult('task', img, 'history')
  intersect([{ isIntersecting: true, intersectionRatio: 1 }])
  expect(vi.mocked(trackEvent).mock.calls.map(([item]) => item.event)).toEqual([
    'composer_submitted',
    'generation_requested',
    'generation_requested',
    'generation_accepted',
    'generation_unacknowledged',
    'generation_media_fetched',
  ])
  expect(trackEvent).toHaveBeenCalledWith({
    event: 'generation_accepted',
    properties: {
      task_id: 'task',
      client_request_id: 'one',
      generation_id: intent?.generation_id,
      surface: 'batch',
      submit_ms: 20,
    },
  })
  visibility.mockReturnValue('visible')
  now = 180
  document.dispatchEvent(new Event('visibilitychange'))
  observeGenerationResult('task', img, 'detail')
  now = 200
  recordGenerationDelivery('task')
  recordGenerationDelivery('task')
  expect(
    vi.mocked(trackEvent).mock.calls.filter(([item]) => item.event === 'generation_delivered'),
  ).toEqual([
    [
      {
        event: 'generation_delivered',
        properties: { task_id: 'task', surface: 'batch', wait_ms: 170 },
      },
    ],
  ])
  intersect([{ isIntersecting: true, intersectionRatio: 1 }])
  expect(
    vi
      .mocked(trackEvent)
      .mock.calls.map(([item]) => item)
      .filter((item) => item.event === 'generation_result_visible'),
  ).toEqual([
    {
      event: 'generation_result_visible',
      properties: {
        task_id: 'task',
        duration_ms: 170,
        delivery_ms: 80,
        render_ms: 40,
        surface: 'history',
      },
    },
  ])
})

it('distinguishes exhausted downloads from submission failures and drops work after an account switch', () => {
  setClientStorageScope('old')
  const intent = generationIntent('workbench', 'model', 1, 1, 0, false)
  generationRequest(intent, 'request')?.('failed')
  mediaFetchStarted('failed')?.()
  expect(trackEvent).toHaveBeenLastCalledWith({
    event: 'generation_delivery_failed',
    properties: { task_id: 'failed', fetch_ms: expect.any(Number), stage: 'fetch' },
  })
  const retry = mediaFetchStarted('failed')
  vi.clearAllMocks()
  setClientStorageScope('new')
  retry?.(1)
  generationRequest(intent, 'late')?.('late')
  mediaFetchStarted('history')?.(1)
  expect(trackEvent).not.toHaveBeenCalled()
})

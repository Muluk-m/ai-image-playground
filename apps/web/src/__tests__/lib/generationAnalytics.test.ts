// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { setClientStorageScope } from '../../lib/authScope'
import {
  generationIntent,
  generationRequest,
  generationResultRef,
  mediaFetchStarted,
  recordGenerationDelivery,
  recordThumbnailReady,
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
  second?.(
    undefined,
    undefined,
    Object.assign(new Error('x'), { submitErrorCode: 'model_unavailable' }),
  )
  now = 100
  const finish = mediaFetchStarted('task')
  now = 140
  finish?.(2, { direct_count: 1, fallback_count: 1, output_bytes: 5000 })
  expect(trackEvent).toHaveBeenCalledWith({
    event: 'generation_media_fetched',
    properties: {
      task_id: 'task',
      output_count: 2,
      fetch_ms: 40,
      direct_count: 1,
      fallback_count: 1,
      output_bytes: 5000,
    },
  })
  const img = document.createElement('img')
  document.body.append(img)
  Object.defineProperty(img, 'naturalWidth', { value: 100 })
  const attach = generationResultRef<HTMLImageElement>('task', 'history')
  if (typeof attach !== 'function') throw new Error('missing history ref')
  attach(img)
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
  expect(trackEvent).toHaveBeenCalledWith({
    event: 'generation_unacknowledged',
    properties: expect.objectContaining({
      client_request_id: 'two',
      reason_code: 'model_unavailable',
    }),
  })
  visibility.mockReturnValue('visible')
  now = 180
  document.dispatchEvent(new Event('visibilitychange'))
  expect(generationResultRef('task', 'detail')).toBeUndefined()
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
        render_hidden_ms: 40,
        render_foreground_ms: 0,
        surface: 'history',
      },
    },
  ])
})

it('subtracts multiple hidden periods before mounting and attributes only the latest fetch', () => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const change = (at: number, state: DocumentVisibilityState) => {
    now = at
    visibility.mockReturnValue(state)
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const task = 'interrupted'
  generationRequest(generationIntent('workbench', 'model', 1, 1, 0, false), 'req')?.(task)
  mediaFetchStarted(task)?.(1)
  change(5, 'hidden')
  now = 80
  const finish = mediaFetchStarted(task)
  now = 100
  finish?.(1)
  change(120, 'visible')
  now = 125
  recordThumbnailReady(task, 100, true)
  change(130, 'hidden')
  change(170, 'visible')
  now = 200
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe() {
        this.callback(
          [{ isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        )
      }
      disconnect() {}
    },
  )
  const img = document.createElement('img')
  document.body.append(img)
  Object.defineProperty(img, 'naturalWidth', { value: 720 })
  const attach = generationResultRef<HTMLImageElement>(task, 'history')
  if (typeof attach !== 'function') throw new Error('missing result ref')
  attach(img)
  expect(trackEvent).toHaveBeenLastCalledWith({
    event: 'generation_result_visible',
    properties: expect.objectContaining({
      render_ms: 100,
      render_hidden_ms: 60,
      render_foreground_ms: 40,
      thumbnail_ms: 25,
      thumbnail_worker: true,
    }),
  })
  recordGenerationDelivery(task)
})

it('records an early preview once without counting it as batch delivery', () => {
  let intersect!: (entries: { isIntersecting: boolean; intersectionRatio: number }[]) => void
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
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const intent = generationIntent('workbench', 'model', 1, 2, 0, false)
  generationRequest(intent, 'early-request')?.('early-task')
  const finish = mediaFetchStarted('early-task')
  const img = document.createElement('img')
  document.body.append(img)
  Object.defineProperty(img, 'naturalWidth', { value: 20 })
  const attach = generationResultRef<HTMLImageElement>('early-task', 'history', undefined, true)
  if (typeof attach !== 'function') throw new Error('missing preview ref')
  attach(img)
  intersect([{ isIntersecting: true, intersectionRatio: 1 }])
  expect(trackEvent).toHaveBeenLastCalledWith({
    event: 'generation_result_visible',
    properties: {
      task_id: 'early-task',
      surface: 'history',
      preview: true,
      before_fetch_complete: true,
      delivery_ms: expect.any(Number),
      duration_ms: expect.any(Number),
    },
  })
  finish?.(2)
  recordGenerationDelivery('early-task')
  expect(generationResultRef('early-task', 'detail')).toBeUndefined()
  expect(
    vi
      .mocked(trackEvent)
      .mock.calls.slice(-3)
      .map(([item]) => item.event),
  ).toEqual(['generation_result_visible', 'generation_media_fetched', 'generation_delivered'])
})

it('loads an on-screen first frame without playback and disconnects detached media', () => {
  const disconnect = vi.fn()
  let intersect: (entries: { isIntersecting: boolean; intersectionRatio: number }[]) => void =
    () => {
      throw new Error('missing observer')
    }
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof intersect) {
        intersect = callback
      }
      observe() {}
      disconnect = disconnect
    },
  )
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const intent = generationIntent('video', 'model', 1, 1, 0, false)
  generationRequest(intent, 'video-request')?.('video-task')
  recordGenerationDelivery('video-task')
  const video = document.createElement('video')
  video.preload = 'metadata'
  document.body.append(video)
  const attach = generationResultRef<HTMLVideoElement>('video-task', 'library')
  if (typeof attach !== 'function') throw new Error('missing video ref')
  const detach = attach(video)
  const entry = [{ isIntersecting: true, intersectionRatio: 1 }]
  expect(video.preload).toBe('metadata')
  intersect(entry)
  expect(video.preload).toBe('auto')
  detach?.()
  expect(disconnect).toHaveBeenCalledTimes(1)
  vi.mocked(trackEvent).mockClear()
  Object.defineProperty(video, 'readyState', { value: 2 })
  video.dispatchEvent(new Event('loadeddata'))
  document.dispatchEvent(new Event('visibilitychange'))
  intersect(entry)
  expect(trackEvent).not.toHaveBeenCalled()
  attach(video)
  intersect(entry)
  expect(video.paused).toBe(true)
  expect(trackEvent).toHaveBeenCalledWith({
    event: 'generation_result_visible',
    properties: expect.objectContaining({ task_id: 'video-task' }),
  })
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

it('records direct upload duration and cache hits on generation_accepted', () => {
  let now = 100
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const intent = generationIntent('workbench', 'model', 1, 1, 1, false)
  const finish = generationRequest(intent, 'req-warm')
  now = 142
  finish?.('task-warm', { uploadMs: 2, cacheHits: 1, promoted: 1 })
  expect(trackEvent).toHaveBeenCalledWith({
    event: 'generation_accepted',
    properties: {
      task_id: 'task-warm',
      client_request_id: 'req-warm',
      generation_id: intent?.generation_id,
      surface: 'workbench',
      submit_ms: 42,
      upload_ms: 2,
      upload_cache_hits: 1,
      upload_promoted: 1,
    },
  })
})

it.each([
  [Object.assign(new Error('x'), { insufficientCredits: true }), 'insufficient_credits'],
  [Object.assign(new Error('x'), { quotaExceeded: true }), 'daily_quota_exceeded'],
  [new TypeError('Failed to fetch'), 'network'],
  [Object.assign(new Error('x'), { submitErrorCode: '含用户内容的 原文' }), 'unknown'],
  [undefined, 'unknown'],
])('reports a stable reason code for an unaccepted request (%#)', (error, reason_code) => {
  generationRequest(generationIntent('workbench', 'model', 1, 1, 0, false), 'one')?.(
    undefined,
    undefined,
    error,
  )
  expect(trackEvent).toHaveBeenLastCalledWith({
    event: 'generation_unacknowledged',
    properties: expect.objectContaining({ reason_code }),
  })
})

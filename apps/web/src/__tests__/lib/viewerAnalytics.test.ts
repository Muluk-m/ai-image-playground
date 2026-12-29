// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { setClientStorageScope } from '../../lib/authScope'
import { trackEvent } from '../../lib/posthog'
import { viewerImageLoaded, viewerOpened } from '../../lib/viewerAnalytics'

vi.mock('../../lib/posthog', () => ({ trackEvent: vi.fn() }))

afterEach(() => {
  viewerOpened('detail', null)
  viewerOpened('lightbox', null)
  setClientStorageScope(null)
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it('counts only the first load for the current opening, separately for stacked viewers', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(10)
  viewerOpened('detail', 'previous')
  now.mockReturnValue(25)
  viewerOpened('detail', 'current')
  viewerImageLoaded('detail', 'previous', false)
  now.mockReturnValue(40)
  viewerImageLoaded('detail', 'current', true)
  viewerOpened('lightbox', 'pixels')
  viewerImageLoaded('detail', 'current', false)
  now.mockReturnValue(70)
  viewerImageLoaded('lightbox', 'pixels', false)
  expect(vi.mocked(trackEvent).mock.calls.map(([event]) => event)).toEqual([
    {
      event: 'viewer_image_loaded',
      properties: { viewer: 'detail', preview: true, duration_ms: 15 },
    },
    {
      event: 'viewer_image_loaded',
      properties: { viewer: 'lightbox', preview: false, duration_ms: 30 },
    },
  ])
})

it('ignores late loads after close or an account switch', () => {
  viewerOpened('lightbox', 'closed')
  viewerOpened('lightbox', null)
  viewerImageLoaded('lightbox', 'closed', false)
  viewerOpened('detail', 'other-user')
  setClientStorageScope('new-user')
  viewerImageLoaded('detail', 'other-user', true)
  expect(trackEvent).not.toHaveBeenCalled()
})

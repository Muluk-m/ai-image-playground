import { render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { LightboxDialog } from '../../components/LightboxDialog'

const { taskQuery } = vi.hoisted(() => ({ taskQuery: vi.fn() }))
vi.mock('../../lib/queries', () => ({ useTask: taskQuery }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))

beforeEach(() => {
  taskQuery.mockReturnValue({
    data: {
      provider: 'openai-compat',
      request_payload: {},
      result_meta: {
        images: [
          { index: 0, mime: 'image/png' },
          { index: 1, mime: 'video/mp4' },
        ],
      },
    },
  })
})

it('plays a video output in the lightbox', () => {
  render(<LightboxDialog taskId="t1" imgIdx={1} imgKind="output" fullscreen="1" />)
  const video = document.querySelector('video')
  expect(video).not.toBeNull()
  expect(video?.getAttribute('src')).toContain('/api/tasks/t1/image?idx=1')
  expect(video?.hasAttribute('controls')).toBe(true)
  expect(screen.queryByRole('img', { name: /output/ })).not.toBeInTheDocument()
})

it('keeps image outputs on <img>', () => {
  render(<LightboxDialog taskId="t1" imgIdx={0} imgKind="output" fullscreen="1" />)
  expect(screen.getByAltText('output 1').getAttribute('src')).toContain('/api/tasks/t1/image?idx=0')
  expect(document.querySelector('video')).toBeNull()
})

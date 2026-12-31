// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GenerationPreview } from '../../components/GenerationPreview'
import { setClientStorageScope } from '../../lib/authScope'
import { prepareGeneratedPreview } from '../../lib/imageCache'
import {
  clearGenerationPreview,
  retainGenerationPreview,
  startGenerationPreview,
} from '../../store/generationPreview'
import { DEFAULT_PARAMS, type TaskRecord } from '../../types'

vi.mock('../../lib/imageCache', () => ({ prepareGeneratedPreview: vi.fn() }))
const host = document.createElement('div')
let root: ReturnType<typeof createRoot>
const task: TaskRecord = {
  id: 'test-output',
  prompt: 'two',
  params: { ...DEFAULT_PARAMS, n: 2 },
  inputImageIds: [],
  outputImages: [],
  status: 'running',
  error: null,
  createdAt: 10,
  finishedAt: null,
  elapsed: null,
}
const image = { bytes: Uint8Array.of(1), mime: 'image/png' }
const thumbnailDataUrl = 'data:image/webp;base64,dGh1bWI='

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(host)
  act(() =>
    root.render(
      <GenerationPreview task={task} surface="history">
        等待
      </GenerationPreview>,
    ),
  )
})

afterEach(() => {
  act(() => root.unmount())
  clearGenerationPreview(task.id)
  setClientStorageScope(null)
  vi.unstubAllGlobals()
})

it('shows the preview while retaining a pending indicator and removes it on account change', async () => {
  vi.mocked(prepareGeneratedPreview).mockResolvedValueOnce({ thumbnailDataUrl })
  await act(async () => startGenerationPreview(task.id, image))
  expect(host.querySelector('img')?.src).toBe(thumbnailDataUrl)
  expect(host.querySelector('.animate-spin')).not.toBeNull()
  expect(host.querySelector('.saveable-image')).toBeNull()
  act(() => setClientStorageScope('next'))
  expect(host.textContent).toBe('等待')
  expect(host.querySelector('img')).toBeNull()
})

it('keeps a retryable preview without a spinner until the task is removed', async () => {
  vi.mocked(prepareGeneratedPreview).mockResolvedValueOnce({ thumbnailDataUrl })
  await act(async () => startGenerationPreview(task.id, image))
  retainGenerationPreview(task.id)
  act(() =>
    root.render(
      <GenerationPreview
        task={{ ...task, status: 'error', deliveryStatus: 'retryable' }}
        surface="history"
      >
        重试
      </GenerationPreview>,
    ),
  )
  expect(host.querySelector('img')?.src).toBe(thumbnailDataUrl)
  expect(host.querySelector('.animate-spin')).toBeNull()
  act(() => clearGenerationPreview(task.id))
  expect(host.textContent).toBe('重试')
})

it.each(['failure', 'switch'])('does not restore a late thumbnail after %s', async (reason) => {
  let resolve!: (value: { thumbnailDataUrl: string }) => void
  vi.mocked(prepareGeneratedPreview).mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    }),
  )
  startGenerationPreview(task.id, image)
  if (reason === 'switch') setClientStorageScope('another')
  else clearGenerationPreview(task.id)
  await act(async () => resolve({ thumbnailDataUrl }))
  expect(host.querySelector('img')).toBeNull()
  expect(host.textContent).toBe('等待')
})

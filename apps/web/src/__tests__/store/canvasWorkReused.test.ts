// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import type { GenerationDetail } from '@image-playground/shared'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CanvasPlacementWorkspace } from '../../lib/appStorePort'
import { DEFAULT_PARAMS, type TaskRecord } from '../../types'

const trackEvent = vi.hoisted(() => vi.fn())
const ensureImageCached = vi.hoisted(() => vi.fn<(id: string) => Promise<string | undefined>>())
const readRemoteGeneration = vi.hoisted(() => vi.fn())
const placeCloudGeneration = vi.hoisted(() => vi.fn())
const captureTaskVideoPoster = vi.hoisted(() => vi.fn(async () => 'data:image/jpeg;base64,poster'))

vi.mock('../../lib/posthog', () => ({
  trackEvent,
  productAnalyticsEnabled: () => true,
  capturePostHogException: vi.fn(),
}))
vi.mock('../../lib/imageCache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/imageCache')>()),
  ensureImageCached,
}))
vi.mock('../../lib/remoteGenerations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/remoteGenerations')>()),
  readRemoteGeneration,
}))
vi.mock('../../lib/placeCloudGeneration', () => ({
  placeCloudGeneration,
}))
vi.mock('../../lib/taskVideo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/taskVideo')>()),
  captureTaskVideoPoster,
}))

import { registerCanvasWorkspaceProvider } from '../../lib/appStorePort'
import { useStore } from '../../store/state'
import { sendTaskToCanvas } from '../../store/taskOperations'

const IMAGE_TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const VIDEO_TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const REMOTE_TASK_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const MEDIA_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const imageTask = (patch: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 'local-image',
  prompt: '一只猫',
  params: DEFAULT_PARAMS,
  inputImageIds: [],
  outputImages: ['img-1'],
  status: 'done',
  error: null,
  createdAt: 1,
  finishedAt: 1,
  elapsed: 1,
  bffRequestId: IMAGE_TASK_ID,
  ...patch,
})

const videoTask = (patch: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 'local-video',
  mediaKind: 'video',
  video: { durationSeconds: 5, aspectRatio: '16:9', resolution: '720p' },
  prompt: '小马过河',
  params: DEFAULT_PARAMS,
  inputImageIds: [],
  outputImages: [`aip-media:${MEDIA_ID}`],
  status: 'done',
  error: null,
  createdAt: 1,
  finishedAt: 1,
  elapsed: 1,
  bffRequestId: VIDEO_TASK_ID,
  ...patch,
})

const remoteTask = (patch: Partial<TaskRecord> = {}): TaskRecord => ({
  id: REMOTE_TASK_ID,
  bffRequestId: REMOTE_TASK_ID,
  prompt: '绿色的小树',
  params: DEFAULT_PARAMS,
  inputImageIds: [],
  outputImages: [`aip-media:${MEDIA_ID}`],
  status: 'done',
  error: null,
  createdAt: 1,
  finishedAt: 1,
  elapsed: 1,
  remoteOnly: true,
  ...patch,
})

const remoteDetail = (): GenerationDetail => ({
  id: REMOTE_TASK_ID,
  provider: 'openai-compat',
  model: 'image-model',
  status: 'completed',
  archiveStatus: 'ready',
  errorType: null,
  cover: null,
  source: { kind: 'studio' },
  createdAt: 1,
  startedAt: 2,
  completedAt: 3,
  revision: '3',
  prompt: '绿色的小树',
  parameters: {},
  actualParameters: {},
  inputs: [],
  mask: null,
  outputs: [
    {
      index: 0,
      artifactId: `agent_${REMOTE_TASK_ID}_0`,
      mediaId: MEDIA_ID,
      width: 32,
      height: 24,
      contentType: 'image/png',
    },
  ],
})

function eventsNamed(name: string) {
  return trackEvent.mock.calls.map(([item]) => item).filter((item) => item.event === name)
}

function mockCanvas(place: CanvasPlacementWorkspace['sink']['place'] = async () => 'placed') {
  const workspace: CanvasPlacementWorkspace = {
    ready: Promise.resolve(),
    getSnapshot: () => ({}),
    sink: { place, focus: vi.fn() },
    flush: async () => true,
  }
  registerCanvasWorkspaceProvider({
    currentWorkspace: () => workspace,
    currentProjectId: () => 'project-1',
  })
  return workspace
}

beforeEach(() => {
  trackEvent.mockReset()
  ensureImageCached.mockReset()
  readRemoteGeneration.mockReset()
  placeCloudGeneration.mockReset()
  captureTaskVideoPoster.mockReset()
  captureTaskVideoPoster.mockResolvedValue('data:image/jpeg;base64,poster')
  ensureImageCached.mockResolvedValue('data:image/png;base64,aaa')
  useStore.setState({
    appMode: 'image',
    pendingCanvasImages: [],
    showToast: vi.fn(),
  })
  mockCanvas()
})

afterEach(() => {
  registerCanvasWorkspaceProvider(null)
})

it('本机图片成功放入画布后同时上报 output_reused 与带 task_id 的 work_reused', async () => {
  await sendTaskToCanvas(imageTask())
  expect(useStore.getState().appMode).toBe('canvas')
  expect(eventsNamed('output_reused')).toEqual([
    { event: 'output_reused', properties: { action: 'canvas' } },
  ])
  expect(eventsNamed('work_reused')).toEqual([
    {
      event: 'work_reused',
      properties: { task_id: IMAGE_TASK_ID, media_type: 'image' },
    },
  ])
})

it('本机图片缺少产出或读图失败时不报 work_reused，也不报 canvas 复用', async () => {
  await sendTaskToCanvas(imageTask({ outputImages: [] }))
  ensureImageCached.mockResolvedValue(undefined)
  await sendTaskToCanvas(imageTask())
  expect(useStore.getState().appMode).toBe('image')
  expect(trackEvent).not.toHaveBeenCalled()
})

it('本机视频成功放入画布后上报 video 的 work_reused', async () => {
  await sendTaskToCanvas(videoTask())
  expect(useStore.getState().appMode).toBe('canvas')
  expect(eventsNamed('output_reused')).toEqual([
    { event: 'output_reused', properties: { action: 'canvas' } },
  ])
  expect(eventsNamed('work_reused')).toEqual([
    {
      event: 'work_reused',
      properties: { task_id: VIDEO_TASK_ID, media_type: 'video' },
    },
  ])
})

it('本机视频放置失败或没有成片地址时不误报 work_reused', async () => {
  await sendTaskToCanvas(videoTask({ outputImages: [], bffRequestId: undefined }))
  mockCanvas(async () => 'busy')
  await sendTaskToCanvas(videoTask())
  expect(useStore.getState().appMode).toBe('image')
  expect(eventsNamed('work_reused')).toEqual([])
  expect(eventsNamed('output_reused')).toEqual([])
})

it('平台记录成功放入画布后按 bffRequestId 上报 work_reused', async () => {
  readRemoteGeneration.mockResolvedValue(remoteDetail())
  placeCloudGeneration.mockResolvedValue(true)
  await sendTaskToCanvas(remoteTask())
  expect(eventsNamed('output_reused')).toEqual([
    { event: 'output_reused', properties: { action: 'canvas' } },
  ])
  expect(eventsNamed('work_reused')).toEqual([
    {
      event: 'work_reused',
      properties: { task_id: REMOTE_TASK_ID, media_type: 'image' },
    },
  ])
})

it('平台详情失败、产出缺失或放置未成功时不误报 work_reused', async () => {
  readRemoteGeneration.mockResolvedValue(null)
  await sendTaskToCanvas(remoteTask())
  readRemoteGeneration.mockResolvedValue(remoteDetail())
  await sendTaskToCanvas(remoteTask(), 'aip-media:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')
  placeCloudGeneration.mockResolvedValue(false)
  await sendTaskToCanvas(remoteTask())
  placeCloudGeneration.mockRejectedValue(new Error('project_not_ready'))
  await sendTaskToCanvas(remoteTask())
  expect(eventsNamed('work_reused')).toEqual([])
  expect(eventsNamed('output_reused')).toEqual([])
})

it('没有 bffRequestId 的本机图仍报 canvas 复用，但不报 work_reused', async () => {
  await sendTaskToCanvas(imageTask({ bffRequestId: undefined }))
  expect(eventsNamed('output_reused')).toEqual([
    { event: 'output_reused', properties: { action: 'canvas' } },
  ])
  expect(eventsNamed('work_reused')).toEqual([])
})

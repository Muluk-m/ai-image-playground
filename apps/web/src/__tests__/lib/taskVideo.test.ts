import type { GenerationSummary } from '@image-playground/shared'
import { describe, expect, it } from 'vitest'
import {
  mergeHistory,
  type PlatformGenerationRow,
  taskFromGeneration,
} from '../../lib/platformGenerations'
import {
  formatVideoDuration,
  hasTaskOutput,
  isVideoTask,
  taskVideoMetaFromRequest,
  taskVideoOutputUrl,
  videoRequestFromMeta,
} from '../../lib/taskVideo'
import { matchesWorksMediaFilter, workRatio } from '../../lib/works'
import { DEFAULT_PARAMS, type TaskRecord } from '../../types'

const MEDIA_ID = '11111111-1111-4111-8111-111111111111'

function videoTaskRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'vid-1',
    mediaKind: 'video',
    video: {
      durationSeconds: 5,
      aspectRatio: '16:9',
      resolution: '720p',
    },
    prompt: '一个小马过河的故事',
    params: { ...DEFAULT_PARAMS },
    apiModel: 'grok-imagine-video-1.5-lite',
    bffRequestId: 'req-vid-1',
    inputImageIds: [],
    outputImages: [],
    status: 'done',
    error: null,
    createdAt: 1_000,
    finishedAt: 2_000,
    elapsed: 1_000,
    ...overrides,
  }
}

function videoGenerationSummary(overrides: Partial<GenerationSummary> = {}): GenerationSummary {
  return {
    id: 'req-vid-1',
    provider: 'openai-compat',
    model: 'grok-imagine-video-1.5-lite',
    status: 'completed',
    archiveStatus: 'ready',
    errorType: null,
    createdAt: 1_000,
    startedAt: 1_100,
    completedAt: 2_000,
    revision: '1',
    prompt: '一个小马过河的故事',
    source: { kind: 'studio' },
    cover: {
      index: 0,
      mediaId: MEDIA_ID,
      width: null,
      height: null,
      contentType: 'video/mp4',
      artifactId: 'art-1',
    },
    inputs: [],
    mask: null,
    parameters: {
      video: {
        duration_seconds: 5,
        aspect_ratio: '16:9',
        resolution: '720p',
      },
    },
    actualParameters: {},
    ...overrides,
  }
}

describe('taskVideo helpers and platform generation projection', () => {
  it('recognizes video tasks and prefers durable media content URL over queue URL', () => {
    const queueOnly = videoTaskRecord({ outputImages: [] })
    expect(isVideoTask(queueOnly)).toBe(true)
    expect(hasTaskOutput(queueOnly)).toBe(true)
    expect(taskVideoOutputUrl(queueOnly)).toContain('/v1/queue/requests/req-vid-1/output/0')

    const archived = videoTaskRecord({ outputImages: [`aip-media:${MEDIA_ID}`] })
    expect(taskVideoOutputUrl(archived)).toContain(`/api/media/${MEDIA_ID}/content`)
    expect(formatVideoDuration(5)).toBe('0:05')
    expect(formatVideoDuration(65)).toBe('1:05')
  })

  it('round-trips video request metadata with first and last frame indices', () => {
    const meta = taskVideoMetaFromRequest({
      duration_seconds: 8,
      aspect_ratio: '9:16',
      resolution: '720p',
      first_frame_index: 0,
      last_frame_index: 1,
    })
    expect(meta).toEqual({
      durationSeconds: 8,
      aspectRatio: '9:16',
      resolution: '720p',
      firstFrameIndex: 0,
      lastFrameIndex: 1,
    })
    expect(videoRequestFromMeta(meta!, 2)).toEqual({
      duration_seconds: 8,
      aspect_ratio: '9:16',
      resolution: '720p',
      first_frame_index: 0,
      last_frame_index: 1,
    })
    expect(videoRequestFromMeta(meta!, 0)).toEqual({
      duration_seconds: 8,
      aspect_ratio: '9:16',
      resolution: '720p',
    })

    // Last-frame-only canvas video must preserve last_frame_index: 0 and never turn into first_frame_index: 0.
    const lastOnly = taskVideoMetaFromRequest({
      duration_seconds: 5,
      aspect_ratio: '16:9',
      resolution: '720p',
      last_frame_index: 0,
    })
    expect(videoRequestFromMeta(lastOnly!, 1)).toEqual({
      duration_seconds: 5,
      aspect_ratio: '16:9',
      resolution: '720p',
      last_frame_index: 0,
    })

    // Reference-image and derived extend modes preserve their explicit roles without injecting frame indices.
    const refMeta = taskVideoMetaFromRequest({
      duration_seconds: 5,
      aspect_ratio: '16:9',
      resolution: '720p',
      reference_image_indices: [0, 1, 2],
    })
    expect(videoRequestFromMeta(refMeta!, 3)).toEqual({
      duration_seconds: 5,
      aspect_ratio: '16:9',
      resolution: '720p',
      reference_image_indices: [0, 1, 2],
    })

    const extendMeta = taskVideoMetaFromRequest({
      duration_seconds: 4,
      aspect_ratio: '16:9',
      resolution: '720p',
      mode: 'extend',
      source_task_id: 'src-task-1',
      source_output_index: 0,
    })
    expect(videoRequestFromMeta(extendMeta!, 0)).toEqual({
      duration_seconds: 4,
      aspect_ratio: '16:9',
      resolution: '720p',
      mode: 'extend',
      source_task_id: 'src-task-1',
      source_output_index: 0,
    })
  })

  it('projects cloud video generations into TaskRecord and upgrades local completed video tasks on mergeHistory', () => {
    const summary = videoGenerationSummary()
    const projected = taskFromGeneration(summary)
    expect(projected.mediaKind).toBe('video')
    expect(projected.video).toEqual({
      durationSeconds: 5,
      aspectRatio: '16:9',
      resolution: '720p',
    })
    expect(projected.outputImages).toEqual([`aip-media:${MEDIA_ID}`])
    expect(workRatio(projected)).toBeCloseTo(9 / 16, 2)
    expect(matchesWorksMediaFilter(projected, 'video')).toBe(true)
    expect(matchesWorksMediaFilter(projected, 'image')).toBe(false)

    // Local completed video task has empty outputImages initially; once cloud row is cached, mergeHistory adopts aip-media ref.
    const localDone = videoTaskRecord({ outputImages: [] })
    const rows: PlatformGenerationRow[] = [{ id: summary.id, record: summary, fetchedAt: 3_000 }]
    const merged = mergeHistory([localDone], rows)
    expect(merged).toHaveLength(1)
    expect(merged[0]?.outputImages).toEqual([`aip-media:${MEDIA_ID}`])
    expect(taskVideoOutputUrl(merged[0]!)).toContain(`/api/media/${MEDIA_ID}/content`)
  })
})

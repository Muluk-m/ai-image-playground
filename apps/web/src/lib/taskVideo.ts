import type { VideoDuration, VideoGenerationRecord, VideoRequest } from '@image-playground/shared'
import type { TaskRecord, TaskVideoMeta } from '../types'
import { authenticatedBffFetch } from './authClient'
import { accountScope } from './authScope'
import { queueOutputUrl } from './channels/queueClient'
import { mediaIdentity } from './cloudMedia'
import { downloadBlob } from './downloadImages'
import { trackEvent } from './posthog'
import { bffBaseUrl } from './runtimeConfig'

/** 判定一条作品记录是否为视频任务。 */
export function isVideoTask(task: Pick<TaskRecord, 'mediaKind' | 'video'>): boolean {
  return task.mediaKind === 'video' || Boolean(task.video)
}

/**
 * 解析视频任务的播放地址：
 * - 已归档为 `aip-media:<id>` 时走持久化的 `/api/media/:id/content`（支持 Range，队列过期后仍可播）；
 * - 本机刚完成、尚未收到云端归档引用时走 `/v1/queue/requests/:id/image/:index`（同样支持 Range）。
 */
export function taskVideoOutputUrl(
  task: Pick<TaskRecord, 'bffRequestId' | 'outputImages' | 'outputPositions'>,
): string | null {
  const firstOutput = task.outputImages?.[0]
  if (firstOutput) {
    const mediaId = mediaIdentity(firstOutput)
    if (mediaId) return `${bffBaseUrl()}/api/media/${encodeURIComponent(mediaId)}/content`
  }
  if (task.bffRequestId) {
    return queueOutputUrl(task.bffRequestId, task.outputPositions?.[0] ?? 0)
  }
  return null
}

/** 这条任务是否已经拥有可展示/可下载/可送画布的产出。 */
export function hasTaskOutput(task: TaskRecord): boolean {
  if (isVideoTask(task)) {
    return task.status === 'done' && Boolean(taskVideoOutputUrl(task))
  }
  return Boolean(task.outputImages?.length)
}

/** 格式化视频时长角标（如 5 -> `0:05`，65 -> `1:05`）。 */
export function formatVideoDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds))
  const m = Math.floor(safe / 60)
  const s = String(safe % 60).padStart(2, '0')
  return `${m}:${s}`
}

/** 将服务端或队列的 VideoRequest 映射为任务记录上的轻量视频元数据。 */
export function taskVideoMetaFromRequest(
  video: VideoRequest | undefined,
): TaskVideoMeta | undefined {
  if (!video) return undefined
  return {
    durationSeconds: video.duration_seconds,
    aspectRatio: video.aspect_ratio,
    resolution: video.resolution,
    ...(video.first_frame_index !== undefined ? { firstFrameIndex: video.first_frame_index } : {}),
    ...(video.last_frame_index !== undefined ? { lastFrameIndex: video.last_frame_index } : {}),
    ...(video.reference_image_indices?.length
      ? { referenceImageIndices: [...video.reference_image_indices] }
      : {}),
    ...(video.keyframes?.length ? { keyframes: video.keyframes.map((kf) => ({ ...kf })) } : {}),
    ...(video.voices?.length ? { voices: [...video.voices] } : {}),
    ...(video.mode ? { mode: video.mode } : {}),
    ...(video.source_task_id ? { sourceTaskId: video.source_task_id } : {}),
    ...(video.source_output_index !== undefined
      ? { sourceOutputIndex: video.source_output_index }
      : {}),
  }
}

/** 判定视频元数据是否显式携带输入图角色或派生视频模式（如仅尾帧、参考图、关键帧、续写/编辑）。 */
export function hasExplicitVideoRoles(meta: TaskVideoMeta): boolean {
  return (
    meta.firstFrameIndex !== undefined ||
    meta.lastFrameIndex !== undefined ||
    Boolean(meta.referenceImageIndices?.length) ||
    Boolean(meta.keyframes?.length) ||
    (meta.mode !== undefined && meta.mode !== 'generate') ||
    Boolean(meta.sourceTaskId)
  )
}

/**
 * 判定一条视频任务参数能否无损载入首页直出输入框：
 * 首页仅支持普通生成（文生视频 / 首帧 / 首尾帧），不支持仅尾帧、多参考图、关键帧或续写/编辑模式。
 */
export function isHomeDirectVideoCompatible(meta: TaskVideoMeta, inputCount: number): boolean {
  if (meta.mode && meta.mode !== 'generate') return false
  if (meta.sourceTaskId) return false
  if (meta.referenceImageIndices?.length || meta.keyframes?.length) return false
  if (inputCount > 2) return false
  if (meta.lastFrameIndex !== undefined && meta.firstFrameIndex === undefined) return false
  if (meta.firstFrameIndex !== undefined && meta.firstFrameIndex !== 0) return false
  if (meta.lastFrameIndex !== undefined && meta.lastFrameIndex !== 1) return false
  return true
}

/**
 * 由任务元数据与输入图数量组装回提交用的 VideoRequest：
 * - 若元数据已显式携带帧索引/参考图/关键帧/派生模式，则原样保留（绝不把仅尾帧静默改写成首帧）；
 * - 仅在首页新建任务（未携带任何角色字段）时按「第 1 张首帧、第 2 张尾帧」默认映射。
 */
export function videoRequestFromMeta(meta: TaskVideoMeta, inputCount: number): VideoRequest {
  const explicit = hasExplicitVideoRoles(meta)
  const firstFrameIndex = explicit
    ? meta.firstFrameIndex !== undefined && meta.firstFrameIndex < inputCount
      ? meta.firstFrameIndex
      : undefined
    : inputCount >= 1
      ? 0
      : undefined
  const lastFrameIndex = explicit
    ? meta.lastFrameIndex !== undefined && meta.lastFrameIndex < inputCount
      ? meta.lastFrameIndex
      : undefined
    : inputCount >= 2
      ? 1
      : undefined
  return {
    duration_seconds: meta.durationSeconds,
    aspect_ratio: meta.aspectRatio,
    resolution: meta.resolution,
    ...(firstFrameIndex !== undefined ? { first_frame_index: firstFrameIndex } : {}),
    ...(lastFrameIndex !== undefined ? { last_frame_index: lastFrameIndex } : {}),
    ...(meta.referenceImageIndices?.length
      ? { reference_image_indices: [...meta.referenceImageIndices] }
      : {}),
    ...(meta.keyframes?.length ? { keyframes: meta.keyframes.map((kf) => ({ ...kf })) } : {}),
    ...(meta.voices?.length ? { voices: [...meta.voices] } : {}),
    ...(meta.mode ? { mode: meta.mode } : {}),
    ...(meta.sourceTaskId ? { source_task_id: meta.sourceTaskId } : {}),
    ...(meta.sourceOutputIndex !== undefined
      ? { source_output_index: meta.sourceOutputIndex }
      : {}),
  }
}

/** 生成用于画布视频节点保留的元数据记录。 */
export function videoGenerationRecordFromTask(task: TaskRecord): VideoGenerationRecord | undefined {
  if (!task.video || !task.apiModel) return undefined
  return {
    model: task.apiModel,
    duration: task.video.durationSeconds as VideoDuration,
    aspectRatio: task.video.aspectRatio,
    resolution: task.video.resolution,
    ...(task.video.voices?.length ? { voices: [...task.video.voices] } : {}),
  }
}

/** 构造一张纯深色视频封面兜底（取不到首帧或无头环境时使用，确保画布节点可正常落位）。 */
export function fallbackVideoPoster(aspectRatio?: string): string {
  const [rw, rh] = (aspectRatio ?? '16:9').split(':').map(Number)
  const width = rw && rh && rw < rh ? 360 : rw && rh && rw === rh ? 480 : 640
  const height = rw && rh && rw < rh ? 640 : rw && rh && rw === rh ? 480 : 360
  if (typeof document === 'undefined') {
    return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (ctx) {
    ctx.fillStyle = '#17171a'
    ctx.fillRect(0, 0, width, height)
  }
  return canvas.toDataURL('image/png')
}

/** 抓视频首帧作为画布落位封面；超时或解码失败时返回 null。 */
export function captureTaskVideoPoster(url: string, timeoutMs = 10_000): Promise<string | null> {
  if (typeof document === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    const video = document.createElement('video')
    const controller = new AbortController()
    let settled = false
    const done = (poster: string | null) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      controller.abort()
      video.removeAttribute('src')
      video.load()
      resolve(poster)
    }
    const timer = window.setTimeout(() => done(null), timeoutMs)
    video.crossOrigin = 'use-credentials'
    video.preload = 'auto'
    video.muted = true
    video.addEventListener(
      'loadeddata',
      () => {
        if (!settled) {
          video.currentTime = Number.isFinite(video.duration)
            ? Math.min(0.1, video.duration / 2)
            : 0.1
        }
      },
      { signal: controller.signal },
    )
    video.addEventListener(
      'seeked',
      () => {
        try {
          if (!video.videoWidth || !video.videoHeight) return done(null)
          const canvas = document.createElement('canvas')
          canvas.width = video.videoWidth
          canvas.height = video.videoHeight
          const ctx = canvas.getContext('2d')
          if (!ctx) return done(null)
          ctx.drawImage(video, 0, 0, video.videoWidth, video.videoHeight)
          done(canvas.toDataURL('image/jpeg', 0.85))
        } catch {
          done(null)
        }
      },
      { signal: controller.signal },
    )
    video.addEventListener('error', () => done(null), { signal: controller.signal })
    video.src = url
    video.load()
  })
}

/** 下载视频成片（带认证 Cookie 拉取并落盘，不触发跨域跳转）。 */
export async function downloadTaskVideo(task: TaskRecord): Promise<boolean> {
  const current = accountScope()
  const url = taskVideoOutputUrl(task)
  if (!url) return false
  try {
    const response = await authenticatedBffFetch(url)
    if (!response.ok) return false
    const blob = await response.blob()
    if (!blob.size || !blob.type.startsWith('video/')) return false
    const ext =
      blob.type === 'video/webm' ? 'webm' : blob.type === 'video/quicktime' ? 'mov' : 'mp4'
    downloadBlob(blob, `muvloom-${task.bffRequestId ?? task.id}.${ext}`)
    if (current())
      trackEvent({ event: 'output_downloaded', properties: { count: 1, failed_count: 0 } })
    if (current() && task.bffRequestId)
      trackEvent({
        event: 'work_downloaded',
        properties: { task_id: task.bffRequestId, media_type: 'video', output_count: 1 },
      })
    return true
  } catch {
    return false
  }
}

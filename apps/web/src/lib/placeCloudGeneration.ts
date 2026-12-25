import {
  type GenerationDetail,
  type GenerationImage,
  projectArtifactId,
  type VideoDuration,
  type VideoGenerationRecord,
} from '@image-playground/shared'
import { getAppStorePort, getCanvasWorkspaceProvider } from './appStorePort'
import { accountScope } from './authScope'
import { promptFromGeneration } from './platformGenerations'
import { bffBaseUrl } from './runtimeConfig'
import { captureTaskVideoPoster, fallbackVideoPoster } from './taskVideo'

/** Explicit history placement targets the project selected at the click, never a later project. */
export async function placeCloudGeneration(
  detail: GenerationDetail,
  image: GenerationImage,
  signal: AbortSignal,
) {
  const sameAccount = accountScope()
  const canvasProvider = getCanvasWorkspaceProvider()
  const workspace = canvasProvider.currentWorkspace()
  const projectId = canvasProvider.currentProjectId()
  const isCurrent = () =>
    !signal.aborted &&
    sameAccount() &&
    canvasProvider.currentWorkspace() === workspace &&
    canvasProvider.currentProjectId() === projectId
  const artifactId = image.artifactId ?? projectArtifactId(detail.id, image.index)
  const isVideo = image.contentType.startsWith('video/') || Boolean(detail.parameters.video)
  const videoReq = detail.parameters.video
  const prompt = promptFromGeneration(detail)
  const videoGeneration: VideoGenerationRecord | undefined =
    isVideo && videoReq
      ? {
          model: detail.model,
          duration: videoReq.duration_seconds as VideoDuration,
          aspectRatio: videoReq.aspect_ratio,
          resolution: videoReq.resolution,
          ...(videoReq.voices?.length ? { voices: [...videoReq.voices] } : {}),
        }
      : undefined
  const dataUrl = isVideo
    ? ((await captureTaskVideoPoster(
        `${bffBaseUrl()}/api/media/${encodeURIComponent(image.mediaId)}/content`,
      )) ?? fallbackVideoPoster(videoReq?.aspect_ratio))
    : `aip-media:${image.mediaId}`
  await workspace.ready
  if (!isCurrent()) return false
  if (workspace.getSnapshot().loadFailed) throw new Error('project_unavailable')
  const result = await workspace.sink.place(
    [
      {
        artifactId,
        taskId: detail.id,
        name: prompt,
        dataUrl,
        ...(isVideo
          ? {
              prompt,
              video: {
                mediaId: image.mediaId,
                taskId: detail.id,
                outputIndex: image.index,
                ...(videoGeneration ? { generation: videoGeneration } : {}),
              },
            }
          : {}),
      },
    ],
    { isCurrent },
  )
  if (!isCurrent()) return false
  if (result !== 'placed') throw new Error('project_not_ready')
  if (!(await workspace.flush())) throw new Error('save_failed')
  if (!isCurrent()) return false
  workspace.sink.focus([artifactId])
  getAppStorePort().getState().setAppMode('canvas')
  return true
}

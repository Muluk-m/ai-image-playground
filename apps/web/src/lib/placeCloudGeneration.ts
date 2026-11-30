import {
  type GenerationDetail,
  type GenerationImage,
  projectArtifactId,
} from '@image-playground/shared'
import { getAppStorePort, getCanvasWorkspaceProvider } from './appStorePort'
import { accountScope } from './authScope'
import { promptFromGeneration } from './platformGenerations'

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
  await workspace.ready
  if (!isCurrent()) return
  if (workspace.getSnapshot().loadFailed) throw new Error('project_unavailable')
  const result = await workspace.sink.place(
    [
      {
        artifactId,
        taskId: detail.id,
        name: promptFromGeneration(detail),
        dataUrl: `aip-media:${image.mediaId}`,
      },
    ],
    { isCurrent },
  )
  if (!isCurrent()) return
  if (result !== 'placed') throw new Error('project_not_ready')
  if (!(await workspace.flush())) throw new Error('save_failed')
  if (!isCurrent()) return
  workspace.sink.focus([artifactId])
  getAppStorePort().getState().setAppMode('canvas')
}

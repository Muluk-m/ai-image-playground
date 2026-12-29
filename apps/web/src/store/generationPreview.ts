import { create } from 'zustand'
import { onClientStorageScopeChange } from '../lib/authScope'
import { recordThumbnailReady } from '../lib/generationAnalytics'
import type { DownloadedImage } from '../lib/imageApiShared'
import { prepareGeneratedPreview } from '../lib/imageCache'

// 只有仍在交付的任务持有预览，不写 TaskRecord、IndexedDB 或同步快照。
const pending = new Map<string, ReturnType<typeof prepareGeneratedPreview>>()
const previews = create<Record<string, string>>(() => ({}))

export function useGenerationPreview(taskId: string) {
  return previews((state) => state[taskId])
}

export function startGenerationPreview(taskId: string, image: DownloadedImage, requestId?: string) {
  const started = performance.now()
  const ready = prepareGeneratedPreview(image)
  pending.set(taskId, ready)
  void ready.then(({ thumbnailDataUrl, worker }) => {
    if (pending.get(taskId) !== ready || !thumbnailDataUrl) return
    if (requestId) recordThumbnailReady(requestId, started, worker === true)
    previews.setState({ [taskId]: thumbnailDataUrl })
  })
}

export function clearGenerationPreview(taskId: string) {
  if (!pending.delete(taskId) || !previews.getState()[taskId]) return
  const next = { ...previews.getState() }
  delete next[taskId]
  previews.setState(next, true)
}

onClientStorageScopeChange(() => {
  pending.clear()
  previews.setState({}, true)
})

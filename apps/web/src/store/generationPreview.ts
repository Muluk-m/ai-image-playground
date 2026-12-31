import { create } from 'zustand'
import { onClientStorageScopeChange } from '../lib/authScope'
import { recordThumbnailReady } from '../lib/generationAnalytics'
import type { DownloadedImage } from '../lib/imageApiShared'
import { prepareGeneratedPreview } from '../lib/imageCache'

// 只在本页保留待交付的小图。可重试失败最多留最近 12 张，不进历史记录或同步快照。
const retryable = new Set<string>()
const pending = new Map<string, ReturnType<typeof prepareGeneratedPreview>>()
const previews = create<Record<string, string>>(() => ({}))

export function useGenerationPreview(taskId: string) {
  return previews((state) => state[taskId])
}

export function startGenerationPreview(taskId: string, image: DownloadedImage, requestId?: string) {
  retryable.delete(taskId)
  const started = performance.now()
  const ready = prepareGeneratedPreview(image)
  pending.set(taskId, ready)
  void ready.then(({ thumbnailDataUrl, worker }) => {
    if (pending.get(taskId) !== ready || !thumbnailDataUrl) return
    if (requestId) recordThumbnailReady(requestId, started, worker === true)
    previews.setState({ [taskId]: thumbnailDataUrl })
  })
}

export function retainGenerationPreview(taskId: string) {
  if (!pending.has(taskId)) return
  retryable.add(taskId)
  if (retryable.size > 12) {
    const oldest = retryable.values().next().value
    if (oldest !== undefined) clearGenerationPreview(oldest)
  }
}

export function clearGenerationPreview(taskId: string) {
  retryable.delete(taskId)
  pending.delete(taskId)
  if (!previews.getState()[taskId]) return
  const next = { ...previews.getState() }
  delete next[taskId]
  previews.setState(next, true)
}

export function clearGenerationPreviews() {
  retryable.clear()
  pending.clear()
  previews.setState({}, true)
}

onClientStorageScopeChange(clearGenerationPreviews)

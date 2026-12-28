import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { scopedStorageName } from '../../../lib/authScope'
import { getClientCapabilityManifest } from '../../../lib/clientCapabilities'
import { getRuntimeConfig } from '../../../lib/runtimeConfig'
import {
  attachmentStackProgress,
  attachmentUploadError,
  attachmentUploadProgress,
  attachmentUploadRevision,
  attachmentUploadState,
  primeAttachmentUploads,
  retryAttachmentUploads,
  subscribeAttachmentUploads,
} from './attachmentUploads'

type Uploadable = Parameters<typeof attachmentUploadState>[0]
const NONE: readonly number[] = []
const idle = () => 0
const unsubscribe = () => {}
const inactive = () => unsubscribe

function pending(state: ReturnType<typeof attachmentUploadState>) {
  return state === 'queued' || state === 'uploading' || state === 'verifying'
}

/** 点击或回车时再读一次，避免渲染后、提交前附件状态变化。 */
export function uploadsBlockSend(references: readonly Uploadable[]): boolean {
  return references.some((reference) => {
    const state = attachmentUploadState(reference)
    return state === 'failed' || pending(state)
  })
}

/** 两个输入框共用的上传租约、逐图状态和发送条件。跳过单独提示的超限图，仍按原序号索引。 */
export function useComposerUploads(
  references: readonly Uploadable[],
  excluded: readonly number[] = NONE,
) {
  const active = references.length > 0
  const revision = useSyncExternalStore(
    active ? subscribeAttachmentUploads : inactive,
    active ? attachmentUploadRevision : idle,
  )
  const scope = active ? scopedStorageName(getRuntimeConfig().bff.baseUrl) : ''
  const capabilities = active ? getClientCapabilityManifest() : undefined
  const included = useMemo(
    () =>
      excluded.length ? references.filter((_, index) => !excluded.includes(index)) : references,
    [references, excluded],
  )
  useEffect(() => {
    if (included.length) return primeAttachmentUploads(included)
  }, [included, scope, capabilities])

  // 仅在引用或上传状态变化时读缓存。已完成的图仍计入本批，新增图不让进度倒退。
  const batch = useRef<ReadonlySet<string> | undefined>(undefined)
  const peak = useRef<number | undefined>(undefined)
  const snapshot = useMemo(() => {
    let pendingCount = 0
    const failedIndexes: number[] = []
    let current: Set<string> | undefined
    const items = references.map((reference, index) => {
      const state = excluded.includes(index) ? undefined : attachmentUploadState(reference)
      const uploading = pending(state)
      if (uploading) {
        pendingCount++
        current ??= new Set(batch.current)
        current.add(reference.dataUrl)
      }
      if (state === 'failed') failedIndexes.push(index)
      return {
        state,
        uploading,
        progress: uploading ? attachmentUploadProgress(reference) : undefined,
        error: state === 'failed' ? attachmentUploadError(reference) : undefined,
      }
    })
    const value = current ? attachmentStackProgress(included, current) : undefined
    const stackProgress = !current
      ? undefined
      : value === undefined
        ? peak.current
        : Math.max(peak.current ?? 0, value)
    return { items, failedIndexes, pendingCount, current, stackProgress }
  }, [references, excluded, included, revision, scope, capabilities])
  useEffect(() => {
    batch.current = snapshot.current
    peak.current = snapshot.stackProgress
  }, [snapshot])
  const { items, failedIndexes, pendingCount, stackProgress } = snapshot
  const retry = (index: number) => {
    const reference = references[index]
    if (reference) void retryAttachmentUploads(reference).catch(() => {})
  }
  return {
    items,
    failedIndexes,
    pendingCount,
    stackProgress,
    retry,
    blocked: pendingCount > 0 || failedIndexes.length > 0,
  }
}

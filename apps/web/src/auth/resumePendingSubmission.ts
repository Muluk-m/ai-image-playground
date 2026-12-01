import { startCanvasFromComposer } from '../features/agent/lib/heroHandoff'
import { beginLookSubmission } from '../features/library/lib/lookSubmissionOperation'
import { useVideoStore } from '../features/video/store'
import { i18next } from '../i18n'
import { normalizePath, pathAppMode } from '../lib/appPaths'
import { scopedStorageName } from '../lib/authScope'
import { watchSubmissionContext } from '../lib/submissionContext'
import { submitPrepared, submitPreparedVideo, useStore } from '../store'
import { isSignedIn } from './loginPrompt'
import { takePendingSubmission } from './pendingSubmission'

/** OAuth always lands on `/`, which is the image composer too; restore the address the send came from. */
function returnToSourcePath(sourcePath: string): boolean {
  const { pathname, search, hash } = window.location
  if (pathname === sourcePath) return true
  if (pathname.replace(/\/+$/, '') !== '' || pathAppMode(sourcePath) !== 'image') return false
  window.history.replaceState(window.history.state, '', `${sourcePath}${search}${hash}`)
  return true
}

export async function resumePendingSubmission(): Promise<void> {
  if (!isSignedIn()) return
  const pending = await takePendingSubmission()
  if (!pending) return
  // The previous root composer now lives at /image; retain the interrupted send and its context.
  if (
    pending.sourcePath &&
    ['/', '/image'].includes(normalizePath(pending.sourcePath)) &&
    normalizePath(window.location.pathname) === '/image'
  )
    pending.sourcePath = window.location.pathname
  if (pending.sourcePath && !returnToSourcePath(pending.sourcePath)) return
  if (pending.kind === 'image') {
    if (pending.ownerScope && pending.ownerScope !== scopedStorageName('pending')) return
    if (pending.template) {
      const operation = beginLookSubmission()
      if (!operation) return
      try {
        let acknowledged = Promise.resolve()
        await operation.wait(
          submitPrepared(pending.input, {
            signal: operation.signal,
            isCurrent: operation.isCurrent,
            onConfirmationPending: operation.setConfirmationPending,
            onAcknowledged: (ack) => {
              acknowledged = ack
            },
          }),
        )
        operation.endPrepare()
        await acknowledged
      } catch {
        const timedOut = operation.signal.reason?.name === 'TimeoutError'
        if (!operation.signal.aborted || timedOut)
          useStore
            .getState()
            .showToast(
              i18next.t(timedOut ? 'look.prepareTimeout' : 'look.prepareFailed', { ns: 'library' }),
              'error',
            )
      } finally {
        operation.finish()
      }
      return
    }
    const start = useStore.getState()
    const context = watchSubmissionContext(pending.sourcePath)
    let ids: string[]
    try {
      ids = await submitPrepared(pending.input, { isCurrent: context.isCurrent })
    } finally {
      context.dispose()
    }
    if (!context.isCurrent()) return
    const current = useStore.getState()
    if (
      ids.length === 0 &&
      !current.prompt.trim() &&
      current.inputImages === start.inputImages &&
      current.batchSharedImages === start.batchSharedImages &&
      start.batchSharedImages.length === 0 &&
      current.params === start.params &&
      current.slotValues === start.slotValues
    ) {
      const { prompt, inputImages, params, slotValues, eachImage, sharedImages } = pending.input
      useStore.setState({
        prompt,
        inputImages,
        params,
        slotValues: slotValues ?? {},
        ...(eachImage || sharedImages?.length
          ? { createTarget: 'batch' as const, batchSharedImages: sharedImages ?? [] }
          : {}),
      })
    }
  } else if (pending.kind === 'video') {
    if (pending.ownerScope && pending.ownerScope !== scopedStorageName('pending')) return
    const start = useStore.getState()
    const context = watchSubmissionContext(pending.sourcePath)
    let id: string | null
    try {
      id = await submitPreparedVideo(pending.input, { isCurrent: context.isCurrent })
    } finally {
      context.dispose()
    }
    if (!context.isCurrent()) return
    const current = useStore.getState()
    if (!id && !current.prompt.trim() && current.inputImages === start.inputImages) {
      useVideoStore.setState({ draft: pending.input.video })
      useStore.setState({
        createTarget: 'video',
        prompt: pending.input.prompt,
        inputImages: pending.input.inputImages,
      })
    }
  } else if (
    !(await startCanvasFromComposer(
      pending.draft,
      pending.experience ?? 'canvas',
      pending.mode,
      pending.videoDraft,
    ))
  ) {
    if (!useStore.getState().prompt.trim()) {
      useStore.setState({
        createTarget: pending.mode === 'video' ? 'video' : (pending.experience ?? 'canvas'),
        prompt: pending.draft.prompt,
        inputImages: pending.draft.references.map(({ id, dataUrl }) => ({ id, dataUrl })),
      })
    }
  }
}

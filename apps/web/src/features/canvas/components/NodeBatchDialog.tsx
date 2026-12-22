import type { CanvasRunFixChoice, CanvasSnapshot } from '@image-playground/shared'
import { useEffect, useRef, useState } from 'react'
import Credits from '../../../components/Credits'
import Dialog from '../../../components/patterns/Dialog'
import { Button } from '../../../components/ui/button'
import { Icon } from '../../../components/ui/icon'
import { useTranslation } from '../../../i18n'
import { clientProfileToApiProfile, getActiveApiProfile } from '../../../lib/apiProfiles'
import { useGptPremiumLocked } from '../../../lib/gptPremium'
import { preparedComposerNeedsMembership } from '../../../lib/imageCharge'
import { usePrivateSubmissionGuard } from '../../../lib/privateOverlay'
import { useStore } from '../../../store'
import { useVideoStore } from '../../video/store'
import type { CanvasEditor } from '../lib/editor'
import {
  applyCanvasRunFixChoice,
  currentNodeBatch,
  type NodeBatchError,
  NodeBatchFailure,
  type NodeBatchPlan,
  runNodeBatch,
} from '../lib/nodeBatch'
import type { NodeCanvasDocument } from '../lib/nodeCanvasDocument'
import NodeBatchJobs from './NodeBatchJobs'

export default function NodeBatchDialog({
  canvas,
  editor,
  ids,
  snapshot,
  initialPlan,
  onClose,
}: {
  canvas: NodeCanvasDocument
  editor: CanvasEditor
  ids: readonly string[]
  initialPlan?: NodeBatchPlan
  snapshot: CanvasSnapshot
  onClose: () => void
}) {
  const { t } = useTranslation('canvas')
  // Subscribe to settings as well as parent document updates so a visible quote never silently changes.
  const settings = useStore((state) => state.settings)
  const params = useStore((state) => state.params)
  const profile = clientProfileToApiProfile(getActiveApiProfile(settings))
  const membership = useGptPremiumLocked(profile.model, false)
  useVideoStore((state) => state.draft)
  const [skipReusable, setSkipReusable] = useState(false)
  const [plan, setPlan] = useState(
    () => initialPlan ?? currentNodeBatch(canvas.doc, editor, ids, membership.member),
  )
  const [status, setStatus] = useState<'ready' | 'running' | 'done' | 'error'>('ready')
  const [completed, setCompleted] = useState(0),
    [active, setActive] = useState(''),
    [failure, setFailure] = useState<NodeBatchError>()
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const guard = usePrivateSubmissionGuard({ model: plan.jobs[0]?.model ?? '', quantity: 1 })
  // 即使开启了「跳过未变更节点」，也始终基于完整原始 ids 重算预检，确保被跳过节点的输入变更能触发失效刷新。
  const fullCurrent = currentNodeBatch(canvas.doc, editor, ids, membership.member)
  const activeIds = skipReusable ? plan.jobs.map((job) => job.id) : ids
  const expectedActiveIds = skipReusable
    ? fullCurrent.jobs.filter((job) => !job.reusable).map((job) => job.id)
    : ids
  const activeIdSet = new Set(activeIds)
  const expectedIdSet = new Set(expectedActiveIds)
  const activeSetChanged =
    expectedIdSet.size !== activeIdSet.size || expectedActiveIds.some((id) => !activeIdSet.has(id))
  const current = skipReusable
    ? currentNodeBatch(canvas.doc, editor, activeIds, membership.member)
    : fullCurrent
  const membershipPending =
    !membership.settled &&
    current.jobs.some((job) => job.kind === 'image') &&
    preparedComposerNeedsMembership(profile.model, params)
  const changed = activeSetChanged || current.signature !== plan.signature
  const close = () => {
    controller.current?.abort()
    onClose()
  }
  const start = async () => {
    if (membershipPending) return
    if (controller.current || changed || plan.error || current.blocked) return
    const abort = new AbortController()
    controller.current = abort
    setStatus('running')
    try {
      await runNodeBatch(canvas.doc, editor, activeIds, plan, abort.signal, (count, id) => {
        setCompleted(count)
        setActive(id)
      })
      setStatus('done')
    } catch (error) {
      setFailure(error instanceof NodeBatchFailure ? error.code : 'failed')
      setStatus('error')
    }
  }
  const refresh = (nextSkip = skipReusable) => {
    controller.current = null
    const base = currentNodeBatch(canvas.doc, editor, ids, membership.member)
    const nextIds = nextSkip ? base.jobs.filter((job) => !job.reusable).map((job) => job.id) : ids
    setPlan(nextSkip ? currentNodeBatch(canvas.doc, editor, nextIds, membership.member) : base)
    setFailure(undefined)
    setStatus('ready')
    setCompleted(0)
    setActive('')
  }
  const toggleSkipReusable = () => {
    const next = !skipReusable
    setSkipReusable(next)
    refresh(next)
  }
  const applyFix = (nodeId: string, choice: CanvasRunFixChoice) => {
    if (applyCanvasRunFixChoice(canvas.doc, nodeId, choice, canvas.origin)) refresh()
  }
  const errors: Record<NodeBatchError, string> = {
    empty: t('nodeBatch.empty'),
    cycle: t('nodeBatch.cycle'),
    busy: t('nodeBatch.busy'),
    prompt: t('nodeBatch.prompt'),
    media: t('nodeBatch.media'),
    model: t('nodeBatch.model'),
    changed: t('nodeBatch.changed'),
    failed: t('nodeBatch.failed'),
    cancelled: t('nodeBatch.cancelled'),
    limit: t('nodeBatch.limit'),
    balance: t('nodeBatch.balance'),
    authorization: t('nodeBatch.authorization'),
    stale: t('nodeBatch.stale'),
    local: t('nodeBatch.local'),
  }
  return (
    <Dialog
      title={t('nodeBatch.title')}
      onClose={status === 'running' ? () => {} : close}
      footer={
        <>
          <Button variant="outline" onClick={close}>
            {t(
              status === 'running'
                ? 'nodeBatch.stop'
                : status === 'ready'
                  ? 'storyboard.cancel'
                  : 'nodeBatch.close',
            )}
          </Button>
          {status === 'ready' && !changed && (
            <Button
              disabled={
                membershipPending ||
                Boolean(plan.error) ||
                current.blocked ||
                !snapshot.nodes.length
              }
              onClick={() => void start()}
            >
              {membershipPending && <Icon name="loading" className="animate-spin" />}
              {t('nodeBatch.confirm')}
            </Button>
          )}
          {(status === 'ready' && changed) || status === 'error' ? (
            <Button onClick={() => refresh()}>{t('nodeBatch.refresh')}</Button>
          ) : null}
        </>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {t('nodeBatch.summary', { count: plan.jobs.length })}
        </p>
        {status === 'ready' && ((plan.reusableCount ?? 0) > 0 || skipReusable) && (
          <Button variant="outline" size="sm" onClick={toggleSkipReusable}>
            {skipReusable
              ? t('nodeBatch.includeReusable')
              : t('nodeBatch.skipReusable', { count: plan.reusableCount ?? 0 })}
          </Button>
        )}
      </div>
      <NodeBatchJobs
        jobs={plan.jobs}
        completed={completed}
        active={status === 'running' ? active : undefined}
        onApplyFix={status === 'ready' ? applyFix : undefined}
      />
      {status === 'ready' &&
        plan.review?.warnings.map((warning, idx) => (
          <p key={`${warning.nodeId}-${idx}`} className="mb-2 text-xs text-warning">
            {warning.code === 'aspect_ratio_mismatch'
              ? t('nodeBatch.aspectMismatch', { detail: warning.detail ?? '' })
              : warning.code === 'missing_reference_image'
                ? t('nodeBatch.missingReferenceWarning')
                : null}
          </p>
        ))}
      {guard.metering !== 'none' && plan.credits !== undefined && (
        <p className="flex items-center justify-between gap-2 text-sm">
          <span>{t('nodes.estimatedCost')}</span>
          <Credits credits={plan.credits} />
        </p>
      )}
      {status === 'ready' && skipReusable && plan.jobs.length === 0 && !changed ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          {t('nodeBatch.allReusable')}
        </p>
      ) : status === 'ready' && (changed || plan.error || current.blockedReason) ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {changed ? errors.changed : plan.error ? errors[plan.error] : current.blockedReason}
        </p>
      ) : null}
      {status === 'running' && (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          {t('nodeBatch.progress', { done: completed, total: plan.jobs.length })}
        </p>
      )}
      {status === 'done' && (
        <p role="status" className="mt-3 text-sm text-success">
          {t('nodeBatch.done')}
        </p>
      )}
      {status === 'error' && failure && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {errors[failure]}
        </p>
      )}
    </Dialog>
  )
}

import type { CanvasRunFixChoice, StageRunOutcome } from '@image-playground/shared'
import Badge from '../../../components/patterns/Badge'
import { Button } from '../../../components/ui/button'
import { Icon } from '../../../components/ui/icon'
import { useTranslation } from '../../../i18n'
import type { NodeBatchJob } from '../lib/nodeBatch'

/** The proposal and final confirmation show the same model, quantity and node labels. */
export default function NodeBatchJobs({
  jobs,
  completed = 0,
  active,
  outcomes,
  onApplyFix,
}: {
  jobs: readonly NodeBatchJob[]
  completed?: number
  active?: string
  /** 智能体阶段运行的逐节点结局；给了就按它标，不再按顺序数完成了几个。 */
  outcomes?: Readonly<Record<string, StageRunOutcome>>
  /** 点击预检修正候选时回调，写回节点配置并刷新批次。 */
  onApplyFix?: (nodeId: string, choice: CanvasRunFixChoice) => void
}) {
  const { t } = useTranslation('canvas')
  const formatFixChoice = (choice: CanvasRunFixChoice): string => {
    if (choice.kind === 'video_mode') {
      switch (choice.mode) {
        case 'text':
          return t('nodeBatch.videoMode.text')
        case 'first':
          return t('nodeBatch.videoMode.first')
        case 'frames':
          return t('nodeBatch.videoMode.frames')
        case 'reference':
          return t('nodeBatch.videoMode.reference')
      }
    }
    return [
      choice.duration !== undefined ? `${choice.duration}s` : '',
      choice.resolution ?? '',
      choice.aspectRatio ?? '',
    ]
      .filter(Boolean)
      .join(' · ')
  }
  return (
    <ol className="my-4 space-y-2">
      {jobs.map((job, index) => (
        <li
          key={job.id}
          className="flex min-w-0 flex-col gap-2 rounded-lg bg-muted/40 px-3 py-2 text-sm"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-xs text-muted-foreground tabular-nums">{index + 1}</span>
            <Icon name={job.kind === 'image' ? 'image' : 'video'} size="sm" />
            <div className="min-w-0 flex-1">
              <p className="break-words">
                {job.label || t(job.kind === 'image' ? 'nodes.addImage' : 'nodes.addVideo')}
              </p>
              <p className="break-words text-xs text-muted-foreground">
                {job.model} · {job.quantity}
                {t(job.kind === 'image' ? 'nodeBatch.images' : 'nodeBatch.seconds')}
                {job.costTier === 'draft'
                  ? ` · ${t('nodeBatch.costTier.draft')}`
                  : job.costTier === 'flagship'
                    ? ` · ${t('nodeBatch.costTier.flagship')}`
                    : ''}
              </p>
            </div>
            {outcomes?.[job.id] ? (
              <Badge tone={outcomes[job.id] === 'completed' ? 'success' : 'warning'}>
                {outcomes[job.id] === 'completed'
                  ? t('nodeBatch.finished')
                  : outcomes[job.id] === 'failed'
                    ? t('nodeBatch.outcome.failed')
                    : outcomes[job.id] === 'blocked'
                      ? t('nodeBatch.outcome.blocked')
                      : t('nodeBatch.outcome.skipped')}
              </Badge>
            ) : index < completed ? (
              <Badge tone="success">{t('nodeBatch.finished')}</Badge>
            ) : active === job.id ? (
              <Badge tone="primary">{t('nodeBatch.running')}</Badge>
            ) : job.blocked ? (
              <Badge tone="warning">{t('nodeBatch.outcome.blocked')}</Badge>
            ) : job.reusable ? (
              <Badge tone="success">{t('nodeBatch.reusable')}</Badge>
            ) : null}
          </div>
          {onApplyFix && job.fixChoices && job.fixChoices.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pl-6">
              {job.fixChoices.map((choice, choiceIndex) => (
                <Button
                  key={`${job.id}-fix-${choiceIndex}`}
                  variant="outline"
                  size="sm"
                  onClick={() => onApplyFix(job.id, choice)}
                >
                  {formatFixChoice(choice)}
                </Button>
              ))}
            </div>
          )}
        </li>
      ))}
    </ol>
  )
}

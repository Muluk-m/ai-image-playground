import { useEffect, useRef, useState } from 'react'
import { taskExportSources } from '../features/image-export/sources'
import { openImageExport } from '../features/image-export/store'
import AssetThumb from '../features/library/components/AssetThumb'
import { describeError, useTranslation } from '../i18n'
import { activityFromRecord, isGenerationOpen } from '../lib/generationActivity'
import { taskRecordErrorText } from '../lib/taskError'
import { retryTask, useStore } from '../store'
import type { TaskRecord } from '../types'
import { Hint } from './assistant-ui/elements/tooltip-icon-button'
import { Button } from './ui/button'
import { Icon } from './ui/icon'

const PREVIEW_LIMIT = 4
/** 逐张生成的卡上最多摆两行格子，多出来的收进最后一格的「+N」。 */
const BATCH_TILE_LIMIT = 8

function formatClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

/** 有在跑的格子时每秒走一次表。 */
function useClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [active])
  return now
}

/** 逐张生成里的一张作品可做的事，与单张作品卡同一套处理函数。 */
export interface BatchItemHandlers {
  /** 打开这一张的作品详情（参数、复用、删除等）。 */
  open(task: TaskRecord): void
  reuse(task: TaskRecord): void
  edit(task: TaskRecord): void
  send(task: TaskRecord): void
  /** 删掉这一张（逐张生成里每张是独立一条记录，先删平台再删本机）。 */
  remove(task: TaskRecord): void
}

/** 第几张：与失败清单同一个序号（参考图在条上的顺序）。 */
function shotIndex(task: TaskRecord, fallback: number): string {
  return task.origin?.shotId ?? String(fallback + 1)
}

/** 逐张生成的一格：出了图就是图（点开放大看这一张），在跑的转圈计时，排队的写「排队中」。 */
function BatchTile({
  task,
  now,
  name,
  index,
  onOpen,
}: {
  task: TaskRecord
  now: number
  name: string
  index: string
  onOpen?: (task: TaskRecord) => void
}) {
  const { t } = useTranslation('task')
  const imageId = task.outputImages[0]
  const activity = activityFromRecord(task)
  if (task.status === 'done' && imageId && activity.phase === 'done')
    return onOpen ? (
      <Button
        type="button"
        variant="ghost"
        size={null}
        data-batch-tile="done"
        onClick={() => onOpen(task)}
        aria-label={t('set.openItem', { index })}
        className="block aspect-square h-auto w-full cursor-pointer overflow-hidden rounded-lg border border-border p-0 transition hover:border-primary/60 hover:bg-transparent focus-visible:ring-primary focus-visible:ring-offset-0"
      >
        <AssetThumb imageId={imageId} alt={t('set.resultAlt', { name })} />
      </Button>
    ) : (
      <div className="aspect-square overflow-hidden rounded-lg border border-border">
        <AssetThumb imageId={imageId} alt={t('set.resultAlt', { name })} />
      </div>
    )
  if (!isGenerationOpen(activity)) {
    return (
      <div
        data-batch-tile={activity.phase}
        className="flex aspect-square items-center justify-center rounded-lg border border-border bg-muted/60 text-muted-foreground"
      >
        <Icon name={activity.phase === 'cancelled' ? 'close' : 'error'} className="size-4" />
      </div>
    )
  }
  const queued = activity.phase === 'batch-queued'
  return (
    <div
      data-batch-tile={queued ? 'queued' : 'running'}
      className={`flex aspect-square flex-col items-center justify-center gap-1 rounded-lg border bg-muted/60 text-xs text-muted-foreground ${
        queued ? 'border-dashed border-border' : 'border-primary/50'
      }`}
    >
      {queued ? (
        t('card.batchQueued')
      ) : (
        <>
          <Icon
            name="loading"
            className="size-4 animate-spin text-primary motion-reduce:animate-none"
          />
          <span className="tabular-nums">
            {formatClock(now - (task.batchStartedAt ?? task.createdAt))}
          </span>
        </>
      )}
    </div>
  )
}

/** 展开后逐张列出的一行：缩略图点开看大图，后面是复用、编辑、送入画布、下载。 */
function BatchItem({
  task,
  index,
  name,
  now,
  handlers,
  onZoom,
}: {
  task: TaskRecord
  index: string
  name: string
  now: number
  handlers: BatchItemHandlers
  onZoom: (task: TaskRecord) => void
}) {
  const { t } = useTranslation('task')
  const done = task.status === 'done' && task.outputImages.length > 0
  const actions = [
    {
      key: 'detail',
      icon: 'info',
      label: t('set.itemDetail', { index }),
      run: () => handlers.open(task),
    },
    { key: 'reuse', icon: 'reuse', label: t('action.reuse'), run: () => handlers.reuse(task) },
    { key: 'edit', icon: 'edit', label: t('action.editOutput'), run: () => handlers.edit(task) },
    {
      key: 'send',
      icon: 'sendToCanvas',
      label: t('action.sendToCanvasTitle'),
      run: () => handlers.send(task),
    },
    {
      key: 'download',
      icon: 'download',
      label: t('set.downloadItem', { index }),
      run: () => openImageExport(taskExportSources([task])),
    },
    {
      key: 'delete',
      icon: 'delete',
      label: t('set.deleteItem', { index }),
      run: () => handlers.remove(task),
    },
  ] as const
  return (
    <li data-batch-item={task.id} className="flex items-center gap-3">
      <div className="size-14 shrink-0">
        <BatchTile
          task={task}
          now={now}
          name={name}
          index={index}
          onOpen={done ? onZoom : undefined}
        />
      </div>
      <p className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
        {t('set.failedItem', { index })}
      </p>
      {done && (
        <div className="flex shrink-0 items-center gap-0.5">
          {actions.map((action) => (
            <Hint key={action.key} tooltip={action.label}>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-batch-item-action={action.key}
                onClick={(event) => {
                  event.stopPropagation()
                  action.run()
                }}
                className="text-muted-foreground"
                aria-label={action.label}
              >
                <Icon name={action.icon} size="xs" />
              </Button>
            </Hint>
          ))}
        </div>
      )}
    </li>
  )
}

/**
 * 历史里一组同源任务折起来的卡。逐张生成（`batch`）的一组还在卡上逐条列出失败的图：
 * 哪一张、为什么失败、单独重试；格子点开看那一张，展开后在卡里逐张列出，每张能单独下载。
 */
export default function SetHistoryCard({
  name,
  actions,
  tasks,
  expanded,
  onToggle,
  batch = false,
  attended = false,
  itemHandlers,
}: {
  name: string
  actions: readonly string[]
  tasks: readonly TaskRecord[]
  expanded: boolean
  onToggle: () => void
  batch?: boolean
  /** 这次主动发送的那一批：卡片滚进视野并闪一下（见 lib/submittedTaskAttention）。 */
  attended?: boolean
  /** 逐张生成的每一张可做的事；不给就只是看。 */
  itemHandlers?: BatchItemHandlers
}) {
  const { t } = useTranslation(['task', 'common'])
  const done = tasks.filter((task) => activityFromRecord(task).phase === 'done').length
  const queued = tasks.filter((task) => activityFromRecord(task).phase === 'batch-queued').length
  const running = tasks.filter((task) => isGenerationOpen(activityFromRecord(task))).length - queued
  const cancelled = tasks.filter((task) => activityFromRecord(task).phase === 'cancelled').length
  const failedTasks = tasks.filter((task) => {
    const phase = activityFromRecord(task).phase
    return phase === 'failed' || phase === 'stale'
  })
  const bulkRetryable = failedTasks.filter((task) => task.deliveryStatus !== 'unavailable')
  const failed = failedTasks.length
  const previews = tasks.flatMap((task) => task.outputImages).slice(0, PREVIEW_LIMIT)
  // 失败的那几张单独列在下面，格子里只摆出了图的、在跑的和排队的。
  const tiles = batch
    ? tasks.filter(
        (task) =>
          isGenerationOpen(activityFromRecord(task)) || activityFromRecord(task).phase === 'done',
      )
    : []
  const shownTiles = tiles.length > BATCH_TILE_LIMIT ? tiles.slice(0, BATCH_TILE_LIMIT - 1) : tiles
  const hiddenTiles = tiles.length - shownTiles.length
  const now = useClock(batch && running > 0)
  const doneTasks = tasks.filter((task) => task.status === 'done' && task.outputImages.length > 0)
  // 逐张生成的一组在卡里展开，不再把每张散到网格里去。
  const listed = batch && expanded && itemHandlers !== undefined
  // 点格子直接放大看这一张，和单张作品卡在详情里点图一样用全局大图预览；左右键在这一批出了图的几张间切换。
  const setLightboxImageId = useStore((state) => state.setLightboxImageId)
  const [retryingIds, setRetryingIds] = useState<ReadonlySet<string>>(() => new Set())
  const retryingIdsRef = useRef<Set<string>>(new Set())
  const triggerRetry = (targets: readonly TaskRecord[]) => {
    const fresh = targets.filter((task) => !retryingIdsRef.current.has(task.id))
    if (fresh.length === 0) return
    for (const task of fresh) retryingIdsRef.current.add(task.id)
    setRetryingIds(new Set(retryingIdsRef.current))
    for (const task of fresh) {
      void retryTask(task)
        .catch((err) => {
          useStore.getState().showToast(describeError(err), 'error')
        })
        .finally(() => {
          retryingIdsRef.current.delete(task.id)
          setRetryingIds(new Set(retryingIdsRef.current))
        })
    }
  }
  const zoom = (task: TaskRecord) => {
    const imageId = task.outputImages[0]
    if (imageId)
      setLightboxImageId(
        imageId,
        doneTasks.flatMap((one) => one.outputImages.slice(0, 1)),
      )
  }

  return (
    <div
      data-set-history-card
      data-set-task-ids={tasks.map((task) => task.id).join(' ')}
      tabIndex={attended ? -1 : undefined}
      className={`flex h-full scroll-my-4 flex-col gap-3 rounded-2xl border border-border/70 bg-card/70 p-4 ${
        attended ? 'task-submitted-attention' : ''
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-foreground">{name}</p>
          {actions.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {actions.map((action) => (
                <span
                  key={action}
                  data-set-history-action
                  className="rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary"
                >
                  {action}
                </span>
              ))}
            </div>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            {t('set.doneCount', { done, total: tasks.length })}
            {batch && running > 0 ? ` · ${t('set.runningCount', { running })}` : ''}
            {batch && queued > 0 ? ` · ${t('set.queuedCount', { queued })}` : ''}
            {failed > 0 ? ` · ${t('set.failedCount', { failed })}` : ''}
            {cancelled > 0 ? ` · ${t('set.cancelledCount', { cancelled })}` : ''}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {batch && bulkRetryable.length > 1 && (
            <Button
              variant="ghost"
              size="xs"
              type="button"
              disabled={bulkRetryable.every((task) => retryingIds.has(task.id))}
              onClick={() => triggerRetry(bulkRetryable)}
              className="text-muted-foreground"
            >
              <Icon name="refresh" size="xs" />
              {t('set.retryAllFailed')}
            </Button>
          )}
          {batch && doneTasks.length > 1 && (
            <Button
              variant="ghost"
              size="xs"
              type="button"
              data-batch-download-all
              onClick={() => openImageExport(taskExportSources(doneTasks))}
              className="text-muted-foreground"
            >
              <Icon name="download" size="xs" />
              {t('set.downloadAll')}
            </Button>
          )}
          <Button
            variant="ghost"
            size="xs"
            type="button"
            onClick={onToggle}
            aria-expanded={expanded}
            className="shrink-0 text-primary"
          >
            {expanded ? t('common:action.collapse') : t('set.expandToView')}
          </Button>
        </div>
      </div>

      {listed && tiles.length > 0 && (
        <ul
          aria-label={t('set.itemList')}
          data-batch-items
          className="flex flex-col gap-2 border-t border-border/70 pt-3"
        >
          {tiles.map((task, index) => (
            <BatchItem
              key={task.id}
              task={task}
              index={shotIndex(task, index)}
              name={name}
              now={now}
              handlers={itemHandlers}
              onZoom={zoom}
            />
          ))}
        </ul>
      )}

      {batch && !listed && tiles.length > 0 && (
        <div className="grid grid-cols-4 gap-1.5">
          {shownTiles.map((task, index) => (
            <BatchTile
              key={task.id}
              task={task}
              now={now}
              name={name}
              index={shotIndex(task, index)}
              onOpen={zoom}
            />
          ))}
          {hiddenTiles > 0 && (
            <Button
              type="button"
              variant="ghost"
              onClick={onToggle}
              aria-label={t('set.expandMore', { count: hiddenTiles })}
              className="flex h-auto aspect-square items-center justify-center rounded-lg border border-border bg-muted/60 p-0 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              +{hiddenTiles}
            </Button>
          )}
        </div>
      )}

      {!batch && previews.length > 0 && (
        <div className="grid grid-cols-4 gap-1.5">
          {previews.map((imageId) => (
            <div
              key={imageId}
              className="aspect-square overflow-hidden rounded-lg border border-border"
            >
              <AssetThumb imageId={imageId} alt={t('set.resultAlt', { name })} />
            </div>
          ))}
        </div>
      )}

      {batch && failed > 0 && (
        <ul
          aria-label={t('set.failedList')}
          className="flex max-h-48 flex-col gap-2 overflow-y-auto border-t border-border/70 pt-3"
        >
          {failedTasks.map((task) => (
            <li key={task.id} data-set-history-failure className="flex items-center gap-3">
              <div className="size-10 shrink-0 overflow-hidden rounded-lg border border-border">
                {task.inputImageIds[0] && <AssetThumb imageId={task.inputImageIds[0]} alt="" />}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-foreground">
                  {t('set.failedItem', { index: task.origin?.shotId ?? '' })}
                </p>
                <p
                  className="line-clamp-2 text-xs text-destructive"
                  title={taskRecordErrorText(task) ?? undefined}
                >
                  {taskRecordErrorText(task)?.split('\n')[0] || t('common:state.failed')}
                </p>
              </div>
              <Button
                variant="secondary"
                size="xs"
                type="button"
                disabled={retryingIds.has(task.id)}
                className="shrink-0"
                onClick={() => triggerRetry([task])}
              >
                {t('common:action.retry')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

import {
  memo,
  type MouseEvent as ReactMouseEvent,
  type TouchEvent as ReactTouchEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  DragSelectionRect,
  type SelectableCardRect,
  useDragSelection,
} from '../hooks/useDragSelection'
import { useFlipList } from '../hooks/useFlipList'
import { useHistoryTasks } from '../hooks/useHistoryTasks'
import { useWindowVirtualizer } from '../hooks/useWindowVirtualizer'
import { i18next, useTranslation } from '../i18n'
import { isHistoryReady, subscribeHistoryReady } from '../lib/historyReady'
import {
  type LegacyProductJob,
  legacyActionLabels,
  readLegacyProductJobs,
  readLegacyStoryboardTitles,
} from '../lib/legacyProductHistory'
import { groupTasksBySet, type HistoryItem } from '../lib/setHistory'
import {
  revealSubmittedCard,
  submittedTaskServerSnapshot,
  submittedTaskSnapshot,
  subscribeSubmittedTasks,
} from '../lib/submittedTaskAttention'
import { taskMatchesStatusFilter } from '../lib/taskStatusFilter'
import { observeViewerGrid } from '../lib/viewerPreload'
import { editOutputImage, removeTask, reuseConfig, sendTaskToCanvas, useStore } from '../store'
import type { TaskRecord } from '../types'
import SetHistoryCard, { type BatchItemHandlers } from './SetHistoryCard'
import TaskCard from './TaskCard'
import { Button } from './ui/button'

/** 网格列数与 `grid-cols-1 sm:grid-cols-2 lg:grid-cols-3` 的断点保持一致。 */
const COLUMN_QUERIES = [
  ['(min-width: 1024px)', 3],
  ['(min-width: 640px)', 2],
] as const
const GRID_GAP = 16
/** 一行卡片的预估高度；实际高度渲染后按行测量。 */
const ESTIMATED_ROW_HEIGHT = 420

function currentColumns(): number {
  if (typeof window === 'undefined' || !window.matchMedia) return 1
  return COLUMN_QUERIES.find(([query]) => window.matchMedia(query).matches)?.[1] ?? 1
}

function useGridColumns(): number {
  return useSyncExternalStore(
    (listener) => {
      if (typeof window === 'undefined' || !window.matchMedia) return () => {}
      const lists = COLUMN_QUERIES.map(([query]) => window.matchMedia(query))
      for (const list of lists) list.addEventListener('change', listener)
      return () => {
        for (const list of lists) list.removeEventListener('change', listener)
      }
    },
    currentColumns,
    () => 1,
  )
}

function itemKey(item: HistoryItem): string {
  return item.kind === 'task' ? item.task.id : `set-${item.setId}`
}

const SetGridItem = memo(function SetGridItem({
  item,
  expanded,
  toggle,
  submittedIds,
  storyboardTitles,
  productShotJobs,
  batchHandlers,
}: {
  item: Extract<HistoryItem, { kind: 'set' }>
  expanded: boolean
  toggle: (id: string) => void
  submittedIds: readonly string[]
  storyboardTitles: ReadonlyMap<string, string>
  productShotJobs: readonly LegacyProductJob[]
  batchHandlers: BatchItemHandlers
}) {
  const { t } = useTranslation('task')
  const batch = item.tasks[0]?.origin?.kind === 'batch'
  const title = batch ? item.tasks[0]?.prompt : storyboardTitles.get(item.setId)
  const job = title ? undefined : productShotJobs.find((e) => e.id === item.setId)
  return (
    <SetHistoryCard
      name={title ?? job?.name ?? setFallbackName(item.tasks[0])}
      actions={batch ? [t('set.batchTag')] : legacyActionLabels(job)}
      tasks={item.tasks}
      batch={batch}
      itemHandlers={batch ? batchHandlers : undefined}
      attended={batch && item.tasks.some((task) => submittedIds.includes(task.id))}
      expanded={expanded}
      onToggle={() => toggle(item.setId)}
    />
  )
})

interface TaskHandlers {
  open(task: TaskRecord, event: ReactMouseEvent | ReactTouchEvent): void
  reuse(task: TaskRecord): void
  edit(task: TaskRecord): void
  send(task: TaskRecord): void
  remove(task: TaskRecord): void
}

/** 一张作品卡。任务、选中态与处理函数都不变时跳过渲染：轮询更新一条任务不再重画整个网格。 */
const TaskGridItem = memo(function TaskGridItem({
  task,
  attended,
  selected,
  handlers,
}: {
  task: TaskRecord
  attended: boolean
  selected: boolean
  handlers: TaskHandlers
}) {
  return (
    <div
      className={attended ? 'task-card-wrapper task-submitted-attention' : 'task-card-wrapper'}
      data-task-id={task.id}
      tabIndex={attended ? -1 : undefined}
    >
      <TaskCard
        task={task}
        onClick={(event) => handlers.open(task, event)}
        onReuse={() => handlers.reuse(task)}
        onEditOutputs={() => handlers.edit(task)}
        onSendToCanvas={() => handlers.send(task)}
        onDelete={() => handlers.remove(task)}
        isSelected={selected}
      />
    </div>
  )
})

/** 首页作品区在本机记录落地前的占位。侧栏、标题和输入框已经是真的，这里只盖网格。 */
function HomeWorksSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-4 pb-6 sm:grid-cols-2 lg:grid-cols-3" aria-hidden="true">
      {Array.from({ length: 3 }, (_, index) => (
        <div key={index}>
          <div className="aspect-[4/3] animate-pulse rounded-2xl bg-muted" />
          <div className="mt-3 h-3 w-2/5 animate-pulse rounded-full bg-muted" />
        </div>
      ))}
    </div>
  )
}

/** 套的名字要落在它自己的记录上；记录还没加载时至少不能把分镜说成商品图。 */
function setFallbackName(task: TaskRecord | undefined): string {
  return task?.origin?.kind === 'storyboard'
    ? i18next.t('set.storyboardFallback', { ns: 'task' })
    : i18next.t('set.productShotFallback', { ns: 'task' })
}

/**
 * 生成记录的网格。只有一种卡：只在平台留有记录的生成先被镜像成本机任务记录（见 `lib/cloudMirror`），
 * 再和本机生成一起按时间倒序排进同一个网格。像素存在哪儿不该从卡片上看出来。
 *
 * 首页直接展示视口附近的作品，不沿用资产页的搜索与筛选。
 */
/** 首页「我的作品」预览的行数。 */
export const HOME_WORK_ROWS = 2

export default function TaskGrid({
  hero,
  preview = false,
  moreAvailable = false,
  onShowAll,
}: {
  hero?: boolean
  /** 首页预览：只排最近两行，多出来的由「查看全部作品」展开。 */
  preview?: boolean
  /** 平台还有下一页时也露出展开入口。 */
  moreAvailable?: boolean
  onShowAll?: () => void
} = {}) {
  const { t } = useTranslation('task')
  const historyReady = useSyncExternalStore(subscribeHistoryReady, isHistoryReady, () => false)
  const submittedIds = useSyncExternalStore(
    subscribeSubmittedTasks,
    submittedTaskSnapshot,
    submittedTaskServerSnapshot,
  )
  const [submittedAnnouncement, setSubmittedAnnouncement] = useState('')
  const revealedSubmittedIds = useRef(new Set<string>())
  const submittedAnnouncementRef = useRef('')
  const tasks = useHistoryTasks()
  const searchQuery = useStore((s) => s.searchQuery)
  const filterStatus = useStore((s) => s.filterStatus)
  const filterFavorite = useStore((s) => s.filterFavorite)
  const setDetailTaskId = useStore((s) => s.setDetailTaskId)
  const setConfirmDialog = useStore((s) => s.setConfirmDialog)
  const selectedTaskIds = useStore((s) => s.selectedTaskIds)
  const clearSelection = useStore((s) => s.clearSelection)
  const rootRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const cardRects = useRef<() => SelectableCardRect[]>(() => [])
  const { selectionBox, openCard } = useDragSelection(cardRects)
  const [expandedSetIds, setExpandedSetIds] = useState<string[]>([])

  const unfiltered = Boolean(hero)
  const filteredTasks = useMemo(() => {
    const sorted = [...tasks].sort((a, b) => b.createdAt - a.createdAt)
    if (unfiltered) return sorted
    const q = searchQuery.trim().toLowerCase()

    return sorted.filter((t) => {
      if (filterFavorite && !t.isFavorite) return false
      if (!taskMatchesStatusFilter(t, filterStatus)) return false

      if (!q) return true
      const prompt = (t.prompt || '').toLowerCase()
      const paramStr = JSON.stringify(t.params).toLowerCase()
      return prompt.includes(q) || paramStr.includes(q)
    })
  }, [tasks, searchQuery, filterStatus, filterFavorite, unfiltered])

  const historyItems = useMemo(() => groupTasksBySet(filteredTasks), [filteredTasks])

  const [productShotJobs, setProductShotJobs] = useState<LegacyProductJob[]>([])
  const [storyboardTitles, setStoryboardTitles] = useState<Map<string, string>>(new Map())

  useEffect(() => {
    let active = true
    void readLegacyProductJobs()
      .then((jobs) => {
        if (active) setProductShotJobs(jobs)
      })
      .catch((error) => console.warn('[history] Legacy records unavailable', error))
    void readLegacyStoryboardTitles()
      .then((titles) => {
        if (active) setStoryboardTitles(titles)
      })
      .catch((error) => console.warn('[history] Legacy storyboards unavailable', error))
    return () => {
      active = false
    }
  }, [])

  const handleDelete = (task: (typeof tasks)[0]) => {
    setConfirmDialog({
      title: t('action.deleteRecord'),
      message: t('confirm.deleteMessage'),
      action: () => removeTask(task),
    })
  }

  // 卡片拿到的处理函数保持同一引用，里面再读最新的状态，作品卡才能跳过无关的重渲染。
  const latest = useRef<TaskHandlers>(null!)
  latest.current = {
    open: (task, e) => openCard(task.id, e),
    reuse: (task) => reuseConfig(task),
    edit: (task) => editOutputImage(task),
    send: (task) => sendTaskToCanvas(task),
    remove: (task) => handleDelete(task),
  }
  const handlers = useMemo<TaskHandlers>(
    () => ({
      open: (task, event) => latest.current.open(task, event),
      reuse: (task) => latest.current.reuse(task),
      edit: (task) => latest.current.edit(task),
      send: (task) => latest.current.send(task),
      remove: (task) => latest.current.remove(task),
    }),
    [],
  )
  // 逐张卡里「第 N 张详情」打开这一张的作品详情；格子不显示选中态，所以不走 Ctrl/⌘ 多选那一套。
  const batchHandlers = useMemo<BatchItemHandlers>(
    () => ({
      ...handlers,
      open: (task) => {
        if (useStore.getState().selectedTaskIds.length > 0) clearSelection()
        setDetailTaskId(task.id)
      },
    }),
    [handlers, clearSelection, setDetailTaskId],
  )
  const selectedSet = useMemo(() => new Set(selectedTaskIds), [selectedTaskIds])
  const toggleSet = useCallback((id: string) => {
    setExpandedSetIds((ids) => (ids.includes(id) ? ids.filter((one) => one !== id) : [...ids, id]))
  }, [])
  // 分组保留了最新任务的位置。只展开需要单独显示的卡片，选中与高亮不改变布局。
  const items = useMemo(() => {
    if (!expandedSetIds.length) return historyItems
    const expanded: HistoryItem[] = []
    for (const item of historyItems) {
      expanded.push(item)
      if (item.kind !== 'set' || !expandedSetIds.includes(item.setId)) continue
      // 逐张生成的成功项已在套卡里列出，只有失败和取消项另开作品卡。
      const batch = item.tasks[0]?.origin?.kind === 'batch'
      for (const task of item.tasks) {
        if (!batch || task.status === 'error') expanded.push({ kind: 'task', task })
      }
    }
    return expanded
  }, [historyItems, expandedSetIds])

  const columns = useGridColumns()
  const itemRows = useMemo(() => {
    const chunks: HistoryItem[][] = []
    const limit = preview ? Math.min(items.length, columns * HOME_WORK_ROWS) : items.length
    for (let index = 0; index < limit; index += columns)
      chunks.push(items.slice(index, index + columns))
    return chunks
  }, [items, columns, preview])
  const canShowAll =
    preview && Boolean(onShowAll) && (items.length > columns * HOME_WORK_ROWS || moreAvailable)
  const [scrollMargin, setScrollMargin] = useState(0)
  const getItemKey = useCallback(
    (index: number) => itemRows[index]?.map(itemKey).join('|') ?? index,
    [itemRows],
  )
  const virtualizer = useWindowVirtualizer({
    count: itemRows.length,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    gap: GRID_GAP,
    overscan: 2,
    scrollMargin,
    getItemKey,
  })
  // 网格上方的标题、搜索栏高度会变，列表起点要跟着它走。
  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!grid) return
    const top = Math.round(grid.getBoundingClientRect().top + window.scrollY)
    if (Math.abs(top - scrollMargin) > 1) setScrollMargin(top)
  })
  // 任务新增、删除、筛选或展开套卡时，留在网格里的相邻卡片平滑补位；
  // 虚拟列表滚动切行时仅刷新可见行快照，不触发补位动画。
  const virtualItems = virtualizer.getVirtualItems()
  const flipOrderKey = useMemo(
    () => (preview ? items.slice(0, columns * HOME_WORK_ROWS) : items).map(itemKey).join(','),
    [items, preview, columns],
  )
  const flipSnapshotKey = virtualItems.map((row) => row.key).join(',')
  useFlipList(gridRef, '[data-task-id]', 'data-task-id', flipOrderKey, flipSnapshotKey)
  // 框选按布局算卡片位置：滚出视口而未挂载的卡也照样参与选择。
  cardRects.current = () => {
    const grid = gridRef.current
    if (!grid) return []
    const bounds = grid.getBoundingClientRect()
    const left = bounds.left + window.scrollX
    const width = (bounds.width - GRID_GAP * (columns - 1)) / columns
    const measured = virtualizer.measurementsCache
    return itemRows.flatMap((row, rowIndex) => {
      const position = measured[rowIndex]
      if (!position) return []
      return row.flatMap((item, column) =>
        item.kind === 'task'
          ? [
              {
                taskId: item.task.id,
                left: left + column * (width + GRID_GAP),
                right: left + column * (width + GRID_GAP) + width,
                top: position.start,
                bottom: position.end,
              },
            ]
          : [],
      )
    })
  }

  const firstRow = virtualizer.range?.startIndex
  // 只有这次主动发送记下来的任务才滚、高亮、抢焦点。恢复和轮询会改 tasks，但 id 不在这份名单里。
  useLayoutEffect(() => {
    const root = gridRef.current
    if (!root) return
    const pending = submittedIds.filter((id) => !revealedSubmittedIds.current.has(id))
    if (pending.length === 0) return
    const cards: HTMLElement[] = []
    const byId = new Map(
      [...root.querySelectorAll<HTMLElement>('[data-task-id]')].map((node) => [
        node.dataset.taskId,
        node,
      ]),
    )
    // 逐张生成的一批折在一张卡里，卡上记着它装的任务 id。
    for (const node of root.querySelectorAll<HTMLElement>('[data-set-task-ids]'))
      for (const id of node.dataset.setTaskIds?.split(' ') ?? [])
        if (!byId.has(id)) byId.set(id, node)
    for (const id of pending) {
      const card = byId.get(id)
      if (!card) continue
      revealedSubmittedIds.current.add(id)
      cards.push(card)
    }
    const primary = cards[0]
    if (!primary) {
      // 新作品排在最前；列表已往下滚、首行没挂载时先回到网格顶部，挂上后再高亮。
      // 只为确实在列表里的新作品回滚；被筛掉或收在套里的不去打断用户滚动。
      if (
        items.some((item) =>
          item.kind === 'task'
            ? pending.includes(item.task.id)
            : item.tasks.some((task) => pending.includes(task.id)),
        )
      )
        window.scrollTo({ top: Math.max(0, scrollMargin - 96) })
      return
    }
    revealSubmittedCard(primary)
    const phrase = t('grid.submitted')
    if (submittedAnnouncementRef.current) {
      submittedAnnouncementRef.current = ''
      setSubmittedAnnouncement('')
      requestAnimationFrame(() => {
        submittedAnnouncementRef.current = phrase
        setSubmittedAnnouncement(phrase)
      })
    } else {
      submittedAnnouncementRef.current = phrase
      setSubmittedAnnouncement(phrase)
    }
  }, [submittedIds, filteredTasks, expandedSetIds, historyReady, t, scrollMargin, firstRow, items])

  const hasGrid = (!hero || historyReady) && filteredTasks.length > 0
  useEffect(() => (hasGrid ? observeViewerGrid(rootRef.current) : undefined), [hasGrid])

  if (hero && !historyReady) return <HomeWorksSkeleton />

  if (!filteredTasks.length) {
    if (!unfiltered && (searchQuery || filterFavorite || filterStatus !== 'all')) {
      return (
        <div className="text-center py-20 text-muted-foreground">
          <p className="text-sm">{t('grid.noMatches')}</p>
        </div>
      )
    }
    // 首页没有作品就不占位，下面的灵感区接着露出；资产·作品空了就说空了。
    if (hero) return null
    return (
      <div className="text-center py-20 text-muted-foreground">
        <p className="text-sm">{t('grid.empty')}</p>
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      data-task-grid-root
      className={`relative ${unfiltered ? '' : 'min-h-[50vh]'}`}
    >
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {submittedAnnouncement}
      </div>
      <div className="pb-6">
        <div ref={gridRef} className="relative" style={{ height: virtualizer.getTotalSize() }}>
          {virtualItems.map((row) => (
            <div
              key={row.key}
              ref={virtualizer.measureElement}
              data-index={row.index}
              className="absolute left-0 top-0 grid w-full grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
              style={{ transform: `translateY(${row.start - scrollMargin}px)` }}
            >
              {itemRows[row.index]?.map((item) =>
                item.kind === 'task' ? (
                  <TaskGridItem
                    key={item.task.id}
                    task={item.task}
                    attended={submittedIds.includes(item.task.id)}
                    selected={selectedSet.has(item.task.id)}
                    handlers={handlers}
                  />
                ) : (
                  <SetGridItem
                    key={itemKey(item)}
                    item={item}
                    expanded={expandedSetIds.includes(item.setId)}
                    toggle={toggleSet}
                    submittedIds={submittedIds}
                    storyboardTitles={storyboardTitles}
                    productShotJobs={productShotJobs}
                    batchHandlers={batchHandlers}
                  />
                ),
              )}
            </div>
          ))}
        </div>
      </div>
      {canShowAll && (
        <div className="flex justify-center pb-6">
          <Button variant="outline" onClick={onShowAll}>
            {t('grid.showAll')}
          </Button>
        </div>
      )}
      <DragSelectionRect box={selectionBox} />
    </div>
  )
}

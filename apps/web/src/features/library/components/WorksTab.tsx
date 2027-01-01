import {
  type KeyboardEvent,
  memo,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { useAuth } from '../../../auth/AuthContext'
import { TooltipIconButton } from '../../../components/assistant-ui/elements/tooltip-icon-button'
import { GenerationPreview } from '../../../components/GenerationPreview'
import EmptyState from '../../../components/patterns/EmptyState'
import SegmentedTabs from '../../../components/patterns/SegmentedTabs'
import TaskBulkActions, { type BulkMatching } from '../../../components/TaskBulkActions'
import { Button } from '../../../components/ui/button'
import { Icon } from '../../../components/ui/icon'
import { useCloudGenerations } from '../../../hooks/useCloudGenerations'
import {
  DragSelectionRect,
  type SelectableCardRect,
  useDragSelection,
} from '../../../hooks/useDragSelection'
import { useHistoryTasks } from '../../../hooks/useHistoryTasks'
import { useImagePreviewState } from '../../../hooks/useImagePreview'
import { useNearEnd } from '../../../hooks/useNearEnd'
import { useWindowVirtualizer } from '../../../hooks/useWindowVirtualizer'
import { useTranslation } from '../../../i18n'
import { getGenerationRetention, isClientCapabilityEnabled } from '../../../lib/clientCapabilities'
import { generationResultRef } from '../../../lib/generationAnalytics'
import { isHistoryReady, subscribeHistoryReady } from '../../../lib/historyReady'
import { generationIndex } from '../../../lib/platformGenerations'
import { formatVideoDuration, isVideoTask, taskVideoOutputUrl } from '../../../lib/taskVideo'
import { cn } from '../../../lib/utils'
import { observeViewerGrid } from '../../../lib/viewerPreload'
import {
  matchesWorksFilter,
  matchesWorksMediaFilter,
  snapshotForMedia,
  type WorksFilter,
  type WorksMediaFilter,
  workProjectId,
  workRatio,
  workSource,
  worksCounts,
} from '../../../lib/works'
import { removeMatchingWorks, reuseConfig, setTasksFavorite, useStore } from '../../../store'
import type { TaskRecord } from '../../../types'
import { columnsForWidth, MASONRY_GAP, MASONRY_GAP_COMPACT } from '../../inspiration/lib/masonry'
import { openWorkProject } from '../lib/openWorkProject'

const FILTERS: readonly WorksFilter[] = ['all', 'studio', 'agent', 'canvas']
const FILTER_LABEL = {
  all: 'works.all',
  studio: 'works.studio',
  agent: 'works.agent',
  canvas: 'works.canvas',
} as const satisfies Record<WorksFilter, string>
const MEDIA_FILTERS: readonly WorksMediaFilter[] = ['all', 'image', 'video']
const MEDIA_FILTER_LABEL = {
  all: 'works.mediaAll',
  image: 'works.mediaImage',
  video: 'works.mediaVideo',
} as const satisfies Record<WorksMediaFilter, string>
const SKELETON_RATIOS = [1.33, 1, 1.5, 0.75, 1.25, 1, 1.4, 0.8, 1.2, 1.33, 0.9, 1.1]

function useCompact(): boolean {
  const [compact, setCompact] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const list = window.matchMedia('(max-width: 767px)')
    const apply = () => setCompact(list.matches)
    apply()
    list.addEventListener('change', apply)
    return () => list.removeEventListener('change', apply)
  }, [])
  return compact
}

function matchesSearch(task: TaskRecord, query: string): boolean {
  if (!query) return true
  return task.prompt.toLowerCase().includes(query)
}

/**
 * 「资产 → 作品」：快速生成、对话产出和留在画布上的图，一条按时间倒序的瀑布。
 * 数据与创作页作品同源（本机任务 + 平台记录），平台记录按游标 50 条一页往后读，
 * 离底部 240px 就读下一页；卡片按窗口虚拟化，只挂视口附近的。
 */
export default function WorksTab({ search }: { search: string }) {
  const { t, i18n } = useTranslation('library')
  const userId = useAuth().user?.id
  const synced = Boolean(userId) && isClientCapabilityEnabled('accounts:sync')
  const cloud = useCloudGenerations(synced)
  const tasks = useHistoryTasks()
  const rows = useStore((s) => s.platformGenerations)
  const historyReady = useSyncExternalStore(subscribeHistoryReady, isHistoryReady, () => false)
  const [filter, setFilter] = useState<WorksFilter>('all')
  const [mediaFilter, setMediaFilter] = useState<WorksMediaFilter>('all')
  const rowsById = generationIndex(rows)
  const [selecting, setSelecting] = useState(false)
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null)
  const choosing = useStore((s) => s.selectedTaskIds.length > 0) || selecting
  const query = search.trim().toLowerCase()

  const ordered = useMemo(() => [...tasks].sort((a, b) => b.createdAt - a.createdAt), [tasks])
  const mediaOrdered = useMemo(
    () =>
      mediaFilter === 'all'
        ? ordered
        : ordered.filter((task) => matchesWorksMediaFilter(task, mediaFilter)),
    [ordered, mediaFilter],
  )
  const visible = useMemo(
    () =>
      mediaOrdered.filter(
        (task) =>
          matchesWorksFilter(workSource(task, rowsById), filter) && matchesSearch(task, query),
      ),
    [mediaOrdered, rowsById, filter, query],
  )
  // 只写确切的数字：总数没回来、或搜索时还没翻完，都不拿已加载的条数顶替。
  const { snapshot, hasMore, reload } = cloud
  const counts = useMemo(() => {
    if (!synced) return worksCounts(mediaOrdered, rowsById, null)
    if (!snapshot) return null
    if (query) {
      if (hasMore) return null
      const matched = mediaOrdered.filter((task) => matchesSearch(task, query))
      return worksCounts(matched, rowsById, null)
    }
    const scoped = snapshotForMedia(snapshot, mediaFilter)
    return scoped && worksCounts(mediaOrdered, rowsById, scoped)
  }, [synced, mediaOrdered, rowsById, query, mediaFilter, snapshot, hasMore])
  const visibleIds = useMemo(() => visible.map((task) => task.id), [visible])

  // 还有没翻到的记录时，全选与删除交给服务端按同一筛选做；搜索只在本机过滤，不走这条。
  const matching = useMemo((): BulkMatching | undefined => {
    if (!synced || !hasMore || query || !counts || rows.length === 0 || counts[filter] <= 0)
      return undefined
    return {
      key: `${filter}:${mediaFilter}`,
      count: counts[filter],
      remove: async () => {
        const deleted = await removeMatchingWorks(
          {
            ...(filter === 'all' ? {} : { source: filter }),
            ...(mediaFilter === 'all' ? {} : { media: mediaFilter }),
            until: rows.reduce((latest, row) => Math.max(latest, row.record.createdAt), 0),
          },
          visible.filter((task) => task.status !== 'running').map((task) => task.id),
        )
        if (!deleted) return
        useStore.getState().clearSelection()
        reload()
      },
    }
  }, [synced, hasMore, query, counts, filter, mediaFilter, rows, visible, reload])
  // 到期会真的删图，用户得事先知道，也得知道怎么留住。
  const retention = synced ? getGenerationRetention() : undefined
  const retentionNotice =
    retention &&
    (retention.startsAt > Date.now()
      ? t('works.retentionFrom', {
          days: retention.days,
          date: new Intl.DateTimeFormat(i18n.resolvedLanguage, {
            dateStyle: 'long',
            timeZone: 'Asia/Shanghai',
          }).format(retention.startsAt),
        })
      : t('works.retention', { days: retention.days }))
  const exitSelecting = useCallback(() => setSelecting(false), [])

  // 离开作品页签时清掉选中，免得回到创作页还挂着这里的批量操作条。
  useEffect(() => () => useStore.getState().clearSelection(), [])

  const loading = !historyReady || (cloud.loading && ordered.length === 0)
  return (
    <div data-drag-select-surface className="flex min-h-0 flex-1 flex-col px-4 pb-32 pt-4 sm:px-6">
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SegmentedTabs
          tabs={FILTERS.map((one) => ({
            value: one,
            label: counts ? `${t(FILTER_LABEL[one])} ${counts[one]}` : t(FILTER_LABEL[one]),
          }))}
          value={filter}
          onChange={setFilter}
          label={t('works.filterAria')}
        />
        <SegmentedTabs
          tabs={MEDIA_FILTERS.map((one) => ({
            value: one,
            label: t(MEDIA_FILTER_LABEL[one]),
          }))}
          value={mediaFilter}
          onChange={setMediaFilter}
          label={t('works.mediaFilterAria')}
        />
        {cloud.failed && (
          <Button type="button" variant="outline" size="sm" onClick={cloud.reload}>
            <Icon name="refresh" />
            {t('works.retry')}
          </Button>
        )}
        <div
          ref={setToolbar}
          data-testid="works-toolbar"
          className="ml-auto flex items-center gap-2"
        >
          {visible.length > 0 && !choosing && (
            <Button type="button" variant="outline" size="xs" onClick={() => setSelecting(true)}>
              {t('works.select')}
            </Button>
          )}
        </div>
      </div>
      {retentionNotice && <p className="mb-4 text-sm text-muted-foreground">{retentionNotice}</p>}
      {loading ? (
        <WorksSkeleton />
      ) : visible.length > 0 ? (
        <WorksGrid
          tasks={visible}
          rowsById={rowsById}
          hasMore={cloud.hasMore && !cloud.failed}
          loading={cloud.loading}
          onLoadMore={cloud.loadMore}
          selecting={selecting}
        />
      ) : cloud.hasMore && !cloud.failed ? (
        // 筛到的还没读到：继续往后读，直到有一张或读完。
        <LoadMoreSentinel loading={cloud.loading} onLoadMore={cloud.loadMore} />
      ) : (
        <EmptyState title={t(query || mediaFilter !== 'all' ? 'works.noMatch' : 'works.empty')} />
      )}
      <TaskBulkActions
        visibleTaskIds={visibleIds}
        placement="page"
        matching={matching}
        selecting={selecting}
        onExit={exitSelecting}
        toolbar={toolbar}
      />
    </div>
  )
}

function LoadMoreSentinel({ loading, onLoadMore }: { loading: boolean; onLoadMore: () => void }) {
  const ref = useNearEnd<HTMLDivElement>(onLoadMore, !loading)
  return (
    <div ref={ref} className="flex justify-center py-10" aria-hidden="true">
      {loading && <Icon name="loading" className="animate-spin text-muted-foreground" />}
    </div>
  )
}

function WorksSkeleton() {
  return (
    <div
      data-testid="works-skeleton"
      className="grid grid-cols-2 items-start gap-2.5 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 md:gap-3"
    >
      {SKELETON_RATIOS.map((ratio, index) => (
        <div
          key={index}
          className="animate-pulse rounded-xl bg-muted"
          style={{ aspectRatio: `1 / ${ratio}` }}
        />
      ))}
    </div>
  )
}

interface GridProps {
  tasks: readonly TaskRecord[]
  rowsById: Parameters<typeof workSource>[1]
  hasMore: boolean
  loading: boolean
  onLoadMore: () => void
  selecting: boolean
}

function WorksGrid({ tasks, rowsById, hasMore, loading, onLoadMore, selecting }: GridProps) {
  const compact = useCompact()
  const [node, setNode] = useState<HTMLDivElement | null>(null)
  useEffect(() => observeViewerGrid(node), [node])
  const [width, setWidth] = useState(0)
  const [scrollMargin, setScrollMargin] = useState(0)
  const selectedTaskIds = useStore((s) => s.selectedTaskIds)
  const selected = useMemo(() => new Set(selectedTaskIds), [selectedTaskIds])

  useLayoutEffect(() => {
    if (!node) return
    const measure = () => setWidth(node.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [node])

  useLayoutEffect(() => {
    if (!node) return
    const top = Math.round(node.getBoundingClientRect().top + window.scrollY)
    setScrollMargin((current) => (Math.abs(top - current) > 1 ? top : current))
  })

  const gap = compact ? MASONRY_GAP_COMPACT : MASONRY_GAP
  const columns = width > 0 ? columnsForWidth(width) : 2
  const columnWidth = width > 0 ? Math.max(0, (width - gap * (columns - 1)) / columns) : 0
  // 卡片只有图，高度由已知比例算出，不必挂上去再量：滚动时不会因为图加载而跳。
  const estimateSize = useCallback(
    (index: number) => {
      const task = tasks[index]
      return task && columnWidth > 0 ? Math.round(columnWidth * workRatio(task)) : 240
    },
    [tasks, columnWidth],
  )
  const getItemKey = useCallback((index: number) => tasks[index]?.id ?? index, [tasks])
  const virtualizer = useWindowVirtualizer({
    count: columnWidth > 0 ? tasks.length : 0,
    estimateSize,
    gap,
    lanes: columns,
    overscan: columns * 2,
    scrollMargin,
    getItemKey,
  })

  // 列宽变了，每张卡的高度都跟着变；虚拟器只在这里重新排。
  useLayoutEffect(() => {
    virtualizer.measure()
  }, [virtualizer, columnWidth, columns, tasks])

  // 框选按布局算位置：滚出视口没挂载的卡也能被框进来。
  const cardRects = useRef<() => SelectableCardRect[]>(() => [])
  cardRects.current = () => {
    if (!node) return []
    const left = node.getBoundingClientRect().left + window.scrollX
    return virtualizer.measurementsCache.map((item) => {
      const x = left + item.lane * (columnWidth + gap)
      return {
        taskId: String(item.key),
        left: x,
        right: x + columnWidth,
        top: item.start,
        bottom: item.end,
      }
    })
  }
  const { selectionBox, openCard } = useDragSelection(cardRects, selecting)
  const endRef = useNearEnd<HTMLDivElement>(onLoadMore, hasMore && !loading)

  return (
    <>
      <div
        ref={setNode}
        data-testid="works-grid"
        className="relative"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {columnWidth > 0 &&
          virtualizer.getVirtualItems().map((item) => {
            const task = tasks[item.index]
            if (!task) return null
            return (
              <WorkTile
                key={task.id}
                task={task}
                source={workSource(task, rowsById)}
                projectId={workProjectId(task, rowsById)}
                selected={selected.has(task.id)}
                selecting={selecting}
                onOpen={openCard}
                style={{
                  left: item.lane * (columnWidth + gap),
                  width: columnWidth,
                  height: item.size,
                  transform: `translateY(${item.start - scrollMargin}px)`,
                }}
              />
            )
          })}
      </div>
      {hasMore && (
        <div ref={endRef} className="flex justify-center py-8" aria-hidden="true">
          {loading && <Icon name="loading" className="animate-spin text-muted-foreground" />}
        </div>
      )}
      <DragSelectionRect box={selectionBox} />
    </>
  )
}

interface TileProps {
  task: TaskRecord
  source: ReturnType<typeof workSource>
  projectId: string | null
  selected: boolean
  selecting: boolean
  onOpen: (taskId: string, event: ReactMouseEvent) => void
  style: React.CSSProperties
}

function WorkTileSkeleton() {
  return (
    <div
      data-testid="work-tile-skeleton"
      className="absolute inset-0 animate-pulse bg-muted motion-reduce:animate-none"
      aria-hidden="true"
    />
  )
}

function WorkTileImage({
  url,
  imageId,
  taskId,
}: {
  url: string
  imageId: string
  taskId?: string
}) {
  const imageRef = useRef<HTMLImageElement>(null)
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    if (imageRef.current?.complete) setLoaded(true)
  }, [])
  return (
    <>
      {!loaded && <WorkTileSkeleton />}
      <img
        ref={generationResultRef(taskId, 'library', imageRef)}
        src={url}
        data-image-id={imageId}
        className={cn('saveable-image size-full object-cover', !loaded && 'opacity-0')}
        loading="lazy"
        decoding="async"
        draggable={false}
        alt=""
        onLoad={() => setLoaded(true)}
        onError={() => setLoaded(true)}
      />
    </>
  )
}

const WorkTile = memo(function WorkTile({
  task,
  source,
  projectId,
  selected,
  selecting,
  onOpen,
  style,
}: TileProps) {
  const { t } = useTranslation('library')
  const { t: tTask } = useTranslation('task')
  const videoTask = isVideoTask(task)
  const videoUrl = videoTask && task.status === 'done' ? taskVideoOutputUrl(task) : null
  const videoRef = useRef<HTMLVideoElement>(null)
  const format = task.params.output_format
  const { preview, loading: previewLoading } = useImagePreviewState(
    !videoTask && task.status === 'done' ? task.outputImages?.[0] : undefined,
  )
  const open = (event: ReactMouseEvent) => onOpen(task.id, event)
  const onKeyDown = (event: KeyboardEvent) => {
    // 卡里的按钮自己处理回车和空格；冒泡上来的不能被卡片截走。
    if (event.target !== event.currentTarget) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    if (selecting) useStore.getState().toggleTaskSelection(task.id)
    else useStore.getState().setDetailTaskId(task.id)
  }
  return (
    <div
      data-selectable-card
      data-task-id={task.id}
      data-testid="work-card"
      role="button"
      tabIndex={0}
      aria-label={task.prompt || t('works.untitled')}
      aria-pressed={selecting ? selected : selected || undefined}
      onClick={open}
      onKeyDown={onKeyDown}
      className={cn(
        'group absolute left-0 top-0 cursor-pointer overflow-hidden rounded-xl bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring',
        selected && 'ring-2 ring-primary ring-offset-2 ring-offset-background',
      )}
      style={style}
    >
      {videoTask && videoUrl ? (
        <video
          ref={generationResultRef(task.bffRequestId, 'library', videoRef)}
          src={videoUrl}
          muted
          playsInline
          loop
          preload="metadata"
          crossOrigin="use-credentials"
          aria-label={task.prompt || tTask('card.videoBadge')}
          className="size-full object-cover"
          onMouseEnter={() => {
            void videoRef.current?.play().catch(() => {})
          }}
          onMouseLeave={() => {
            const el = videoRef.current
            if (!el) return
            el.pause()
            el.currentTime = 0
          }}
        />
      ) : preview ? (
        <WorkTileImage
          key={preview.url}
          url={preview.url}
          imageId={task.outputImages[0] ?? ''}
          taskId={task.bffRequestId}
        />
      ) : previewLoading ? (
        <WorkTileSkeleton />
      ) : (
        <div className="flex size-full items-center justify-center text-muted-foreground">
          {task.status === 'running' ? (
            <GenerationPreview task={task} surface="library">
              <Icon name="loading" size="lg" className="animate-spin text-primary" />
            </GenerationPreview>
          ) : task.status === 'error' ? (
            <GenerationPreview task={task} surface="library">
              <Icon
                name="error"
                size="lg"
                className={task.cancelled ? undefined : 'text-destructive'}
              />
            </GenerationPreview>
          ) : (
            <Icon name={videoTask ? 'video' : 'image'} size="lg" />
          )}
        </div>
      )}
      {videoTask && task.status === 'done' && (
        <span className="pointer-events-none absolute bottom-1 left-1 flex items-center gap-1 rounded-sm bg-black/55 px-1.5 py-0.5 font-mono text-label-sm text-white">
          <Icon name="play" size="xs" />
          {task.video
            ? formatVideoDuration(task.video.actualDurationSeconds ?? task.video.durationSeconds)
            : tTask('card.videoBadge')}
        </span>
      )}
      {source === 'canvas' && (
        <span className="absolute bottom-1 right-1 rounded-sm bg-black/60 px-1.5 py-0.5 text-label-sm text-white">
          {t('works.canvas')}
        </span>
      )}
      {format === 'gif' && (
        <span className="absolute bottom-1 left-1 rounded-sm bg-black/60 px-1.5 py-0.5 font-mono text-label-sm text-white">
          {tTask('card.gifBadge', { count: task.params.frame_count ?? 6 })}
        </span>
      )}
      {format === 'svg' && (
        <span className="absolute bottom-1 left-1 rounded-sm bg-black/60 px-1.5 py-0.5 font-mono text-label-sm text-white">
          {tTask('card.svgBadge')}
        </span>
      )}
      {task.outputImages.length > 1 && (
        <span className="absolute right-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-xs text-white">
          {task.outputImages.length}
        </span>
      )}
      {selected && (
        <span className="absolute left-2 top-2 flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground">
          <Icon name="check" size="xs" />
        </span>
      )}
      {selecting && !selected && (
        <span className="absolute left-2 top-2 size-5 rounded-full border border-white bg-black/55" />
      )}
      {task.status === 'done' && !selecting && (
        <div className="absolute inset-x-0 bottom-0 flex justify-end gap-1 bg-gradient-to-t from-black/50 to-transparent p-2 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
          <TooltipIconButton
            tooltip={tTask(task.isFavorite ? 'action.unfavorite' : 'action.favorite')}
            side="top"
            aria-pressed={Boolean(task.isFavorite)}
            className="bg-black/40 text-white hover:bg-black/60 hover:text-white"
            onClick={(event) => {
              event.stopPropagation()
              void setTasksFavorite([task], !task.isFavorite)
            }}
          >
            <Icon name="favorite" filled={task.isFavorite} />
          </TooltipIconButton>
          <TooltipIconButton
            tooltip={t('works.continue')}
            side="top"
            className="bg-black/40 text-white hover:bg-black/60 hover:text-white"
            onClick={(event) => {
              event.stopPropagation()
              void reuseConfig(task)
            }}
          >
            <Icon name="reuse" />
          </TooltipIconButton>
          {projectId && (
            <TooltipIconButton
              tooltip={t('works.openProject')}
              side="top"
              className="bg-black/40 text-white hover:bg-black/60 hover:text-white"
              onClick={(event) => {
                event.stopPropagation()
                void openWorkProject(projectId)
              }}
            >
              <Icon name="chat" />
            </TooltipIconButton>
          )}
        </div>
      )}
    </div>
  )
})

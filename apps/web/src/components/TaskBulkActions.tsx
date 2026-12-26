import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { taskExportSources } from '../features/image-export/sources'
import { openImageExport } from '../features/image-export/store'
import { useAnimatedNumber } from '../hooks/useAnimatedNumber'
import { useHistoryTasks } from '../hooks/useHistoryTasks'
import { useTranslation } from '../i18n'
import { taskMatchesStatusFilter } from '../lib/taskStatusFilter'
import { cn } from '../lib/utils'
import { removeMultipleTasks, setTasksFavorite, useStore } from '../store'
import type { TaskRecord } from '../types'
import { Hint } from './assistant-ui/elements/tooltip-icon-button'
import { Button } from './ui/button'
import { Icon } from './ui/icon'

export interface BulkMatching {
  /** 当前筛选的身份：变了就不再是「全部」。 */
  readonly key: string
  readonly count: number
  remove(): Promise<void>
}

function selectTasks(tasks: readonly TaskRecord[], ids: readonly string[]): TaskRecord[] {
  const wanted = new Set(ids)
  return tasks.filter((task) => wanted.has(task.id))
}

/**
 * 选中任务后的批量操作条。生成记录能在生图与作品两个入口里框选，所以它不能挂在输入框上，
 * 那样只有带输入框的那一页才有批量。
 */
export default function TaskBulkActions({
  visibleTaskIds,
  placement = 'composer',
  matching,
  selecting = false,
  onExit,
  toolbar,
}: {
  /** 调用方自己筛过的可见卡片；不给就按创作页的搜索与筛选算。 */
  visibleTaskIds?: readonly string[]
  /** 创作页让开底部输入框；资产页没有输入框，贴底显示。 */
  placement?: 'composer' | 'page'
  /** 还有没翻到的记录时给：全选与删除作用于当前筛选下的全部，而不只是已加载的。 */
  matching?: BulkMatching
  /** 选择模式：一张没选也留着操作条，关闭时由 `onExit` 退出。 */
  selecting?: boolean
  onExit?: () => void
  /** 页面顶部放「全选 / 删除 / 取消」的位置：从哪里进的选择，就在哪里接着操作。 */
  toolbar?: HTMLElement | null
} = {}) {
  const { t } = useTranslation(['composer', 'errors'])
  const tasks = useHistoryTasks()
  const searchQuery = useStore((s) => s.searchQuery)
  const filterStatus = useStore((s) => s.filterStatus)
  const filterFavorite = useStore((s) => s.filterFavorite)
  const selectedTaskIds = useStore((s) => s.selectedTaskIds)
  const setSelectedTaskIds = useStore((s) => s.setSelectedTaskIds)
  const clearSelection = useStore((s) => s.clearSelection)
  const setConfirmDialog = useStore((s) => s.setConfirmDialog)
  const showToast = useStore((s) => s.showToast)

  const storeFilteredTasks = useMemo(() => {
    if (visibleTaskIds) return []
    const sorted = [...tasks].sort((a, b) => b.createdAt - a.createdAt)
    const q = searchQuery.trim().toLowerCase()
    return sorted.filter((task) => {
      if (filterFavorite && !task.isFavorite) return false
      if (!taskMatchesStatusFilter(task, filterStatus)) return false
      if (!q) return true
      const prompt = (task.prompt || '').toLowerCase()
      const paramStr = JSON.stringify(task.params).toLowerCase()
      return prompt.includes(q) || paramStr.includes(q)
    })
  }, [tasks, searchQuery, filterStatus, filterFavorite, visibleTaskIds])
  const visibleIds = useMemo(
    () => visibleTaskIds ?? storeFilteredTasks.map((task) => task.id),
    [visibleTaskIds, storeFilteredTasks],
  )

  const selectedTasks = useMemo(() => selectTasks(tasks, selectedTaskIds), [tasks, selectedTaskIds])
  const allFavorited = selectedTasks.length > 0 && selectedTasks.every((task) => task.isFavorite)

  const open = selecting || selectedTaskIds.length > 0
  const exit = useCallback(() => {
    clearSelection()
    onExit?.()
  }, [clearSelection, onExit])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('input, textarea, [contenteditable="true"], [role="dialog"]')) return
      if (document.querySelector('[role="dialog"]')) return
      event.preventDefault()
      exit()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, exit])

  // 按可见卡片逐一比对：切了筛选后留下的隐藏选中不能凑数成「全选」。
  const [matchingAll, setMatchingAll] = useState<{ key: string; ids: string[] } | null>(null)
  // 认选中数组的引用：之后任何一次增减选中、换筛选，都自动退回逐条选中。
  const everything =
    matching && matchingAll?.key === matching.key && matchingAll.ids === selectedTaskIds
      ? matching
      : null

  // 全选不带生成中的：删掉就看不到已扣费的结果；要删可以单独点选。
  const selectableIds = useMemo(() => {
    const running = new Set(
      tasks.filter((task) => task.status === 'running').map((task) => task.id),
    )
    return visibleIds.filter((id) => !running.has(id))
  }, [tasks, visibleIds])
  const loadedSelected = useMemo(() => {
    if (!selectableIds.length) return false
    const selected = new Set(selectedTaskIds)
    return selectableIds.every((id) => selected.has(id))
  }, [selectableIds, selectedTaskIds])
  const allSelected = matching ? Boolean(everything) : loadedSelected
  const canSelectAll = matching ? matching.count > 0 : selectableIds.length > 0

  const handleSelectAllToggle = useCallback(() => {
    if (allSelected) clearSelection()
    else if (canSelectAll) {
      const ids = [...selectableIds]
      setSelectedTaskIds(ids)
      setMatchingAll(matching ? { key: matching.key, ids } : null)
    }
  }, [allSelected, canSelectAll, selectableIds, clearSelection, setSelectedTaskIds, matching])

  const handleToggleFavorite = useCallback(() => {
    if (selectedTasks.length === 0) return
    const isFavorite = !allFavorited
    void setTasksFavorite(selectedTasks, isFavorite).then((saved) => {
      if (!saved) return
      showToast(
        t(isFavorite ? 'bulk.favorited' : 'bulk.unfavorited', { count: selectedTasks.length }),
        'success',
      )
    })
    clearSelection()
  }, [selectedTasks, allFavorited, showToast, clearSelection, t])

  const [bulkDeleting, setBulkDeleting] = useState(false)
  const bulkDeletingRef = useRef(false)
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds])

  const handleDeleteSelected = useCallback(() => {
    if (bulkDeletingRef.current) return
    const ids = [...selectedTaskIds]
    const hidden = ids.filter((id) => !visibleIdSet.has(id)).length
    setConfirmDialog({
      title: t('bulk.deleteTitle'),
      message: everything
        ? t('bulk.deleteAllMessage', { count: everything.count })
        : hidden > 0
          ? t('bulk.deleteMessageWithHidden', { count: ids.length, hidden })
          : t('bulk.deleteMessage', { count: ids.length }),
      action: async () => {
        if (bulkDeletingRef.current) return
        bulkDeletingRef.current = true
        setBulkDeleting(true)
        try {
          if (everything) await everything.remove()
          else await removeMultipleTasks(ids)
          if (useStore.getState().selectedTaskIds.length === 0) onExit?.()
        } catch {
          showToast(t('errors:common.fallback'), 'error')
        } finally {
          bulkDeletingRef.current = false
          setBulkDeleting(false)
        }
      },
    })
  }, [selectedTaskIds, visibleIdSet, setConfirmDialog, everything, onExit, showToast, t])

  const handleExportSelected = useCallback(() => {
    const selected = selectTasks(tasks, selectedTaskIds)
    const sources = taskExportSources(selected)
    if (sources.length === 0) {
      showToast(t('bulk.noImages'), 'info')
      return
    }
    openImageExport(sources)
    clearSelection()
  }, [tasks, selectedTaskIds, showToast, clearSelection, t])

  const selectedCount = everything ? everything.count : selectedTaskIds.length
  const { display: animatedCount } = useAnimatedNumber(
    selectedCount > 0 ? selectedCount : null,
    180,
  )

  if (!open) return null

  const selectAllLabel = allSelected
    ? t('bulk.deselectAll')
    : t('bulk.selectAllMatching', { count: matching?.count ?? selectableIds.length })

  const bar = (
    <div
      className={cn(
        'pointer-events-none fixed inset-x-0 z-30 flex justify-center px-4',
        placement === 'page' ? 'bottom-[calc(var(--mobile-nav-height,0px)+1.5rem)]' : 'bottom-36',
      )}
      style={{ paddingLeft: 'var(--app-sidebar-width)' }}
    >
      <div className="animate-sheet-up-in pointer-events-auto flex items-center rounded-full border border-border bg-card p-1 shadow-popover">
        <Hint tooltip={t('bulk.clearSelection')}>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            onClick={exit}
            className="text-muted-foreground transition-colors hover:text-foreground"
            aria-label={t('bulk.clearSelection')}
          >
            <Icon name="close" />
          </Button>
        </Hint>
        <span className="px-1.5 text-xs font-medium tabular-nums text-foreground">
          {t('bulk.selectedCount', { count: animatedCount ?? selectedCount })}
        </span>
        <div className="mx-1 h-5 w-px bg-muted" />
        {(canSelectAll || allSelected) &&
          (matching && !everything ? (
            <Button
              variant="ghost"
              size="xs"
              type="button"
              onClick={handleSelectAllToggle}
              className="rounded-full text-primary hover:text-primary"
            >
              {t('bulk.selectAllMatching', { count: matching.count })}
            </Button>
          ) : (
            <Hint tooltip={allSelected ? t('bulk.deselectAll') : t('bulk.selectAllVisible')}>
              <Button
                autoTooltip={false}
                variant="ghost"
                size="icon-sm"
                type="button"
                onClick={handleSelectAllToggle}
                className="text-primary transition-colors hover:text-primary"
                aria-label={allSelected ? t('bulk.deselectAll') : t('bulk.selectAllVisible')}
              >
                <Icon name={allSelected ? 'check' : 'selectRectangle'} filled={allSelected} />
              </Button>
            </Hint>
          ))}
        {!everything && selectedCount > 0 && (
          <>
            <div className="mx-1 h-5 w-px bg-muted" />
            <Hint tooltip={t(allFavorited ? 'bulk.unfavoriteSelected' : 'bulk.favoriteSelected')}>
              <Button
                variant="ghost"
                size="icon-sm"
                type="button"
                onClick={handleToggleFavorite}
                className={
                  allFavorited
                    ? 'text-warning transition-colors hover:text-warning'
                    : 'text-primary transition-colors'
                }
                aria-label={t(allFavorited ? 'bulk.unfavoriteSelected' : 'bulk.favoriteSelected')}
                aria-pressed={allFavorited}
              >
                <Icon name="favorite" filled={allFavorited} />
              </Button>
            </Hint>
            <div className="mx-1 h-5 w-px bg-muted" />
            <Hint tooltip={t('bulk.export')}>
              <Button
                variant="ghost"
                size="icon-sm"
                type="button"
                onClick={handleExportSelected}
                className="text-foreground transition-colors"
                aria-label={t('bulk.export')}
              >
                <Icon name="download" />
              </Button>
            </Hint>
          </>
        )}
        <div className="mx-1 h-5 w-px bg-muted" />
        <Hint tooltip={placement === 'page' ? undefined : t('bulk.delete')}>
          <Button
            variant="ghost"
            size={placement === 'page' ? 'xs' : 'icon-sm'}
            type="button"
            disabled={bulkDeleting || selectedCount === 0}
            aria-busy={bulkDeleting}
            onClick={handleDeleteSelected}
            className="text-destructive transition-colors"
            aria-label={t('bulk.delete')}
          >
            <Icon
              name={bulkDeleting ? 'loading' : 'delete'}
              className={bulkDeleting ? 'animate-spin' : undefined}
            />
            {placement === 'page' && t('bulk.deleteShort')}
          </Button>
        </Hint>
      </div>
    </div>
  )

  return (
    <>
      {toolbar &&
        createPortal(
          <>
            {(canSelectAll || allSelected) && (
              <Button type="button" variant="outline" size="xs" onClick={handleSelectAllToggle}>
                {selectAllLabel}
              </Button>
            )}
            <Button
              type="button"
              variant="destructive"
              size="xs"
              disabled={bulkDeleting || selectedCount === 0}
              aria-busy={bulkDeleting}
              onClick={handleDeleteSelected}
            >
              {t('bulk.deleteShort')}
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={exit}>
              {t('bulk.cancel')}
            </Button>
          </>,
          toolbar,
        )}
      {bar}
    </>
  )
}

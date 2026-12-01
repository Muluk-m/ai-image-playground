import { useEffect, useState } from 'react'
import { TooltipIconButton } from '../../../components/assistant-ui/elements/tooltip-icon-button'
import { ProjectCardSurface } from '../../../components/creation/MediaGallery'
import '../../../components/creation/creation.css'
import EmptyState from '../../../components/patterns/EmptyState'
import SegmentedTabs from '../../../components/patterns/SegmentedTabs'
import { Button } from '../../../components/ui/button'
import { Icon } from '../../../components/ui/icon'
import { Popover, PopoverContent, PopoverTrigger } from '../../../components/ui/popover'
import { useNearEnd } from '../../../hooks/useNearEnd'
import { useTranslation } from '../../../i18n'
import { formatDate } from '../../../i18n/format'
import { cn } from '../../../lib/utils'
import { useStore } from '../../../store'
import { useAgentStore } from '../../agent/store'
import NamingDialog from '../../library/components/NamingDialog'
import { useLibraryStore } from '../../library/store'
import { copyCloudCanvasProject, renameProject } from '../lib/activeProject'
import {
  catalogProjectId,
  projectCatalog,
  projectCounts,
  RECENT_PROJECT_COUNT,
} from '../lib/projectCatalog'
import { cloudProjectsEnabled } from '../lib/projectClient'
import { copyProjectErrorMessage } from '../lib/projectCopyError'
import {
  type CanvasProject,
  projectDisplayName,
  projectEntryName,
  projectExperience,
} from '../lib/projectRepository'
import { useCanvasProjectStore } from '../projectStore'
import ProjectCover from './ProjectCover'
import ProjectTrash from './ProjectTrash'

type ExperienceFilter = 'all' | 'chat' | 'canvas'
const FILTERS = [
  { value: 'all', label: 'grid.filterAll' },
  { value: 'canvas', label: 'grid.canvas' },
  { value: 'chat', label: 'grid.chat' },
] as const satisfies readonly { value: ExperienceFilter; label: string }[]

export default function ProjectGrid({
  search = '',
  recent = false,
  experience,
}: {
  search?: string
  recent?: boolean
  experience?: 'chat' | 'canvas'
}) {
  const { t } = useTranslation('canvas')
  const projects = useCanvasProjectStore((state) => state.projects)
  const activeId = useCanvasProjectStore((state) => state.activeId)
  const runningConversationId = useAgentStore((state) =>
    state.turn === 'running' ? state.conversationId : null,
  )
  const cloudError = useCanvasProjectStore((state) => state.cloudError)
  const cloudLoading = useCanvasProjectStore((state) => state.cloudLoading)
  const cloudCursor = useCanvasProjectStore((state) => state.cloudCursor)
  const cloudCatalog = useCanvasProjectStore((state) => state.cloudCatalog)
  const cloudTotals = useCanvasProjectStore((state) => state.cloudTotals)
  const selectedId = catalogProjectId(
    projects.find((project) => project.id === activeId),
    projects,
  )
  const [trash, setTrash] = useState(false)
  const [renaming, setRenaming] = useState<CanvasProject | null>(null)
  const [menuProjectId, setMenuProjectId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState<ExperienceFilter>('all')
  const [selectingMode, setSelectingMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [bulkDeleting, setBulkDeleting] = useState(false)
  const showFilter = !recent && !experience
  const allowBulk = !recent
  const scoped = projectCatalog(projects, cloudCatalog).filter(
    (project) =>
      projectEntryName(project).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()) &&
      (!recent || project.hasContent || project.workspaceOpened) &&
      (!experience || projectExperience(project) === experience),
  )
  // 搜索时只能数拉下来的；否则以服务端总数为准，不按已经翻到的页数数。
  const counts = projectCounts(scoped, search.trim() ? null : cloudTotals)
  const visible = scoped
    .filter((project) => !showFilter || filter === 'all' || projectExperience(project) === filter)
    .slice(0, recent ? RECENT_PROJECT_COUNT : undefined)
  const visibleIds = visible.map((project) => project.id)
  const visibleIdSet = new Set(visibleIds)
  const activeSelectedIds = selectedIds.filter((id) => visibleIdSet.has(id))
  const selectedSet = new Set(activeSelectedIds)
  const selecting = allowBulk && (selectingMode || activeSelectedIds.length > 0)
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedSet.has(id))
  const quotaLimit = cloudTotals?.limit ?? 0
  const serverProjectCount = cloudTotals?.all ?? 0
  const showQuotaBadge =
    showFilter &&
    cloudTotals !== null &&
    quotaLimit > 0 &&
    serverProjectCount >= Math.floor(quotaLimit * 0.8)
  const quotaFull = quotaLimit > 0 && serverProjectCount >= quotaLimit

  const clearSelection = () => {
    setSelectedIds([])
    setSelectingMode(false)
  }
  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((one) => one !== id) : [...prev, id]))
  }
  const toggleSelectAllVisible = () => {
    setSelectedIds(allVisibleSelected ? [] : visibleIds)
  }

  useEffect(() => {
    if (!selecting) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('input, textarea, [contenteditable="true"], [role="dialog"]')) return
      if (document.querySelector('[role="dialog"]')) return
      event.preventDefault()
      setSelectedIds([])
      setSelectingMode(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selecting])

  const handleBulkDelete = () => {
    if (!activeSelectedIds.length || bulkDeleting) return
    const targets = [...activeSelectedIds]
    useStore.getState().setConfirmDialog({
      title: t('grid.bulkDeleteTitle'),
      message: t('grid.bulkDeleteMessage', { count: targets.length }),
      action: () => {
        void (async () => {
          setBulkDeleting(true)
          try {
            const result = await useAgentStore.getState().deleteProjects(targets)
            const deleted = new Set(result.deletedIds)
            if (result.deletedIds.length && !result.busyIds.length && !result.failedIds.length) {
              setSelectedIds([])
              setSelectingMode(false)
              useStore
                .getState()
                .showToast(t('grid.bulkDeleteDone', { count: result.deletedIds.length }), 'success')
            } else {
              setSelectedIds((prev) => prev.filter((id) => !deleted.has(id)))
              if (result.deletedIds.length) {
                useStore.getState().showToast(
                  t('grid.bulkDeletePartial', {
                    deleted: result.deletedIds.length,
                    skipped: result.busyIds.length + result.failedIds.length,
                  }),
                  'error',
                )
              } else if (result.busyIds.length) {
                useStore.getState().showToast(t('grid.bulkDeleteBusy'), 'error')
              } else {
                useStore.getState().showToast(t('grid.bulkDeleteFailed'), 'error')
              }
            }
          } finally {
            setBulkDeleting(false)
          }
        })()
      },
    })
  }
  // 云端封面是视频时按视频取首帧；本机封面（较新的那张）一定是图。
  const coverIsVideo = (project: CanvasProject) => {
    const remote = cloudCatalog[project.id]
    return Boolean(
      remote?.coverIsVideo &&
        remote.coverMediaId &&
        project.cover === `aip-media:${remote.coverMediaId}`,
    )
  }
  // 没出过图的对话用首条消息当封面；连一条消息都没有就用卡名，不留一张只有图标的卡。
  const chatSummary = (project: CanvasProject) =>
    projectExperience(project) === 'chat'
      ? cloudCatalog[project.id]?.summary || projectEntryName(project)
      : undefined
  const enter = async (project?: CanvasProject, entry: 'chat' | 'canvas' = 'canvas') => {
    if (busy) return
    setBusy(true)
    try {
      const opened = project
        ? await useAgentStore.getState().selectProject(project.id)
        : await useAgentStore.getState().createProject(undefined, true, entry)
      if (opened) {
        // 挑中或建出项目就落到画布——项目的唯一去处就是它自己的工作台。
        useStore.getState().setAppMode('canvas')
        useLibraryStore.getState().leaveLibraryPage()
      }
    } finally {
      setBusy(false)
    }
  }
  const canLoadMore = showFilter && cloudProjectsEnabled() && Boolean(cloudCursor)
  const endRef = useNearEnd<HTMLDivElement>(
    () => void useCanvasProjectStore.getState().refreshCloud(true),
    canLoadMore && !cloudLoading && !cloudError && !trash,
  )
  if (trash) return <ProjectTrash onBack={() => setTrash(false)} onOpen={enter} />
  return (
    <>
      {showFilter && (
        <div className="mb-5 flex flex-wrap items-center gap-2">
          <div className="mr-auto">
            <SegmentedTabs
              label={t('grid.filterAria')}
              value={filter}
              onChange={setFilter}
              tabs={FILTERS.map(({ value, label }) => ({
                value,
                label: (
                  <span className="inline-flex items-center gap-1">
                    {t(label)}
                    <span className="tabular-nums text-muted-foreground">{counts[value]}</span>
                  </span>
                ),
              }))}
            />
          </div>
          {showQuotaBadge && (
            <span
              className={cn(
                'rounded-md border px-2 py-1 text-xs font-medium tabular-nums',
                quotaFull
                  ? 'border-destructive/40 bg-destructive/10 text-destructive'
                  : 'border-warning/40 bg-warning/10 text-warning',
              )}
            >
              {t('grid.quotaBadge', { count: serverProjectCount, limit: quotaLimit })}
            </span>
          )}
          {allowBulk && visible.length > 0 && (
            <Button
              type="button"
              variant={selecting ? 'secondary' : 'outline'}
              size="sm"
              onClick={() => {
                if (selecting) clearSelection()
                else setSelectingMode(true)
              }}
            >
              <Icon name={selecting ? 'check' : 'selectRectangle'} />
              {selecting ? t('grid.bulkDone') : t('grid.bulkManage')}
            </Button>
          )}
          {cloudProjectsEnabled() && (
            <>
              {cloudError && (
                <span role="alert" className="text-xs text-muted-foreground">
                  {cloudError}
                </span>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={cloudLoading}
                onClick={() => {
                  const store = useCanvasProjectStore.getState()
                  store.retryProjectCovers()
                  void store.refreshCloud()
                }}
              >
                <Icon name="refresh" className={cloudLoading ? 'animate-spin' : undefined} />
                {cloudLoading
                  ? t('grid.loadingCloud')
                  : cloudError
                    ? t('grid.retryCloud')
                    : t('grid.refreshCloud')}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => setTrash(true)}>
                <Icon name="delete" />
                {t('trash.title')}
              </Button>
            </>
          )}
        </div>
      )}
      <div className="grid grid-cols-1 gap-x-5 gap-y-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {!search && !recent && (
          <div className="flex aspect-video flex-col items-center justify-center gap-3 rounded-xl border border-border bg-muted/50 text-muted-foreground">
            <Icon name="add" size="lg" />
            <span className="text-sm font-medium">{t('grid.newProject')}</span>
            <div className="flex flex-wrap justify-center gap-2">
              <Button size="sm" disabled={busy} onClick={() => void enter()}>
                {t('grid.canvas')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void enter(undefined, 'chat')}
              >
                {t('grid.chat')}
              </Button>
            </div>
          </div>
        )}
        {visible.map((project) => {
          const typeLabel = t(projectExperience(project) === 'chat' ? 'grid.chat' : 'grid.canvas')
          const isCurrent = project.id === selectedId
          const statusLabel = [typeLabel, ...(isCurrent ? [t('grid.current')] : [])].join(' · ')
          return (
            <ProjectCardSurface
              key={project.id}
              name={projectEntryName(project)}
              date={
                <time dateTime={new Date(project.updatedAt).toISOString()}>
                  {t('grid.updatedAt', { date: formatDate(project.updatedAt) })}
                </time>
              }
              onOpen={() => void enter(project)}
              disabled={busy || bulkDeleting}
              label={`${t('grid.openAria', { name: projectEntryName(project) })} · ${statusLabel}`}
              selected={selectedSet.has(project.id)}
              selecting={selecting}
              onToggleSelect={allowBulk ? () => toggleSelect(project.id) : undefined}
              selectAriaLabel={t('grid.bulkSelectAria', { name: projectEntryName(project) })}
              cover={
                <>
                  <ProjectCover
                    fit="cover"
                    source={project.cover}
                    chat={projectExperience(project) === 'chat'}
                    video={coverIsVideo(project)}
                    summary={chatSummary(project)}
                    // 读取项目列表只在「刷新项目」按钮上转圈；卡片只为正在出图的对话转圈。
                    pending={
                      Boolean(project.conversationId) &&
                      project.conversationId === runningConversationId
                    }
                  />
                </>
              }
              menu={
                <Popover
                  open={menuProjectId === project.id}
                  onOpenChange={(open) => setMenuProjectId(open ? project.id : null)}
                >
                  <PopoverTrigger asChild>
                    <TooltipIconButton
                      className="creation-project-menu"
                      aria-label={t('grid.actionsAria', { name: projectEntryName(project) })}
                      tooltip={t('grid.actions')}
                    >
                      <Icon name="more" />
                    </TooltipIconButton>
                  </PopoverTrigger>
                  <PopoverContent
                    align="end"
                    collisionPadding={12}
                    className="z-[600] w-56 rounded-xl p-1.5"
                  >
                    <Button
                      variant="ghost"
                      className="mt-1 w-full justify-start gap-3 px-3"
                      onClick={() => {
                        setMenuProjectId(null)
                        setRenaming(project)
                      }}
                    >
                      <Icon name="edit" /> {t('grid.rename')}
                    </Button>
                    {project.cloud && !project.cloud.deleted && (
                      <Button
                        variant="ghost"
                        className="w-full justify-start gap-3 px-3"
                        onClick={() => {
                          setMenuProjectId(null)
                          void (async () => {
                            setBusy(true)
                            try {
                              const copy = await copyCloudCanvasProject(project.id)
                              const opened = await useAgentStore.getState().selectProject(copy.id)
                              if (opened) {
                                useStore.getState().setAppMode('canvas')
                                useLibraryStore.getState().leaveLibraryPage()
                              }
                            } catch (error) {
                              useStore.getState().showToast(copyProjectErrorMessage(error), 'error')
                            } finally {
                              setBusy(false)
                            }
                          })()
                        }}
                      >
                        <Icon name="duplicate" /> {t('grid.copy')}
                      </Button>
                    )}
                    {!recent && (
                      <Button
                        variant="ghost"
                        className="w-full justify-start gap-3 px-3 text-destructive hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => {
                          setMenuProjectId(null)
                          useStore.getState().setConfirmDialog({
                            title: t('grid.deleteTitle'),
                            message: t(
                              project.cloud && project.cloud.revision > 0
                                ? 'trash.deleteMessage'
                                : 'grid.deleteMessage',
                              {
                                name: projectEntryName(project),
                              },
                            ),
                            action: () => {
                              void useAgentStore.getState().deleteProject(project.id)
                            },
                          })
                        }}
                      >
                        <Icon name="delete" /> {t('grid.deleteTitle')}
                      </Button>
                    )}
                  </PopoverContent>
                </Popover>
              }
            />
          )
        })}
      </div>
      {canLoadMore && <div ref={endRef} className="h-px" aria-hidden="true" />}
      {search && !visible.length && <EmptyState title={t('grid.noMatch')} />}
      {selecting && (
        <div
          className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--mobile-nav-height,0px)+1.5rem)] z-30 flex justify-center px-4"
          style={{ paddingLeft: 'var(--app-sidebar-width)' }}
        >
          <div
            role="toolbar"
            aria-label={t('grid.bulkManage')}
            className="animate-sheet-up-in pointer-events-auto flex items-center gap-1 rounded-full border border-border/50 bg-card/90 p-1 shadow-popover backdrop-blur"
          >
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              onClick={clearSelection}
              className="text-muted-foreground transition-colors hover:text-foreground"
              aria-label={t('grid.bulkCancel')}
            >
              <Icon name="close" />
            </Button>
            <span className="px-1.5 text-xs font-medium tabular-nums text-foreground">
              {t('grid.bulkSelected', { count: activeSelectedIds.length })}
            </span>
            <div className="mx-1 h-5 w-px bg-muted" />
            <Button
              variant="ghost"
              size="sm"
              type="button"
              disabled={visibleIds.length === 0 || bulkDeleting}
              onClick={toggleSelectAllVisible}
              className="h-7 rounded-full px-2.5 text-xs text-primary hover:text-primary"
            >
              {allVisibleSelected ? t('grid.bulkDeselectAll') : t('grid.bulkSelectAll')}
            </Button>
            <div className="mx-1 h-5 w-px bg-muted" />
            <Button
              variant="ghost"
              size="sm"
              type="button"
              disabled={activeSelectedIds.length === 0 || bulkDeleting}
              aria-busy={bulkDeleting}
              onClick={handleBulkDelete}
              className="h-7 rounded-full px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              <Icon
                name={bulkDeleting ? 'loading' : 'delete'}
                className={bulkDeleting ? 'animate-spin' : undefined}
              />
              {t('grid.bulkDelete')}
            </Button>
          </div>
        </div>
      )}
      {renaming && (
        <NamingDialog
          title={t('grid.renameTitle')}
          placeholder={t('grid.renamePlaceholder')}
          defaultName={projectDisplayName(renaming.name)}
          onCancel={() => setRenaming(null)}
          onSave={(name) =>
            renameProject(renaming.id, name).then(
              () => setRenaming(null),
              () => useStore.getState().showToast(t('grid.renameFailed'), 'error'),
            )
          }
        />
      )}
    </>
  )
}

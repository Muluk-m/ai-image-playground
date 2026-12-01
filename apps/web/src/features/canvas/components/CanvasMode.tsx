import { Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import ProjectNavigation from '../../../components/ProjectNavigation'
import { Button } from '../../../components/ui/button'
import { Icon } from '../../../components/ui/icon'
import { useHeldLoading } from '../../../hooks/useHeldLoading'
import { useCompactWorkspaceHeader, useMobileWorkspace } from '../../../hooks/useMobileWorkspace'
import { useTranslation } from '../../../i18n'
import { safeLocalStorage, scopedStorageName } from '../../../lib/authScope'
import { lazyWithReload } from '../../../lib/chunkLoad'
import { isClientCapabilityEnabled } from '../../../lib/clientCapabilities'
import { resolveMediaSource } from '../../../lib/cloudMedia'
import { confirmImageBatch } from '../../../lib/confirmImageBatch'
import { filesFromFolderInput, prepareAcceptedImageFiles } from '../../../lib/imageFiles'
import { publishStartedProjectAddress } from '../../../lib/navigation/address'
import { backToCurrentProject } from '../../../lib/navigation/workbenchNavigation'
import { defaultSidebarExpanded, useStore } from '../../../store'
import AgentArtifactPane from '../../agent/components/AgentArtifactPane'
import AgentAssetDrawer from '../../agent/components/AgentAssetDrawer'
import AgentCanvasHandoffDialog from '../../agent/components/AgentCanvasHandoffDialog'
import AgentPanel from '../../agent/components/AgentPanel'
import AgentResultShelf from '../../agent/components/AgentResultShelf'
import AgentSuggestions from '../../agent/components/AgentSuggestions'
import { fetchedCanvasId } from '../../agent/lib/artifactDelivery'
import { previewArtifactBitmap } from '../../agent/lib/artifactSource'
import { agentCanvasSink } from '../../agent/lib/canvasSink'
import { conversationStarted } from '../../agent/lib/panelMessages'
import { agentPanelPresent } from '../../agent/panelLayout'
import { useAgentStore } from '../../agent/store'
import type { AgentToolMessage } from '../../agent/types'
import { useLibraryStore } from '../../library/store'
import ProductionWorkspace from '../../production/components/ProductionWorkspace'
import { openProductionContent, type ProductionPane } from '../../production/lib/productionContext'
import {
  currentCanvasWorkspace,
  openCurrentProject,
  showCanvasWorkspace,
  subscribeCanvasWorkspace,
} from '../lib/activeProject'
import { useCanvasAssetsEntry } from '../lib/assetsEntry'
import { clearProjectView, setProjectView as setShownProjectView } from '../lib/canvasView'
import type { ProjectSyncSnapshot } from '../lib/cloudProjects'
import type { CanvasEditor } from '../lib/editor'
import { importImageFiles } from '../lib/importImages'
import { shouldUseNodeCanvas } from '../lib/nodeCanvasGate'
import { projectExperience } from '../lib/projectRepository'
import type { CanvasWorkspace } from '../lib/workspaces'
import { useCanvasProjectStore } from '../projectStore'
import CanvasBatchBar from './CanvasBatchBar'
import CanvasGenerateBar from './CanvasGenerateBar'
import CanvasImageToolbar from './CanvasImageToolbar'
import CanvasMinimap from './CanvasMinimap'
import CanvasRectEditLayer from './CanvasRectEditLayer'
import CanvasShortcutsHint from './CanvasShortcutsHint'
import CanvasToolbar from './CanvasToolbar'
import CanvasVideoOverlay from './CanvasVideoOverlay'
import CanvasVideoToolbar from './CanvasVideoToolbar'
import FilmExportStatus from './FilmExportStatus'
import InpaintMaskLayer from './InpaintMaskLayer'
import KonvaCanvas from './KonvaCanvas'
import PlaceholderOverlay from './PlaceholderOverlay'
import ProjectSyncStatus from './ProjectSyncStatus'
import ProjectWelcome from './ProjectWelcome'
import StylePanel from './StylePanel'
import TimelineEditorHost from './TimelineEditor'

// React Flow 只在开着节点画布时下载。
const NodeCanvas = lazyWithReload(() => import('./NodeCanvas'))

/**
 * 创作模式：自建无限画布（Konva 渲染，MIT，无任何 license 依赖）。
 * - 持久化走自建 IndexedDB 场景快照（lib/persistence.ts），变更防抖落盘
 * - Agent 项目共用对话/画布双视图；占位框状态 UI 由 PlaceholderOverlay 浮层渲染
 */
const EMPTY_CLOUD_SYNC: ProjectSyncSnapshot = { status: 'saved', message: null }

export default function CanvasMode() {
  const { t } = useTranslation('canvas')
  const workspace = useSyncExternalStore(subscribeCanvasWorkspace, currentCanvasWorkspace)
  const projectsLoaded = useCanvasProjectStore((state) => state.loaded)
  const routeError = useCanvasProjectStore((state) => state.routeError)
  const projectError = useCanvasProjectStore((state) => state.error)
  const catalogPending = !projectsLoaded && !routeError && !projectError
  const showCatalogMark = useHeldLoading(catalogPending)
  useEffect(() => {
    void openCurrentProject()
  }, [])
  useEffect(() => {
    showCanvasWorkspace(true)
    return () => showCanvasWorkspace(false)
  }, [])
  if (routeError)
    return (
      <div className="studio-canvas-status" role="alert">
        <div>
          {routeError}
          <Button
            variant="link"
            size="sm"
            type="button"
            className="ml-3"
            onClick={backToCurrentProject}
          >
            {t('project.backToProjects')}
          </Button>
        </div>
      </div>
    )
  if (!projectsLoaded)
    return projectError ? (
      <div className="studio-canvas-status" role="alert">
        <div>
          {projectError}
          <Button
            variant="link"
            size="sm"
            type="button"
            className="ml-3"
            onClick={() => void openCurrentProject()}
          >
            {t('project.reload')}
          </Button>
        </div>
      </div>
    ) : (
      <CanvasLoading label={t('project.restoring')} mark={showCatalogMark} />
    )
  return <CanvasWorkspaceView key={workspace.id} workspace={workspace} />
}

/**
 * 打开画布时的等待。目录还没到时底下什么都没有，点阵先垫上；
 * 品牌标要等读取真的久了才出现，短等待不画它。
 * `decorative` 时只负责看见的那一层，读屏状态由外层另给——画布在对话视图里是藏起来的。
 */
function CanvasLoading({
  label,
  mark = true,
  decorative = false,
}: {
  label: string
  mark?: boolean
  decorative?: boolean
}) {
  return (
    <div
      className="studio-canvas-loading"
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? true : undefined}
    >
      {mark && (
        <div className="studio-canvas-loading-mark">
          <img src="/brand/muvloom-mark.svg" alt="" />
        </div>
      )}
      {!decorative && <span className="sr-only">{label}</span>}
    </div>
  )
}

function CanvasWorkspaceView({ workspace }: { workspace: CanvasWorkspace }) {
  const { t } = useTranslation('canvas')
  const { t: tShell } = useTranslation('shell')
  const mobile = useMobileWorkspace()
  const compactHeader = useCompactWorkspaceHeader()
  const headerIconSize = mobile ? 'icon-lg' : 'icon-sm'
  const panelWidth = useAgentStore((state) => state.panelWidth)
  const project = useCanvasProjectStore((state) =>
    state.projects.find((one) => one.id === state.activeId),
  )
  const [projectView, setProjectView] = useState<'chat' | 'canvas'>(
    project ? projectExperience(project) : 'chat',
  )
  const sidebarPreference = useStore((state) => state.sidebarExpanded)
  const appMode = useStore((state) => state.appMode)
  const sidebarOpen =
    sidebarPreference ??
    defaultSidebarExpanded(appMode, project ? projectExperience(project) : null)
  const selectedResultOwner = useRef<string | null>(null)
  const [selectedResultId, setSelectedResultId] = useState<string | null>(null)
  const [selectedExternalResult, setSelectedExternalResult] = useState<AgentToolMessage | null>(
    null,
  )
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | undefined>()
  const [selectedPreview, setSelectedPreview] = useState<{ id: string; source: string } | null>(
    null,
  )
  const [assetDrawerOpen, setAssetDrawerOpen] = useState(false)
  const productionViewKey = scopedStorageName(`production-view:${workspace.id}`)
  const [productionOpen, setProductionOpen] = useState(
    () => safeLocalStorage.getItem(productionViewKey) === 'true',
  )
  const productionEnabled = isClientCapabilityEnabled('agent:production')
  const productionVisible = productionEnabled && productionOpen && projectView === 'chat'
  const conversationId = useAgentStore((state) => state.conversationId)
  const previewProduction = (pane?: ProductionPane) => {
    if (!productionEnabled) return
    setSelectedResultId(null)
    setSelectedExternalResult(null)
    setProductionOpen(true)
    safeLocalStorage.setItem(productionViewKey, 'true')
    openProductionContent(conversationId, pane)
  }
  const [searchOpen, setSearchOpen] = useState(false)
  const [handoffIds, setHandoffIds] = useState<readonly string[] | null>(null)
  /** 手机上 Agent 项目的画布视图：对话列不占位，要靠底部抽屉才能继续写和发送。 */
  const [mobileChatOpen, setMobileChatOpen] = useState(false)
  const [nodeChatOpen, setNodeChatOpen] = useState(false)
  const focusedResult = useRef<string | null>(null)
  const { doc, editor } = workspace
  // 节点画布先只接本机项目；云端项目要等同步服务（#1149）。
  const nodeCanvas = shouldUseNodeCanvas(project)
  const hasContent = useSyncExternalStore(doc.subscribe, () => doc.elements.length > 0)
  const open = useAgentStore((state) => state.open)
  const setOpen = useAgentStore((state) => state.setOpen)
  const fileInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const importFiles = (files: File[]) => {
    const target = editor
    const live = () => currentCanvasWorkspace().editor === target
    const failed = () => useStore.getState().showToast(t('import.failed'), 'error')
    void prepareAcceptedImageFiles(files)
      .then((images) => {
        if (!live() || images.length === 0) return
        confirmImageBatch(images.length, () => {
          if (!live()) return
          void importImageFiles(target, images, {
            x: target.getViewportPageBounds().midX,
            y: target.getViewportPageBounds().midY,
          })
            .then((count) => {
              if (!count) useStore.getState().showToast(t('import.noneImported'), 'error')
            })
            .catch(failed)
        })
      })
      .catch(failed)
  }
  const hasAgent = agentPanelPresent()
  useEffect(() => {
    if (nodeCanvas) {
      setOpen(false)
      setNodeChatOpen(false)
    }
  }, [nodeCanvas, setOpen, workspace])
  const mobileChatSheet = mobile && hasAgent && !nodeCanvas && projectView === 'canvas'
  useEffect(() => {
    setMobileChatOpen(false)
  }, [project?.id, projectView])
  const messages = useAgentStore((state) => state.messages)
  const latestResult = [...messages]
    .reverse()
    .find(
      (message): message is AgentToolMessage =>
        message.kind === 'tool' &&
        message.status === 'succeeded' &&
        (Boolean(message.artifacts?.length) || Boolean(message.fetchedImages?.length)),
    )
  const selectedResult = messages.find(
    (message): message is AgentToolMessage =>
      message.kind === 'tool' && message.id === selectedResultId,
  )
  const hasSelectedResult =
    selectedResultOwner.current === conversationId && Boolean(selectedResultId)
  const activeResult = hasSelectedResult
    ? (selectedExternalResult ?? selectedResult ?? latestResult)
    : undefined
  const previewResult = (messageId: string, artifactId?: string, previewSource?: string) => {
    selectedResultOwner.current = conversationId
    setSelectedExternalResult(null)
    setSelectedResultId(messageId)
    setSelectedArtifactId(artifactId)
    setSelectedPreview(
      artifactId && previewSource ? { id: artifactId, source: previewSource } : null,
    )
    setAssetDrawerOpen(false)
  }
  const previewAsset = (message: AgentToolMessage, artifactId: string) => {
    selectedResultOwner.current = conversationId
    setSelectedExternalResult(message)
    setSelectedResultId(message.id)
    setSelectedArtifactId(artifactId)
    setSelectedPreview(null)
    setAssetDrawerOpen(false)
  }
  const completeHandoff = async (targetId?: string): Promise<boolean> => {
    const selected = handoffIds ?? []
    try {
      const dataUrls = await Promise.all(
        selected.map(async (id) => {
          const artifact = [
            ...messages,
            ...(selectedExternalResult ? [selectedExternalResult] : []),
          ]
            .flatMap((message) => (message.kind === 'tool' ? (message.artifacts ?? []) : []))
            .find((one) => one.artifactId === id)
          if (artifact?.media === 'video') return null
          const fetched = [...messages, ...(selectedExternalResult ? [selectedExternalResult] : [])]
            .flatMap((message) =>
              message.kind === 'tool'
                ? (message.fetchedImages ?? []).map((image, index) => ({
                    id: fetchedCanvasId(message.toolCallId, index),
                    image,
                  }))
                : [],
            )
            .find((one) => one.id === id)
          const source = artifact
            ? await previewArtifactBitmap(artifact).catch(() => null)
            : fetched
              ? await resolveMediaSource(
                  `aip-media:${fetched.image.imageId}`,
                  'original',
                  true,
                ).catch(() => null)
              : null
          const available =
            source ??
            (await agentCanvasSink()
              ?.thumbnail(id, 3)
              .catch(() => null))
          if (!available) return null
          if (available.startsWith('data:')) return available
          const blob = await fetch(available)
            .then((response) => response.blob())
            .catch(() => null)
          if (!blob) return null
          return await new Promise<string | null>((resolve) => {
            const reader = new FileReader()
            reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
            reader.onerror = () => resolve(null)
            reader.readAsDataURL(blob)
          })
        }),
      )
      if (dataUrls.some((one) => !one)) return false
      const opened = targetId
        ? await useAgentStore.getState().selectProject(targetId)
        : await useAgentStore.getState().createProject(undefined, false, 'canvas', project?.id)
      if (!opened) return false
      const groupId = selected.length > 1 ? crypto.randomUUID() : undefined
      useStore
        .getState()
        .queueCanvasImages(
          dataUrls
            .filter((one): one is string => Boolean(one))
            .map((dataUrl) => ({ dataUrl, groupId })),
        )
      setSelectedResultId(null)
      setHandoffIds(null)
      setProjectView('canvas')
      return true
    } catch {
      return false
    }
  }
  const openCanvas = (selectedIds?: readonly string[]) => {
    if (projectView === 'chat' && (!project || projectExperience(project) === 'chat')) {
      setHandoffIds(selectedIds ?? [])
      return
    }
    setProjectView('canvas')
    if (selectedIds?.length) {
      focusedResult.current = latestResult?.id ?? null
      const focus = () => requestAnimationFrame(() => agentCanvasSink()?.focus(selectedIds))
      if (selectedIds.every((id) => agentCanvasSink()?.has(id))) focus()
      else {
        const owner = [
          ...useAgentStore.getState().messages,
          ...(selectedExternalResult ? [selectedExternalResult] : []),
        ].find(
          (message) =>
            message.kind === 'tool' &&
            (message.artifacts?.some((artifact) => selectedIds.includes(artifact.artifactId)) ||
              message.fetchedImages?.some((_, index) =>
                selectedIds.includes(fetchedCanvasId(message.toolCallId, index)),
              )),
        )
        if (owner)
          void useAgentStore
            .getState()
            .placeOnCanvas(owner.id)
            .then(() => {
              focus()
            })
        else focus()
      }
      return
    }
  }
  useEffect(() => {
    if (
      !hasAgent ||
      projectView !== 'canvas' ||
      !latestResult ||
      latestResult.delivery === undefined ||
      latestResult.delivery === 'pending' ||
      focusedResult.current === latestResult.id ||
      !agentCanvasSink()
    )
      return
    focusedResult.current = latestResult.id
    const ids =
      latestResult.artifacts?.map((artifact) => artifact.artifactId) ??
      latestResult.fetchedImages?.map((_, index) =>
        fetchedCanvasId(latestResult.toolCallId, index),
      ) ??
      []
    const focus = () => requestAnimationFrame(() => agentCanvasSink()?.focus(ids))
    if (ids.every((id) => agentCanvasSink()?.has(id))) focus()
    else void useAgentStore.getState().placeOnCanvas(latestResult.id).then(focus)
  }, [hasAgent, projectView, latestResult?.id, latestResult?.delivery])
  useEffect(() => {
    if (project) setProjectView(projectExperience(project))
  }, [project?.id, project?.experience])
  // 发话时据此声明本轮模式：只有画布视图是画布模式，对话视图是 Agent 模式。
  const shownView = nodeCanvas && projectView === 'canvas' ? 'canvas' : 'chat'
  useEffect(() => {
    if (!project?.id) return
    const projectId = project.id
    setShownProjectView(projectId, shownView)
    // 只撤下自己写的那份，换项目时不抹掉新工作区已经写入的视图。
    return () => clearProjectView(projectId, shownView)
  }, [project?.id, shownView])
  // 画布「资产」弹窗只属于画布视图：切回对话视图时一并收起，免得挂在藏起来的画布上。
  useEffect(() => {
    if (shownView !== 'canvas') useCanvasAssetsEntry.getState().setOpen(false)
  }, [shownView])
  // 敲下回车就切到工作区：消息先上屏、状态行亮「发送中」，不等服务端回 turnStart。
  const started = useAgentStore((state) => conversationStarted(state.messages))
  const showWelcome =
    hasAgent && !hasContent && !project?.hasContent && !project?.workspaceOpened && !started
  // 首页停在 `/`，起手工作区不占地址（见 projectStore.activate）。第一句话落下、
  // 或画布上真有了东西，这个工作区才成为一个「项目」，这时补一条 `/p/<项目>` 的历史。
  useEffect(() => {
    if (showWelcome || !project || project.quotaRejected) return
    publishStartedProjectAddress(project.id)
  }, [showWelcome, project])
  useEffect(() => {
    if (!hasAgent) return
    void useAgentStore.getState().load()
  }, [hasAgent, workspace])
  const { loading, loadFailed, loadErrorCode, saveFailed } = useSyncExternalStore(
    workspace.subscribe,
    workspace.getSnapshot,
  )
  const cloudSession = workspace.cloud
  const subscribeCloud = useCallback(
    (listener: () => void) => (cloudSession ? cloudSession.subscribe(listener) : () => {}),
    [cloudSession],
  )
  const readCloudSnapshot = useCallback(
    (): ProjectSyncSnapshot => (cloudSession ? cloudSession.getSnapshot() : EMPTY_CLOUD_SYNC),
    [cloudSession],
  )
  const cloudSync = useSyncExternalStore(subscribeCloud, readCloudSnapshot)
  const cloudTotals = useCanvasProjectStore((state) => state.cloudTotals)
  const projectDeletedSeq = useCanvasProjectStore((state) => state.projectDeletedSeq)
  const loadQuotaExceeded = loadFailed && loadErrorCode === 'project_quota_exceeded'
  const syncQuotaExceeded =
    !loadFailed &&
    cloudSync.status === 'quota-error' &&
    cloudSync.message === 'errors:projectSync.project_quota_exceeded'
  const quotaCounts =
    cloudSync.quota ??
    (cloudTotals?.limit && cloudTotals.limit > 0
      ? { count: cloudTotals.all, limit: cloudTotals.limit }
      : null)
  const [quotaDismissed, setQuotaDismissed] = useState(false)
  useEffect(() => {
    if (syncQuotaExceeded) setQuotaDismissed(false)
  }, [syncQuotaExceeded, workspace])
  const lastDeletedSeq = useRef(projectDeletedSeq)
  useEffect(() => {
    if (projectDeletedSeq === lastDeletedSeq.current) return
    lastDeletedSeq.current = projectDeletedSeq
    if (loadQuotaExceeded) {
      workspace.retryLoad()
    } else if (syncQuotaExceeded && workspace.cloud) {
      void workspace.cloud.sync().catch(() => {})
    }
  }, [projectDeletedSeq, loadQuotaExceeded, syncQuotaExceeded, workspace])
  const showRestoreMark = useHeldLoading(loading && !loadFailed)
  useEffect(() => {
    if (!import.meta.env.DEV) return
    ;(window as unknown as { __canvasEditor?: CanvasEditor }).__canvasEditor = editor
  }, [editor])

  useEffect(() => workspace.fitInitialView(), [workspace, loading])

  // 画布已经开着时也可能有图送进来（素材库、灯箱里的「生成视频」），所以跟着队列长度重跑。
  const pendingImages = useStore((state) => state.pendingCanvasImages.length)
  useEffect(() => {
    if (pendingImages > 0) workspace.placePendingImages()
  }, [workspace, loading, loadFailed, pendingImages])
  const homeMark = (
    <Button
      variant="ghost"
      size="icon-sm"
      type="button"
      onClick={() => useStore.getState().setAppMode('image')}
      aria-label={t('workspace.backHome')}
      title={t('workspace.backHome')}
      className="shrink-0"
    >
      <img src="/brand/muvloom-mark.svg" alt="" className="h-6 w-6" />
    </Button>
  )
  const sidebarToggle = (
    <Button
      variant="ghost"
      size="icon"
      type="button"
      onClick={() => useStore.getState().toggleSidebar()}
      aria-label={tShell('header.nav')}
      className="hidden shrink-0 text-muted-foreground md:inline-flex"
    >
      <Icon name="sidebar" />
    </Button>
  )
  return (
    <div
      className="studio-shell app-inset-panel fixed z-30"
      style={{
        top: 'calc(var(--safe-area-top) + var(--header-height) + var(--mobile-topbar-height) + var(--app-inset))',
        right: 'var(--app-inset)',
        bottom: 'calc(var(--mobile-nav-height, 0px) + var(--app-inset))',
        left: 'calc(var(--app-sidebar-width) + var(--app-inset))',
      }}
    >
      {loading && !loadFailed && (
        <span className="sr-only" role="status">
          {t('loading.restoring')}
        </span>
      )}
      {showWelcome && !mobile && !loading && !loadFailed && !hasAgent ? (
        <ProjectWelcome workspace={workspace} />
      ) : (
        <>
          {hasAgent && (
            <div
              className={`studio-project-viewbar studio-project-viewbar--${projectView}`}
              style={projectView === 'canvas' && !mobile ? { width: panelWidth + 12 } : undefined}
            >
              <ProjectNavigation leading={sidebarOpen ? undefined : homeMark} />
              {projectView === 'canvas' && !nodeCanvas && !open && !mobile && (
                <Button
                  type="button"
                  variant="outline"
                  className="shrink-0"
                  onClick={() => setOpen(true)}
                >
                  <Icon name="sidebar" />
                  {t('sidebar.openChat')}
                </Button>
              )}
              {projectView === 'canvas' && project?.sourceProjectId && (
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  className="studio-source-chat-link"
                  onClick={() => {
                    if (project.sourceProjectId)
                      void useAgentStore.getState().selectProject(project.sourceProjectId)
                  }}
                >
                  <Icon name="back" />
                  {t('workspace.sourceChat')}
                </Button>
              )}
              {projectView === 'chat' && (
                <div className="ml-auto flex shrink-0 items-center gap-2 md:gap-3">
                  <Button
                    variant="ghost"
                    size={headerIconSize}
                    type="button"
                    className="text-muted-foreground [&_svg]:size-4"
                    aria-label="搜索当前对话"
                    onClick={() => setSearchOpen(true)}
                  >
                    <Icon name="search" />
                  </Button>
                  <Button
                    variant="ghost"
                    size={compactHeader ? headerIconSize : 'sm'}
                    type="button"
                    className="text-muted-foreground [&_svg]:size-4"
                    aria-label={t('workspace.assets')}
                    onClick={() => setAssetDrawerOpen(true)}
                  >
                    <Icon name="folder" />
                    {!compactHeader && <span>{t('workspace.assets')}</span>}
                  </Button>
                </div>
              )}
            </div>
          )}
          <div
            className="studio-layout"
            data-production-open={productionVisible}
            data-project-view={hasAgent ? projectView : undefined}
            data-batch-wide={
              messages.some(
                (message) =>
                  message.kind === 'tool' &&
                  (message.toolName === 'generateImage' || message.toolName === 'editImage') &&
                  (message.artifacts?.filter((artifact) => artifact.media === 'image').length ??
                    0) >= 4,
              )
                ? 'true'
                : undefined
            }
            data-node-canvas={nodeCanvas && projectView === 'canvas' ? 'true' : undefined}
            data-mobile-view={projectView}
            data-mobile-chat={mobileChatSheet && mobileChatOpen ? 'open' : undefined}
            inert={loadFailed}
          >
            {!hasAgent && (
              <div
                className="studio-mobile-switch"
                role="group"
                aria-label={t('mobileSwitch.aria')}
              >
                <Button
                  variant="ghost"
                  size="lg"
                  type="button"
                  aria-pressed={projectView === 'chat'}
                  onClick={() => setProjectView('chat')}
                >
                  {t('mobileSwitch.chat')}
                </Button>
                <Button
                  variant="ghost"
                  size="lg"
                  type="button"
                  aria-pressed={projectView === 'canvas'}
                  onClick={() => setProjectView('canvas')}
                >
                  {t('mobileSwitch.canvas')}
                </Button>
              </div>
            )}
            {/* 直接画布仍沿用原来的项目顶行；Agent 项目共用上方的双视图导航。 */}
            {nodeCanvas && !hasAgent && (
              <div className="studio-node-project-title">
                <ProjectNavigation leading={homeMark} />
              </div>
            )}
            {(
              nodeCanvas && projectView === 'canvas'
                ? nodeChatOpen && open
                : open || mobile || (hasAgent && projectView === 'chat')
            ) ? (
              <div
                className={`studio-chat-column ${hasAgent && projectView === 'chat' ? 'studio-chat-column--page' : ''}`}
                inert={!hasAgent && (loading || loadFailed)}
              >
                {mobileChatSheet && mobileChatOpen && (
                  <Button
                    variant="outline"
                    size="icon-sm"
                    type="button"
                    className="studio-mobile-chat-close"
                    onClick={() => setMobileChatOpen(false)}
                    aria-label={t('sidebar.collapseAria')}
                  >
                    <Icon name="chevronDown" />
                  </Button>
                )}
                {!hasAgent && !nodeCanvas && (
                  <div className="studio-canvas-topbar">
                    {!sidebarOpen && sidebarToggle}
                    <ProjectNavigation leading={homeMark} />
                  </div>
                )}
                {hasAgent ? (
                  productionVisible ? (
                    <ProductionWorkspace
                      onCloseArtifact={() => {
                        setSelectedResultId(null)
                        setSelectedExternalResult(null)
                      }}
                      onPreviewArtifact={(generation, artifact) =>
                        previewAsset(
                          {
                            kind: 'tool',
                            id: generation.messageId,
                            turnId: '',
                            toolCallId: generation.draftId,
                            title: generation.production.snapshot.name,
                            prompt: generation.prompt,
                            status: 'succeeded',
                            artifacts: generation.artifacts,
                            snapshot: {
                              mode: 'image',
                              args: {},
                              params: {
                                productionMode: true,
                                production: {
                                  documentId: generation.production.documentId,
                                  revision: generation.production.revision,
                                  target: generation.production.target,
                                  ...(generation.production.target === 'look'
                                    ? { lookId: generation.production.targetId }
                                    : generation.production.target === 'location'
                                      ? { locationId: generation.production.targetId }
                                      : { clipId: generation.production.targetId }),
                                },
                              },
                            },
                          },
                          artifact.artifactId,
                        )
                      }
                      artifactContext={activeResult?.snapshot?.params?.production}
                      artifactPane={
                        hasSelectedResult && activeResult ? (
                          <AgentArtifactPane
                            presentation="panel"
                            message={activeResult}
                            selectedId={selectedArtifactId}
                            initialPreview={selectedPreview}
                            onSelect={setSelectedArtifactId}
                            onClose={() => {
                              setSelectedResultId(null)
                              setSelectedExternalResult(null)
                            }}
                            onViewCanvas={openCanvas}
                          />
                        ) : undefined
                      }
                      conversationId={conversationId}
                      refreshKey={messages
                        .filter(
                          (message) =>
                            message.kind === 'tool' &&
                            (message.toolName === 'proposeStoryboard' ||
                              message.toolName === 'proposeProductionAssets' ||
                              message.toolName === 'writeProduction' ||
                              message.toolName === 'readProduction' ||
                              message.toolName === 'proposeProductionEdit'),
                        )
                        .map(
                          (message) =>
                            `${message.id}:${message.kind === 'tool' ? message.status : ''}`,
                        )
                        .join(',')}
                    >
                      <AgentPanel
                        doc={doc}
                        editor={editor}
                        mobile={mobile}
                        presentation="page"
                        searchOpen={searchOpen}
                        onCloseSearch={() => setSearchOpen(false)}
                        onPreviewResult={previewResult}
                        onPreviewProduction={previewProduction}
                        productionMode
                      />
                    </ProductionWorkspace>
                  ) : (
                    <AgentPanel
                      doc={doc}
                      editor={editor}
                      mobile={mobile}
                      presentation={projectView === 'chat' ? 'page' : 'side'}
                      dock={nodeCanvas ? 'right' : 'left'}
                      searchOpen={searchOpen && projectView === 'chat'}
                      onCloseSearch={() => setSearchOpen(false)}
                      onViewCanvas={projectView === 'chat' ? undefined : openCanvas}
                      onPreviewResult={projectView === 'chat' ? previewResult : undefined}
                      onPreviewProduction={previewProduction}
                    />
                  )
                ) : nodeCanvas ? null : (
                  <aside
                    className="studio-sidebar studio-sidebar--direct"
                    style={{ width: 380 }}
                    aria-label={t('sidebar.title')}
                  >
                    <div className="flex items-center justify-between px-4 pb-2 pt-3">
                      <span className="text-body-sm font-medium text-foreground">
                        {t('sidebar.title')}
                      </span>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        type="button"
                        onClick={() => setOpen(false)}
                        aria-label={t('sidebar.collapseAria')}
                        className="text-muted-foreground"
                      >
                        <Icon name="sidebar" />
                      </Button>
                    </div>
                    <div className="studio-chat-empty px-4">
                      <h3>{t('sidebar.emptyTitle')}</h3>
                      <p>{t('sidebar.emptyBody')}</p>
                      {/* 起手示例：点一下填进下面的输入框，发不发由用户决定。 */}
                      <AgentSuggestions className="studio-suggestions mt-5" />
                    </div>
                    <CanvasGenerateBar editor={editor} />
                  </aside>
                )}
              </div>
            ) : (
              /* 收起后只留一颗胶囊：窄栏会压住左侧画布工具条，也没给用户任何信息。
                 Agent 项目的展开按钮在上方项目栏里，这里只给没有项目栏的直接画布。 */
              !hasAgent &&
              !nodeCanvas && (
                <Button
                  variant="outline"
                  size="lg"
                  type="button"
                  className="studio-open-chat"
                  onClick={() => setOpen(true)}
                >
                  <img src="/brand/muvloom-mark.svg" alt="" className="h-7 w-7" />
                  {t('sidebar.openChat')}
                  <Icon name="sidebar" />
                </Button>
              )
            )}
            {!nodeCanvas && mobileChatSheet && !mobileChatOpen && (
              <Button
                variant="outline"
                size="lg"
                type="button"
                className="studio-open-chat studio-mobile-open-chat"
                onClick={() => setMobileChatOpen(true)}
              >
                <img src="/brand/muvloom-mark.svg" alt="" className="h-7 w-7" />
                {t('sidebar.openChat')}
              </Button>
            )}
            {hasSelectedResult && activeResult && projectView === 'chat' && !productionVisible && (
              <AgentArtifactPane
                message={activeResult}
                selectedId={selectedArtifactId}
                initialPreview={selectedPreview}
                onSelect={setSelectedArtifactId}
                onClose={() => {
                  setSelectedResultId(null)
                  setSelectedExternalResult(null)
                }}
                onViewCanvas={projectView === 'chat' ? undefined : openCanvas}
              />
            )}
            {assetDrawerOpen && projectView === 'chat' && (
              <AgentAssetDrawer
                messages={messages}
                onClose={() => setAssetDrawerOpen(false)}
                onPreview={previewAsset}
              />
            )}
            {handoffIds && (
              <AgentCanvasHandoffDialog
                count={handoffIds.length}
                projects={useCanvasProjectStore.getState().projects}
                onChoose={completeHandoff}
                onClose={() => {
                  setHandoffIds(null)
                }}
              />
            )}
            <section
              className="studio-canvas"
              aria-label={t('workspace.canvasAria')}
              inert={loading || loadFailed || (hasAgent && projectView !== 'canvas')}
            >
              {(loading || loadFailed) && (
                <div className="studio-canvas-ground" aria-hidden="true" />
              )}
              {showRestoreMark && <CanvasLoading label={t('loading.restoring')} decorative />}
              {nodeCanvas ? (
                !loading &&
                !loadFailed && (
                  <Suspense fallback={null}>
                    {workspace.cloud && (
                      <div className="pointer-events-none absolute left-4 top-16 z-30 rounded-xl border border-border bg-background/95 px-3 py-2 empty:hidden">
                        <ProjectSyncStatus session={workspace.cloud} quiet />
                      </div>
                    )}
                    <NodeCanvas
                      workspace={workspace}
                      onChat={
                        hasAgent && !(nodeChatOpen && open)
                          ? () => {
                              setNodeChatOpen(!(nodeChatOpen && open))
                              setOpen(!(nodeChatOpen && open))
                              if (mobileChatSheet) setMobileChatOpen(true)
                            }
                          : undefined
                      }
                      active={projectView === 'canvas' || (!hasAgent && !mobile)}
                    />
                  </Suspense>
                )
              ) : (
                <>
                  {!loading && !loadFailed && <KonvaCanvas editor={editor} />}
                  <PlaceholderOverlay editor={editor} />
                  <CanvasVideoOverlay
                    editor={editor}
                    active={!loading && !loadFailed && (!hasAgent || projectView === 'canvas')}
                  />
                  <CanvasVideoToolbar editor={editor} />
                  <CanvasImageToolbar editor={editor} />
                  <InpaintMaskLayer editor={editor} />
                  <CanvasRectEditLayer editor={editor} />
                  <TimelineEditorHost editor={editor} />
                  <FilmExportStatus />
                  <CanvasToolbar
                    doc={doc}
                    onFitContent={() =>
                      editor.scrollToElements(
                        doc.elements.map((one) => one.id),
                        false,
                      )
                    }
                    onImportImages={() => fileInput.current?.click()}
                    onImportFolder={() => folderInput.current?.click()}
                  />
                  <CanvasBatchBar editor={editor} />
                  {hasAgent && projectView === 'canvas' && <AgentResultShelf doc={doc} />}
                  <StylePanel doc={doc} />
                </>
              )}
              {saveFailed && (
                <div
                  role="alert"
                  className="absolute right-4 top-16 z-[410] max-w-xs rounded-xl border border-warning/40 bg-muted p-3 text-xs text-warning shadow-lg md:top-[var(--studio-account-cluster-clearance)]"
                >
                  <p>{t('saveError.message')}</p>
                  <Button
                    variant="link"
                    size="sm"
                    type="button"
                    className="mt-2"
                    onClick={() => void workspace.flush()}
                  >
                    {t('saveError.retry')}
                  </Button>
                </div>
              )}
              {/* 右下角控件栈：小地图贴角，快捷键速查叠在它上面。两者共用一列，天然不重叠；
            底部工具条居中、智能体面板在左，都不落在这一列里。 */}
              <div className="pointer-events-none absolute bottom-24 right-4 z-[400] hidden flex-col items-end gap-2 sm:flex">
                {!nodeCanvas && <CanvasShortcutsHint />}
                {!nodeCanvas && <CanvasMinimap editor={editor} />}
              </div>
              {!hasContent && !nodeCanvas && !loading && !loadFailed && (
                <div className="studio-empty">
                  <img src="/brand/muvloom-mark.svg" alt="" />
                  <h2>{t('empty.title')}</h2>
                  <p>{hasAgent ? t('empty.bodyAgent') : t('empty.bodyDirect')}</p>
                  <Button
                    variant="outline"
                    size="default"
                    type="button"
                    className="bg-sidebar"
                    onClick={() => fileInput.current?.click()}
                  >
                    <Icon name="imageAdd" />
                    {t('empty.import')}
                  </Button>
                </div>
              )}
              <input
                ref={fileInput}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                aria-label={t('import.inputAria')}
                onChange={(event) => {
                  const files = [...(event.currentTarget.files ?? [])]
                  event.currentTarget.value = ''
                  importFiles(files)
                }}
              />
              <input
                ref={folderInput}
                type="file"
                {...{ webkitdirectory: '' }}
                multiple
                className="hidden"
                aria-label={t('import.folder')}
                onChange={(event) => {
                  const { files } = filesFromFolderInput(event.currentTarget.files)
                  event.currentTarget.value = ''
                  importFiles(files)
                }}
              />
            </section>
          </div>
        </>
      )}
      {syncQuotaExceeded && !quotaDismissed ? (
        <div
          role="alert"
          className="pointer-events-none absolute inset-x-4 top-16 z-[420] flex justify-center md:top-[var(--studio-account-cluster-clearance)]"
        >
          <div className="pointer-events-auto flex w-full max-w-lg items-start gap-3 rounded-2xl border border-border bg-card p-4 shadow-popover ring-1 ring-hairline">
            <Icon name="warning" className="mt-0.5 shrink-0 text-warning" />
            <div className="min-w-0 flex-1">
              <p className="text-title font-semibold text-foreground">
                {quotaCounts
                  ? t('loadError.quotaTitleWithCount', quotaCounts)
                  : t('loadError.quotaTitle')}
              </p>
              <p className="mt-1 text-body-sm text-muted-foreground">
                {t('loadError.quotaLocalKept')}
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  type="button"
                  onClick={() => useLibraryStore.getState().openProjects()}
                >
                  {t('loadError.quotaManage')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => void workspace.cloud?.sync().catch(() => {})}
                >
                  {t('sync.retry')}
                </Button>
              </div>
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              className="-mr-1 -mt-1 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={t('loadError.quotaDismiss')}
              onClick={() => setQuotaDismissed(true)}
            >
              <Icon name="close" />
            </Button>
          </div>
        </div>
      ) : null}
      {loadFailed ? (
        <div role="alert" className="studio-canvas-status px-4">
          {loadQuotaExceeded ? (
            <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-dialog ring-1 ring-hairline">
              <div className="flex items-start gap-3">
                <Icon name="warning" className="mt-0.5 shrink-0 text-warning" />
                <div className="min-w-0 flex-1">
                  <h2 className="text-title font-semibold text-foreground">
                    {quotaCounts
                      ? t('loadError.quotaTitleWithCount', quotaCounts)
                      : t('loadError.quotaTitle')}
                  </h2>
                  <p className="mt-1.5 text-body-sm text-muted-foreground">
                    {t('projectSync.project_quota_exceeded', { ns: 'errors' })}
                  </p>
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      type="button"
                      onClick={() => useLibraryStore.getState().openProjects()}
                    >
                      {t('loadError.quotaManage')}
                    </Button>
                    <Button variant="outline" size="sm" type="button" onClick={workspace.retryLoad}>
                      {t('loadError.retry')}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div>
              <p>{t('loadError.message')}</p>
              <div className="mt-2 flex items-center justify-center gap-4">
                <Button variant="link" size="sm" type="button" onClick={workspace.retryLoad}>
                  {t('loadError.retry')}
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}

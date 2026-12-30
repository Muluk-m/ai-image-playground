import {
  memo,
  type ReactNode,
  Suspense,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react'
import { useAuth } from './auth/AuthContext'
import { resumePendingSubmission } from './auth/resumePendingSubmission'
import { signalBootReady, workspaceTimings } from './boot/ready'
import ConfirmDialog from './components/ConfirmDialog'
import DialogChunkBoundary from './components/DialogChunkBoundary'
import GenerationHistory from './components/GenerationHistory'
import Header from './components/Header'
import ImageContextMenu from './components/ImageContextMenu'
import InputBar from './components/InputBar'
import PwaInstallPrompt from './components/PwaInstallPrompt'
import RouteChunkBoundary, { RouteLoading } from './components/RouteChunkBoundary'
import Sidebar from './components/Sidebar'
import TaskBulkActions from './components/TaskBulkActions'
import Toast from './components/Toast'
import UpdateBanner from './components/UpdateBanner'
import AgentJobDoneNotice from './features/agent/components/AgentJobDoneNotice'
import SkillStarterGuide from './features/agent/components/SkillStarterGuide'
import { AnnouncementHost } from './features/announcements/AnnouncementHost'
import { useImageExportStore } from './features/image-export/store'
import HomeInspirationSection from './features/inspiration/components/HomeInspirationSection'
import InspirationChips from './features/inspiration/components/InspirationChips'
import { initHashRoute } from './features/inspiration/lib/hashRoute'
import LegalPage from './features/legal/LegalPage'
import { useLibraryStore } from './features/library/store'
import { i18next, useTranslation } from './i18n'
import {
  canvasOwnsMainPane,
  isChangelogPath,
  isCliConnectPath,
  isCliDevicePath,
  isPricingPath,
  isPrivacyPath,
  isTermsPath,
} from './lib/appPaths'
import { lazyViewer, lazyWithReload } from './lib/chunkLoad'
import { dragTargetIsImage } from './lib/dragTarget'
import { installWorkbenchNavigation } from './lib/navigation/workbenchNavigation'
import { usePathname } from './lib/pathname'
import { trackEvent } from './lib/posthog'
import { startSyncEngine } from './lib/sync/engine'
import { clearUrlSettingParams, hasUrlSettingParams } from './lib/urlSettings'
import { startUserEvents } from './lib/userEvents'
import { type AppMode, initStore, useStore } from './store'

const DetailModal = lazyViewer(() => import('./components/DetailModal'))
const Lightbox = lazyViewer(() => import('./components/Lightbox'))
const ImageExportDialog = lazyWithReload(() => import('./features/image-export/ImageExportDialog'))
const SettingsModal = lazyWithReload(() => import('./components/SettingsModal'))
const SaveAssetDialog = lazyWithReload(
  () => import('./features/library/components/SaveAssetDialog'),
)
const SaveTemplateDialog = lazyWithReload(
  () => import('./features/library/components/SaveTemplateDialog'),
)
const MaskEditorModal = lazyWithReload(() => import('./components/MaskEditorModal'))

function WorkspaceDialogs() {
  const showDetailModal = useStore((s) => Boolean(s.detailTaskId))
  const showLightbox = useStore((s) => Boolean(s.lightboxImageId))
  const showImageExportDialog = useImageExportStore((s) => Boolean(s.request))
  const showSettingsModal = useStore((s) => s.showSettings)
  const showSaveAssetDialog = useLibraryStore((s) => s.pendingAssetNames.length > 0)
  const showSaveTemplateDialog = useLibraryStore((s) => Boolean(s.namingTemplate))
  const showMaskEditorModal = useStore((s) => Boolean(s.maskEditorImageId))
  return (
    <>
      {showDetailModal && (
        <DialogChunkBoundary close={() => useStore.getState().setDetailTaskId(null)}>
          <DetailModal />
        </DialogChunkBoundary>
      )}
      {showLightbox && (
        <DialogChunkBoundary close={() => useStore.getState().setLightboxImageId(null)}>
          <Lightbox />
        </DialogChunkBoundary>
      )}
      {showImageExportDialog && (
        <DialogChunkBoundary close={() => useImageExportStore.getState().close()}>
          <ImageExportDialog />
        </DialogChunkBoundary>
      )}
      {showSettingsModal && (
        <DialogChunkBoundary close={() => useStore.getState().setShowSettings(false)}>
          <SettingsModal />
        </DialogChunkBoundary>
      )}
      {showSaveAssetDialog && (
        <DialogChunkBoundary close={() => useLibraryStore.getState().cancelNaming()}>
          <SaveAssetDialog />
        </DialogChunkBoundary>
      )}
      {showSaveTemplateDialog && (
        <DialogChunkBoundary close={() => useLibraryStore.getState().cancelNamingTemplate()}>
          <SaveTemplateDialog />
        </DialogChunkBoundary>
      )}
      {showMaskEditorModal && (
        <DialogChunkBoundary close={() => useStore.getState().setMaskEditorImageId(null)}>
          <MaskEditorModal />
        </DialogChunkBoundary>
      )}
    </>
  )
}

const ChangelogPage = lazyWithReload(() => import('./features/announcements/ChangelogPage'))
const CanvasMode = lazyWithReload(() => import('./features/canvas/components/CanvasMode'))
const CliConnectPage = lazyWithReload(() => import('./features/cli/CliConnectPage'))
const CliDevicePage = lazyWithReload(() => import('./features/cli/CliDevicePage'))
const ExplorePage = lazyWithReload(() => import('./features/inspiration/components/ExplorePage'))
const LibraryPage = lazyWithReload(() => import('./features/library/components/LibraryPage'))
const PricingPage = lazyWithReload(() => import('./features/pricing/PricingPage'))
const ToolboxPage = lazyWithReload(() => import('./features/toolbox/components/ToolboxPage'))

export default function App({ adoptedTaskCount = 0 }: { adoptedTaskCount?: number }) {
  const setSettings = useStore((s) => s.setSettings)
  const appMode = useStore((s) => s.appMode)
  const user = useAuth().user
  const pathname = usePathname()
  // 侧栏先响应点击，页面树随后以可中断的方式渲染。地址与模式成对推迟，不会拼出不存在的页面。
  const target = useMemo(() => ({ appMode, pathname }), [appMode, pathname])
  const deferred = useDeferredValue(target)
  // 进出画布要同步：画布卸载时落盘，不能在模式切走后继续挂着。
  const shown = appMode === 'canvas' || deferred.appMode === 'canvas' ? target : deferred

  useEffect(installWorkbenchNavigation, [])
  // 会话检查和懒加载期间闪屏继续盖着；工作台这一帧才淡出。
  useEffect(() => {
    signalBootReady()
    const properties = workspaceTimings()
    if (properties) trackEvent({ event: 'workspace_ready', properties })
  }, [])

  // 匿名设备没有同步；能力关不关由引擎自己判断。
  useEffect(() => (user ? startSyncEngine() : undefined), [user])
  // 登录态建立通用用户事件流（SSE），接收账单/会员核销等服务端实时推送。
  useEffect(() => (user ? startUserEvents(user.id) : undefined), [user])

  useEffect(() => {
    const searchParams = new URLSearchParams(window.location.search)
    // 渠道清单在进工作台前已经装好。再正规化一次，把启动早于清单的那份设置补上平台渠道，
    // 并丢掉本地存储里残留的自带密钥档案。
    setSettings({})

    if (hasUrlSettingParams(searchParams)) {
      clearUrlSettingParams(searchParams)

      const nextSearch = searchParams.toString()
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`
      window.history.replaceState(null, '', nextUrl)
    }

    void initStore().then(() => {
      if (user) return resumePendingSubmission()
    })
    initHashRoute()

    if (adoptedTaskCount > 0) {
      useStore
        .getState()
        .showToast(
          i18next.t('toast.historyAdopted', { ns: 'shell', count: adoptedTaskCount }),
          'success',
        )
    }
  }, [setSettings, adoptedTaskCount, user])

  useEffect(() => {
    const preventPageImageDrag = (e: DragEvent) => {
      if (dragTargetIsImage(e.target)) e.preventDefault()
    }

    // 松手落在落点外时浏览器会直接打开这张图，把整个工作台顶掉。
    const swallowStrayFileDrop = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
    }

    document.addEventListener('dragstart', preventPageImageDrag)
    document.addEventListener('dragover', swallowStrayFileDrop)
    document.addEventListener('drop', swallowStrayFileDrop)
    return () => {
      document.removeEventListener('dragstart', preventPageImageDrag)
      document.removeEventListener('dragover', swallowStrayFileDrop)
      document.removeEventListener('drop', swallowStrayFileDrop)
    }
  }, [])

  return <WorkbenchView appMode={shown.appMode} pathname={shown.pathname} />
}

/** memo 让推迟期间的那次紧急渲染跳过整棵旧页面。 */
const WorkbenchView = memo(function WorkbenchView({
  appMode,
  pathname,
}: {
  appMode: AppMode
  pathname: string
}) {
  const createTarget = useStore((s) => s.createTarget)
  const user = useAuth().user
  const { t } = useTranslation('shell')
  const homeBackdropRef = useRef<HTMLDivElement>(null)
  const homeChrome =
    appMode === 'image' &&
    !isPricingPath(pathname) &&
    !isTermsPath(pathname) &&
    !isPrivacyPath(pathname) &&
    !isCliDevicePath(pathname) &&
    !isChangelogPath(pathname) &&
    !isCliConnectPath(pathname)

  useLayoutEffect(() => {
    const root = document.documentElement
    if (homeChrome) root.dataset.home = 'true'
    else delete root.dataset.home
    return () => {
      delete root.dataset.home
    }
  }, [homeChrome])

  const route = (key: string, element: ReactNode) => (
    <RouteChunkBoundary
      key={key}
      title={t('route.loadFailed')}
      description={t('route.loadFailedDescription')}
      retryLabel={t('route.retry')}
    >
      <Suspense
        fallback={<RouteLoading label={t('route.loading')} retryLabel={t('route.retry')} />}
      >
        {element}
      </Suspense>
    </RouteChunkBoundary>
  )

  if (isPricingPath(pathname)) return route(pathname, <PricingPage />)
  // 独立页的代码只在打开对应地址时加载；Terms/Privacy 保持轻量静态页。
  if (isCliDevicePath(pathname)) return route(pathname, <CliDevicePage />)
  if (isTermsPath(pathname) || isPrivacyPath(pathname)) return <LegalPage />

  const pageViewKey = isChangelogPath(pathname) ? 'changelog' : appMode
  const page = isChangelogPath(pathname) ? (
    route(pathname, <ChangelogPage />)
  ) : appMode === 'explore' ? (
    route(`${pathname}:explore`, <ExplorePage />)
  ) : appMode === 'library' ? (
    route(`${pathname}:library`, <LibraryPage />)
  ) : appMode === 'tools' ? (
    route(`${pathname}:tools`, <ToolboxPage />)
  ) : (
    <>
      <main
        data-home-main
        data-drag-select-surface
        className="relative pb-24"
        onPointerMove={(event) => {
          if (event.pointerType !== 'mouse') return
          const backdrop = homeBackdropRef.current
          if (!backdrop) return
          const bounds = backdrop.getBoundingClientRect()
          if (event.clientY > bounds.bottom) {
            backdrop.removeAttribute('data-pointer-active')
            return
          }
          backdrop.style.setProperty('--pointer-x', `${event.clientX - bounds.left}px`)
          backdrop.style.setProperty('--pointer-y', `${event.clientY - bounds.top}px`)
          backdrop.dataset.pointerActive = 'true'
        }}
        onPointerLeave={() => homeBackdropRef.current?.removeAttribute('data-pointer-active')}
      >
        <div ref={homeBackdropRef} aria-hidden="true" className="studio-home-backdrop">
          <div className="studio-home-backdrop__glow studio-home-backdrop__glow--a" />
          <div className="studio-home-backdrop__glow studio-home-backdrop__glow--b" />
          <div className="studio-home-backdrop__glow studio-home-backdrop__glow--c" />
          <div className="studio-home-backdrop__grid" />
          <div className="studio-home-backdrop__hover" />
        </div>
        <div className="safe-area-x relative mx-auto max-w-6xl">
          <div className="studio-home-intro text-center">
            <h1 className="text-headline font-semibold leading-tight sm:text-display">
              {t('hero.title')}
            </h1>
            <p className="pt-3 text-sm text-muted-foreground">{t('hero.subtitle')}</p>
          </div>
          {/* 输入框是首屏的主角：跟着 hero 排在流里，不再吸底。 */}
          <div className="studio-home-create">
            <div className="pt-6 md:pt-4">
              <InputBar inline />
            </div>
          </div>
          {/* 对话创作页签：场景起手句在上，灵感 chip 下移保留。 */}
          {createTarget === 'chat' ? <SkillStarterGuide /> : null}
          <InspirationChips />
          {/* 对话和画布已在侧栏列出；首页只预览作品，再往下是灵感。 */}
          <GenerationHistory key={user?.id ?? 'anonymous'} userId={user?.id} hero />
          <HomeInspirationSection />
        </div>
      </main>
      <TaskBulkActions />
    </>
  )

  // 画布与 CLI 接入页直接挂在外壳里：各自的 Suspense 只盖住它们自己的区域，
  // 懒加载分片还没到时 Header、Sidebar 与各个弹窗照常显示，不会整个界面消失。
  return (
    <>
      <div className="app-chrome min-h-dvh bg-sidebar">
        <Header />
        <Sidebar />
        {isCliConnectPath(pathname) ? (
          <div
            className="app-inset-panel"
            style={{
              marginTop: 'calc(var(--mobile-topbar-height) + var(--app-inset))',
              marginRight: 'var(--app-inset)',
              marginBottom: 'calc(var(--mobile-nav-height, 0px) + var(--app-inset))',
              marginLeft: 'calc(var(--app-sidebar-width) + var(--app-inset))',
              minHeight:
                'calc(100dvh - var(--mobile-topbar-height) - var(--mobile-nav-height, 0px) - var(--app-inset) * 2)',
            }}
          >
            {route(pathname, <CliConnectPage />)}
          </div>
        ) : canvasOwnsMainPane(appMode, pathname) ? (
          route(`${pathname}:canvas`, <CanvasMode />)
        ) : (
          <div
            className="app-inset-panel"
            style={{
              marginTop: 'calc(var(--mobile-topbar-height) + var(--app-inset))',
              marginRight: 'var(--app-inset)',
              marginBottom: 'calc(var(--mobile-nav-height, 0px) + var(--app-inset))',
              marginLeft: 'calc(var(--app-sidebar-width) + var(--app-inset))',
              minHeight:
                'calc(100dvh - var(--mobile-topbar-height) - var(--mobile-nav-height, 0px) - var(--app-inset) * 2)',
            }}
          >
            <div key={pageViewKey} className="animate-view-in">
              {page}
            </div>
          </div>
        )}
      </div>
      <WorkspaceDialogs />
      <ConfirmDialog />
      <Toast />
      <AgentJobDoneNotice />
      <PwaInstallPrompt />
      <UpdateBanner />
      <AnnouncementHost />
      <ImageContextMenu />
    </>
  )
})

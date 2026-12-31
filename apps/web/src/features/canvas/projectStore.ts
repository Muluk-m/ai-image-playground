import {
  type CloudProjectSummary,
  PROJECT_NAME_MAX_LENGTH,
  type ProjectKind,
  type ProjectTotals,
} from '@image-playground/shared'
import { create } from 'zustand'
import { accountRequired, promptLogin } from '../../auth/loginPrompt'
import { i18next } from '../../i18n'
import { pathAppMode } from '../../lib/appPaths'
import {
  AGENT_CONVERSATION_KEY,
  accountScope,
  CANVAS_PROJECT_KEY,
  safeLocalStorage,
  scopedStorageName,
} from '../../lib/authScope'
import { reportRecoverableClientError } from '../../lib/errorReporting'
import type { CanvasDoc } from './lib/canvasDoc'
import { getLoadedImage } from './lib/imageCache'
import { adjustProjectTotals } from './lib/projectCatalog'
import {
  cloudProjectsEnabled,
  ensureCloudProjectConversation,
  getCloudProject,
  listCloudProjects,
  PROJECT_REQUEST_TIMEOUT_MS,
} from './lib/projectClient'
import { type CanvasProject, projectRepository, UNTITLED_PROJECT } from './lib/projectRepository'
import { projectActivated, readProjectRoute, resolveProjectRoute } from './lib/projectRoute'
import { canvasSceneKey } from './lib/workspaceKeys'

interface ProjectState {
  projects: CanvasProject[]
  activeId: string | null
  loaded: boolean
  error: string | null
  routeError: string | null
  cloudError: string | null
  cloudLoading: boolean
  /** 用户点「刷新项目」时 +1，没取到的封面据此重新加载；后台同步与加载更多不动它。 */
  coverRetryRound: number
  retryProjectCovers(): void
  cloudCursor: string | null
  /** 服务端数的项目总数（第一页带回）；页签上的数字照它，不照本机已经拉下来的那几页。 */
  cloudTotals: ProjectTotals | null
  cloudCatalog: Record<string, CloudProjectSummary>
  /** 每次有项目被删除时递增，用于通知因上限受阻的工作区自动重试同步。 */
  projectDeletedSeq: number
  refreshCloud(more?: boolean): Promise<void>
  load(): Promise<void>
  /** 画布类型建出来就定死；除了视频入口，其余新建都是图片画布。 */
  create(
    kind?: ProjectKind,
    experience?: 'chat' | 'canvas',
    sourceProjectId?: string,
  ): Promise<CanvasProject>
  activate(id: string, replaceRoute?: boolean): void
  resolve(id: string): Promise<CanvasProject>
  update(id: string, patch: Parameters<typeof projectRepository.update>[1]): Promise<void>
  /** 目录里这一项换成新的（没有就补进去），云端摘要只跟随名称，保留封面时间。 */
  updateListed(project: CanvasProject): void
  markDeleted(ids: readonly string[]): Promise<void>
  remove(id: string): Promise<void>
  /** 从没上过云端的项目第一次建就被项目数上限拒了：删掉本机那条，目录不列（BUG-54）。 */
  discardRejected(id: string): Promise<void>
  /** 被拒的那个再试一次之前，先把它落回本机。 */
  readmitRejected(id: string): Promise<void>
  recordScene(sceneKey: string, doc: CanvasDoc): Promise<void>
}

let loading: Promise<void> | undefined

/** 上次拿到的删除截止时间：下次第一页只要这之后删的，换设备没有它就全要一遍。 */
const DELETED_THROUGH_KEY = 'image-playground.projects_deleted_through'
function readDeletedThrough(): number | undefined {
  const value = Number(safeLocalStorage.getItem(scopedStorageName(DELETED_THROUGH_KEY)))
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}
const catalogFailures: { isCurrent: () => boolean; recovered: () => void }[] = []

/**
 * 深链接指向的云端项目在这台机器上取不到。原因是「这个部署有账号体系而访客还没登录」时，
 * 先把登录框叫起来——顺着分享链接进来的人要的是登录后接着看这个项目，
 * 而不是一句「本机没有这个项目」。其余原因照旧只报错。
 */
function cloudProjectUnavailable(): Error {
  if (accountRequired()) promptLogin('gated-action')
  return new Error('Project not available on this device')
}

function coverImage(doc: CanvasDoc): string | undefined {
  const element = [...doc.elements].reverse().find((one) => one.type === 'image')
  if (element?.type !== 'image') return
  const image = getLoadedImage(element.fileId, doc.files[element.fileId])
  if (!image) return
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 400 / Math.max(image.naturalWidth, image.naturalHeight))
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = canvas.getContext('2d')
  if (!context) return
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/webp', 0.7)
}

export const useCanvasProjectStore = create<ProjectState>((set, get) => ({
  projects: [],
  activeId: null,
  loaded: false,
  error: null,
  routeError: null,
  cloudError: null,
  cloudLoading: false,
  coverRetryRound: 0,
  retryProjectCovers() {
    set((state) => ({ coverRetryRound: state.coverRetryRound + 1 }))
  },
  cloudCursor: null,
  cloudTotals: null,
  cloudCatalog: {},
  projectDeletedSeq: 0,
  async refreshCloud(more = false) {
    if (!cloudProjectsEnabled() || get().cloudLoading) return
    const isCurrent = accountScope()
    set({ cloudLoading: true, cloudError: null })
    try {
      const cursor = more ? get().cloudCursor : null
      // 翻页时游标没了就是已经到底：不能退回去重拉第一页。
      if (more && !cursor) return
      const initial = get().projects
      const before = new Map(initial.map((project) => [project.id, project]))
      // 回收站恢复可能在请求或导入期间写入新摘要。落盘前和发布前都要核对。
      const superseded = (summary: CloudProjectSummary) => {
        const latest = get().cloudCatalog[summary.id]
        if (!latest) return false
        return latest.revision > summary.revision || latest.updatedAt > summary.updatedAt
      }
      const page = await listCloudProjects(
        cursor ? { cursor } : { deletedSince: readDeletedThrough() },
      )
      if (!isCurrent()) return
      await get().markDeleted(page.deletedIds ?? [])
      if (!isCurrent()) return
      if (page.deletedThrough !== undefined)
        safeLocalStorage.setItem(
          scopedStorageName(DELETED_THROUGH_KEY),
          String(page.deletedThrough),
        )
      // 逐项恢复，单个会话补绑失败不影响同页其他项目。成功项一次发布。
      const restored: { project: CanvasProject; summary: CloudProjectSummary }[] = []
      let failed = false
      for (const summary of page.projects) {
        if (superseded(summary)) continue
        if (get().projects !== initial) {
          const current = get().projects.find((item) => item.id === summary.id)
          if (current !== before.get(summary.id) && (!current || current.cloud?.deleted)) continue
        }
        try {
          restored.push({ project: await restoreCloudProject(summary), summary })
        } catch {
          failed = true
        }
        if (!isCurrent()) return
      }
      set((state) => {
        const projects = [...state.projects]
        const positions = new Map(projects.map((project, index) => [project.id, index]))
        const cloudCatalog = { ...state.cloudCatalog }
        for (const { project, summary } of restored) {
          if (superseded(summary)) continue
          const position = positions.get(project.id)
          const current = position === undefined ? undefined : projects[position]
          const previous = before.get(project.id)
          let name = project.name
          if (current !== previous) {
            if (!current || current.cloud?.deleted || current.quotaRejected) continue
            if (current.name !== previous?.name || current.cloud?.nameDirty) name = current.name
          } else if (position === undefined) projects.push(project)
          else if (!current?.quotaRejected) projects[position] = project
          // 本机保存或改名不能改变远端封面的时间，否则旧封面会盖住新封面。
          cloudCatalog[project.id] = name === summary.name ? summary : { ...summary, name }
        }
        return {
          projects,
          cloudCatalog,
          cloudCursor: failed ? cursor : page.nextCursor,
          cloudError: failed ? i18next.t('project.cloudListFailed', { ns: 'canvas' }) : null,
          ...(page.totals ? { cloudTotals: page.totals } : {}),
        }
      })
    } catch {
      if (isCurrent()) set({ cloudError: i18next.t('project.cloudListFailed', { ns: 'canvas' }) })
    } finally {
      if (isCurrent()) set({ cloudLoading: false })
    }
  },
  async load() {
    if (get().loaded) return
    if (loading) return loading
    const isCurrent = accountScope()
    let stage = 'read-local'
    loading = (async () => {
      try {
        let projects = await projectRepository.list()
        stage = 'migrate-legacy'
        for (const legacy of await projectRepository.legacyScenes()) {
          if (!projects.some((one) => one.sceneKey === legacy.sceneKey))
            projects.push(await projectRepository.create(UNTITLED_PROJECT, legacy))
        }
        set({ projects })
        const initialRoute = readProjectRoute()
        const cachedRouteId = initialRoute ? resolveProjectRoute(initialRoute, projects) : null
        const hasCachedRoute = projects.some(
          (one) => one.id === cachedRouteId && !one.cloud?.deleted,
        )
        // A known project can open from IndexedDB while the cloud catalog refreshes in the
        // background. Unknown links still need the catalog before their route can be resolved.
        if (!hasCachedRoute) {
          stage = 'refresh-cloud'
          await get().refreshCloud()
          projects = [...get().projects]
        }
        const remembered = safeLocalStorage.getItem(scopedStorageName(CANVAS_PROJECT_KEY))
        const conversationId = safeLocalStorage.getItem(scopedStorageName(AGENT_CONVERSATION_KEY))
        const route = readProjectRoute()
        const routeId = route ? resolveProjectRoute(route, projects) : null
        // The catalog is usable even when a deep link is missing, forbidden or offline.
        // Navigation resolves that project separately and owns its route error.
        if (routeId && !projects.some((one) => one.id === routeId)) {
          set({ projects, loaded: true, error: null, activeId: null })
          for (const failure of catalogFailures.splice(0))
            if (failure.isCurrent()) failure.recovered()
          return
        }
        const available = projects.filter((one) => !one.cloud?.deleted || one.id === routeId)
        // `/` 是首页，不是「上次那个项目」：既不恢复 remembered，也不接上次那条对话，
        // 挑一个干净的空工作区起手。已有的空项目优先复用，否则才新建——
        // 每次回首页都建一个会刷出一堆未命名项目。
        let active = route
          ? available.find((one) => one.id === routeId)
          : available.find((one) => !one.hasContent && !one.workspaceOpened && !one.conversationId)
        if (route) {
          active ??= available.find((one) => one.id === remembered)
          active ??= available.find(
            (one) => conversationId && one.conversationId === conversationId,
          )
          active ??= available.find((one) => one.sceneKey === canvasSceneKey(conversationId))
          active ??= available[0]
        }
        if (!active) {
          stage = 'create-local'
          // 首页那条不挂上次那段会话：挂上去就等于把它又拉回来了。场景键仍取未绑定会话的那把，
          // 首次发送前留下的草稿才认得出自己属于这个起手工作区。
          const bound = route ? conversationId : null
          active =
            cloudProjectsEnabled() && !bound
              ? await projectRepository.create(UNTITLED_PROJECT, undefined, true)
              : await projectRepository.create(UNTITLED_PROJECT, {
                  sceneKey: canvasSceneKey(bound),
                  conversationId: bound,
                })
          projects.push(active)
        }
        stage = 'activate'
        set({ projects, loaded: true, error: null })
        if (readProjectRoute() === route) get().activate(active.id, true)
        if (hasCachedRoute) void get().refreshCloud()
        for (const failure of catalogFailures.splice(0))
          if (failure.isCurrent()) failure.recovered()
      } catch (cause) {
        set({ loaded: false, error: i18next.t('project.loadFailed', { ns: 'canvas' }) })
        const error = Object.assign(new Error('Project catalog unavailable'), { cause })
        if (catalogFailures.length < 30)
          catalogFailures.push({
            isCurrent,
            recovered: reportRecoverableClientError(error, {
              operation: 'project.catalog',
              stage,
              online: navigator.onLine,
            }),
          })
        throw error
      } finally {
        loading = undefined
      }
    })()
    return loading
  },
  async create(
    kind = 'image' as ProjectKind,
    experience?: 'chat' | 'canvas',
    sourceProjectId?: string,
  ) {
    await get().load()
    const project = await projectRepository.create(
      UNTITLED_PROJECT,
      undefined,
      cloudProjectsEnabled(),
      true,
      kind,
      experience,
      sourceProjectId,
    )
    set((state) => ({ projects: [project, ...state.projects] }))
    get().activate(project.id)
    return project
  },
  async resolve(id) {
    await get().load()
    id = resolveProjectRoute(id, get().projects)
    const existing = get().projects.find((one) => one.id === id)
    if (existing) return existing
    if (!cloudProjectsEnabled()) throw cloudProjectUnavailable()
    const project = await restoreCloudProject(
      await getCloudProject(id, AbortSignal.timeout(PROJECT_REQUEST_TIMEOUT_MS)),
    )
    get().updateListed(project)
    return project
  },
  activate(id, replaceRoute = false) {
    const project = get().projects.find((one) => one.id === id)
    if (!project) return
    set({ activeId: id })
    projectActivated(id, replaceRoute)
    safeLocalStorage.setItem(scopedStorageName(CANVAS_PROJECT_KEY), id)
    if (project.conversationId)
      safeLocalStorage.setItem(scopedStorageName(AGENT_CONVERSATION_KEY), project.conversationId)
    else safeLocalStorage.removeItem(scopedStorageName(AGENT_CONVERSATION_KEY))
  },
  async update(id, patch) {
    const current = get().projects.find((one) => one.id === id)
    if (
      patch.name !== undefined &&
      (!patch.name.trim() || patch.name.length > PROJECT_NAME_MAX_LENGTH)
    )
      throw new Error('invalid_project_name')
    // 云端项目的名字也先落本机：改名不必等网络，`nameDirty` 保证它不被远端那份盖回去。
    // 推给云端那份是「当前项目」的事（activeProject.renameProject），目录只管落本机。
    const renaming = patch.name === undefined ? undefined : current?.cloud
    get().updateListed(
      await projectRepository.update(id, {
        ...patch,
        ...(renaming ? { cloud: { ...renaming, nameDirty: true } } : {}),
      }),
    )
  },
  updateListed(project) {
    set((state) => ({
      cloudTotals: state.cloudTotals
        ? adjustProjectTotals(
            state.cloudTotals,
            state.projects.find((one) => one.id === project.id),
            project,
          )
        : state.cloudTotals,
      projects: state.projects.some((one) => one.id === project.id)
        ? state.projects.map((one) =>
            // 被上限拒掉的那个只有 readmitRejected 能放回目录，别的回写不清这个标记。
            one.id !== project.id
              ? one
              : one.quotaRejected
                ? { ...project, quotaRejected: true }
                : project,
          )
        : [...state.projects, project],
      cloudCatalog: state.cloudCatalog[project.id]
        ? {
            ...state.cloudCatalog,
            [project.id]: {
              ...state.cloudCatalog[project.id],
              name: project.name,
            },
          }
        : state.cloudCatalog,
    }))
  },
  async markDeleted(ids) {
    const isCurrent = accountScope()
    let deletedAny = false
    for (const id of ids) {
      const project = get().projects.find((one) => one.id === id)
      if (project?.cloud && !project.cloud.deleted) {
        const updated = await projectRepository.update(id, {
          cloud: { ...project.cloud, deleted: true },
        })
        if (!isCurrent()) return
        get().updateListed(updated)
        deletedAny = true
      }
    }
    if (isCurrent())
      set((state) => {
        const hadCatalogEntry = ids.some((id) => id in state.cloudCatalog)
        return {
          cloudCatalog: Object.fromEntries(
            Object.entries(state.cloudCatalog).filter(([id]) => !ids.includes(id)),
          ),
          ...(deletedAny || hadCatalogEntry
            ? { projectDeletedSeq: state.projectDeletedSeq + 1 }
            : {}),
        }
      })
  },
  async remove(id) {
    const existing = get().projects.find((one) => one.id === id)
    if (existing?.cloud && existing.cloud.revision > 0)
      throw new Error('cloud_project_delete_unavailable')
    await projectRepository.remove(id)
    set((state) => ({
      projects: state.projects.filter((one) => one.id !== id),
      activeId: state.activeId === id ? null : state.activeId,
      projectDeletedSeq: state.projectDeletedSeq + 1,
    }))
  },
  async discardRejected(id) {
    const project = get().projects.find((one) => one.id === id)
    if (!project?.cloud || project.cloud.revision !== 0 || project.quotaRejected) return
    await projectRepository.remove(id)
    // 留在内存里：当前页还开着它，提示与「重新读取」都要认得它；目录与刷新后都看不到。
    set((state) => ({
      projects: state.projects.map((one) =>
        one.id === id ? { ...one, quotaRejected: true } : one,
      ),
    }))
    if (safeLocalStorage.getItem(scopedStorageName(CANVAS_PROJECT_KEY)) === id)
      safeLocalStorage.removeItem(scopedStorageName(CANVAS_PROJECT_KEY))
    // 地址也不能指着它：刷新时服务器没有这个项目，只会换来一页「找不到项目」。退回 `/`。
    const route = readProjectRoute()
    if (route && resolveProjectRoute(route, get().projects) === id)
      window.history.replaceState(null, '', `/${window.location.search}${window.location.hash}`)
  },
  async readmitRejected(id) {
    const project = get().projects.find((one) => one.id === id)
    if (!project?.quotaRejected) return
    const stored = await projectRepository.readd(project)
    set((state) => ({
      projects: state.projects.map((one) => (one.id === id ? stored : one)),
    }))
  },
  async recordScene(sceneKey, doc) {
    const project = get().projects.find((one) => one.sceneKey === sceneKey)
    if (!project) return
    let cover: string | undefined
    try {
      cover = coverImage(doc)
    } catch {
      /* 预览不可用不影响原场景保存。 */
    }
    await get().update(project.id, {
      updatedAt: Date.now(),
      hasContent: doc.elements.length > 0 || project.hasContent,
      ...(cover ? { cover } : {}),
    })
  },
}))

export function currentCanvasProject(): CanvasProject | undefined {
  const state = useCanvasProjectStore.getState()
  return state.projects.find((one) => one.id === state.activeId)
}

export async function restoreCloudProject(summary: CloudProjectSummary): Promise<CanvasProject> {
  const isCurrent = accountScope()
  const local = useCanvasProjectStore.getState().projects.find((one) => one.id === summary.id)
  if (summary.conversationId === null && local?.cloud && local.conversationId) {
    const { conversation } = await ensureCloudProjectConversation(summary.id, local.conversationId)
    if (!isCurrent()) throw new Error('account_changed')
    summary = { ...summary, conversationId: conversation.id }
  }
  return projectRepository.importCloud(summary)
}

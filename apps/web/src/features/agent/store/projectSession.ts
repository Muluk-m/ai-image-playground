import type { ProjectKind } from '@image-playground/shared'
import { i18next } from '../../../i18n'
import { accountScope, safeLocalStorage } from '../../../lib/authScope'
import { getRuntimeConfig } from '../../../lib/runtimeConfig'
import { useStore } from '../../../store'
import {
  currentCanvasWorkspace,
  importConversationProjects,
  selectCanvasWorkspace,
} from '../../canvas/lib/activeProject'
import { cloudProjectsEnabled, getCloudProject } from '../../canvas/lib/projectClient'
import { type CanvasProject, projectExperience } from '../../canvas/lib/projectRepository'
import { canvasSceneKey } from '../../canvas/lib/workspaceKeys'
import {
  currentCanvasProject,
  restoreCloudProject,
  useCanvasProjectStore,
} from '../../canvas/projectStore'
import { fetchConversations, removeConversation } from '../lib/agentClient'
import { agentDraft } from '../lib/drafts'
import type { createHistoryCacheWriter } from '../lib/historyCacheWriter'
import { releaseIdleAgentNodeRunOrigins } from '../lib/nodeRuns'
import {
  currentProjectDraft,
  type DeleteProjectPanel,
  deleteProject,
  deleteProjects,
  type ShowProjectPanel,
  saveCurrentProject,
  showProject,
} from '../lib/projectLifecycle'
import { conversationKey, sessionReset } from './helpers'
import type { AgentSessionRuntime } from './sessionRuntime'
import type { AgentGet, AgentSet, AgentState } from './types'

export interface AgentProjectSessionDeps {
  set: AgentSet
  get: AgentGet
  historyCache: ReturnType<typeof createHistoryCacheWriter>
  resetDelivery: AgentSessionRuntime['resetDelivery']
  openConversation: AgentSessionRuntime['openConversation']
  resumeOutgoing: AgentSessionRuntime['resumeOutgoing']
}

export type AgentProjectActions = Pick<
  AgentState,
  | 'load'
  | 'refreshConversations'
  | 'selectConversation'
  | 'deleteConversation'
  | 'startNewConversation'
  | 'retryHistory'
  | 'createProject'
  | 'selectProject'
  | 'deleteProject'
  | 'deleteProjects'
>

export function createAgentProjectSession(deps: AgentProjectSessionDeps) {
  const { set, get, historyCache, resetDelivery, openConversation, resumeOutgoing } = deps

  /**
   * 当前会话正跑着一轮。ADR-0005 决策「运行中禁止切换、新建或删除当前会话」在这一处成文：
   * 换走它、删掉它都要等这一轮结束。规则只管「轮」——生成早已是后台任务（ADR-0012），
   * 产物按项目交付，画布上还没落回来的那些由 `prepareCanvasRemoval` 单独拦。
   */
  const currentTurnRunning = () => get().turn === 'running'

  let conversationListRevision = 0
  let conversationListRequest = 0
  let cancelPendingConversationImport: (() => void) | undefined
  let changingProject = false
  const changeProject = async (action: () => Promise<boolean>) => {
    if (changingProject) return false
    changingProject = true
    try {
      return await action()
    } finally {
      changingProject = false
    }
  }
  /** 展示项目时属于面板自己的那几步；次序归 `projectLifecycle`。 */
  const showPanel: ShowProjectPanel = {
    resetDelivery: () => void resetDelivery(),
    reset: (project) => {
      set({
        ...sessionReset(project.conversationId),
        loaded: true,
        tab: 'chat',
        open: true,
      })
      releaseIdleAgentNodeRunOrigins()
      // 会话都还没建起来就断在半路的那几条：这里没有历史要等，直接补发。
      if (!project.conversationId) void resumeOutgoing(project.id)
    },
    open: (conversationId) => void openConversation(conversationId),
  }
  /** 当前项目是对话还是画布；没有当前项目时按默认入口「对话」。 */
  const currentExperience = (): 'chat' | 'canvas' => {
    const current = currentCanvasProject()
    return current ? projectExperience(current) : 'chat'
  }
  const createProject = async (
    reuseEmpty = true,
    kind: ProjectKind = 'image',
    experience: 'chat' | 'canvas' = 'chat',
    sourceProjectId?: string,
  ) => {
    const saved = await saveCurrentProject(get().conversationId)
    if (!saved.ok) throw new Error(saved.reason)
    const current = currentCanvasProject()
    const { draft, unsent } = currentProjectDraft(get().conversationId).getSnapshot()
    // 重复点击不制造空壳；有引用、草稿、画布或正在提交的内容都必须新建。
    if (
      reuseEmpty &&
      !sourceProjectId &&
      current &&
      // 被上限拒建的那个已经不在本机目录里，不能拿来复用。
      !current.quotaRejected &&
      (projectExperience(current) === experience ||
        (!current.workspaceOpened && current.cloud?.revision === 0)) &&
      !current.conversationId &&
      !current.hasContent &&
      !current.customName &&
      current.kind === kind &&
      get().turn !== 'running' &&
      !get().messages.length &&
      !currentCanvasWorkspace().doc.elements.length &&
      !draft.prompt.trim() &&
      !draft.references.length &&
      !unsent
    ) {
      await useCanvasProjectStore
        .getState()
        .update(current.id, { workspaceOpened: true, experience })
      const updated =
        useCanvasProjectStore.getState().projects.find((one) => one.id === current.id) ?? current
      showProject(updated, showPanel)
      return true
    }
    if (reuseEmpty && !sourceProjectId) {
      const reusable = useCanvasProjectStore
        .getState()
        .projects.find(
          (one) =>
            one.id !== current?.id &&
            !one.quotaRejected &&
            !one.cloud?.deleted &&
            (!one.cloud || one.cloud.revision === 0) &&
            !one.conversationId &&
            !one.hasContent &&
            !one.customName &&
            one.kind === kind &&
            projectExperience(one) === experience,
        )
      if (reusable) {
        const candidateDraft = agentDraft(null, reusable.id, false)
        await candidateDraft.ready
        const snapshot = candidateDraft.getSnapshot()
        if (
          !snapshot.draft.prompt.trim() &&
          !snapshot.draft.references.length &&
          !snapshot.unsent
        ) {
          await useCanvasProjectStore
            .getState()
            .update(reusable.id, { workspaceOpened: true, experience })
          const updated =
            useCanvasProjectStore.getState().projects.find((one) => one.id === reusable.id) ??
            reusable
          showProject(updated, showPanel)
          return true
        }
      }
    }
    const project = await useCanvasProjectStore.getState().create(kind, experience, sourceProjectId)
    showProject(project, showPanel)
    return true
  }

  /**
   * 项目已经在屏幕上了，再去把云端那份对一遍。
   *
   * 名字与 revision 换上去就行，画布不归这里管（它自己回源）。只有一种情况要重开面板：
   * 别的设备给这个项目换过会话绑定——那时本机开着的是一段已经不属于它的历史。
   * 取不回来不算失败：画布与草稿都在本机，用户照常能用，一句提示足够。
   */
  const refreshOpenedProject = async (
    project: CanvasProject,
    sameAccount: () => boolean,
    isCurrent: () => boolean,
  ) => {
    if (!project.cloud?.revision || !cloudProjectsEnabled() || navigator.onLine === false) return
    const settled = () =>
      isCurrent() && sameAccount() && useCanvasProjectStore.getState().activeId === project.id
    try {
      const remote = await getCloudProject(project.id, AbortSignal.timeout(10000))
      if (!settled()) return
      const refreshed = await restoreCloudProject(remote)
      if (!settled()) return
      useCanvasProjectStore.getState().updateListed(refreshed)
      if (refreshed.conversationId !== project.conversationId) showProject(refreshed, showPanel)
    } catch {
      if (settled())
        useStore.getState().showToast(i18next.t('project.openFailed', { ns: 'agent' }), 'error')
    }
  }
  /** 删除时属于面板的那两步，外加它此刻的两件事实。 */
  const deletePanel: DeleteProjectPanel = {
    get conversationId() {
      return get().conversationId
    },
    get running() {
      return currentTurnRunning()
    },
    // 顶上来的新项目沿用被删那个的入口：删掉画布项目不该把人送进对话页。
    replaceCurrent: async () => void (await createProject(false, 'image', currentExperience())),
    forgetConversation: (conversationId) =>
      set((state) => ({
        conversations: state.conversations.filter((one) => one.id !== conversationId),
      })),
  }

  const actions: AgentProjectActions = {
    async load() {
      if (get().loaded) return
      set({ loaded: true })
      const conversationId = safeLocalStorage.getItem(conversationKey())
      await Promise.all([
        get().refreshConversations(),
        ...(conversationId ? [openConversation(conversationId)] : []),
      ])
      // 还没有会话的项目不会走 `openConversation`，补发的入口在这里。
      const project = currentCanvasProject()
      if (project && !project.conversationId) await resumeOutgoing(project.id)
    },

    async refreshConversations() {
      cancelPendingConversationImport?.()
      cancelPendingConversationImport = undefined
      const revision = conversationListRevision
      const request = ++conversationListRequest
      const sameAccount = accountScope()
      const backend = getRuntimeConfig().bff.baseUrl
      try {
        const conversations = await fetchConversations()
        if (
          !sameAccount() ||
          getRuntimeConfig().bff.baseUrl !== backend ||
          changingProject ||
          revision !== conversationListRevision ||
          request !== conversationListRequest
        )
          return
        set({ conversations })
        if (useCanvasProjectStore.getState().loaded) {
          const isCurrentScope = accountScope()
          const canImport = () =>
            isCurrentScope() &&
            !changingProject &&
            revision === conversationListRevision &&
            request === conversationListRequest
          // Cached canvas routes become ready before their cloud catalog. Do not manufacture
          // legacy projects for conversations whose real project is still being imported.
          if (
            useCanvasProjectStore.getState().cloudLoading ||
            useCanvasProjectStore.getState().cloudError
          ) {
            let stop = () => {}
            const unsubscribe = useCanvasProjectStore.subscribe((projectState) => {
              if (!isCurrentScope()) {
                stop()
                return
              }
              if (projectState.cloudLoading || projectState.cloudError) return
              stop()
              if (canImport())
                void importConversationProjects(conversations, canImport).catch(() => {})
            })
            stop = () => {
              unsubscribe()
              if (cancelPendingConversationImport === stop)
                cancelPendingConversationImport = undefined
            }
            cancelPendingConversationImport = stop
            const latest = useCanvasProjectStore.getState()
            if (!latest.cloudLoading && !latest.cloudError) {
              stop()
              if (canImport())
                void importConversationProjects(conversations, canImport).catch(() => {})
            }
          } else {
            await importConversationProjects(conversations, canImport)
          }
        }
      } catch {
        // 列表读不回来不该拖垮面板，留着上一份。
      }
    },

    async selectConversation(conversationId) {
      if (currentTurnRunning()) return
      const project = useCanvasProjectStore
        .getState()
        .projects.find((one) => one.conversationId === conversationId)
      if (project) {
        await get().selectProject(project.id)
        return
      }
      safeLocalStorage.setItem(conversationKey(), conversationId)
      await openConversation(conversationId)
    },

    async deleteConversation(conversationId) {
      if (currentTurnRunning() && get().conversationId === conversationId) return
      try {
        await removeConversation(conversationId)
      } catch {
        return
      }
      set((state) => ({
        conversations: state.conversations.filter((one) => one.id !== conversationId),
      }))
      if (get().conversationId === conversationId) get().startNewConversation()
      await historyCache.forget(conversationId)
    },

    startNewConversation() {
      if (useCanvasProjectStore.getState().loaded) {
        void get().createProject(undefined, true, currentExperience())
        return
      }
      resetDelivery()
      selectCanvasWorkspace(canvasSceneKey(null))
      safeLocalStorage.removeItem(conversationKey())
      set(sessionReset(null))
      releaseIdleAgentNodeRunOrigins()
    },

    async retryHistory() {
      if (get().historyLoading) return
      const id = get().conversationId
      if (id) await openConversation(id)
      else {
        set({ loaded: false })
        await get().load()
      }
    },

    async createProject(kind, reuseEmpty = true, experience = 'chat', sourceProjectId) {
      return changeProject(async () => {
        try {
          return await createProject(reuseEmpty, kind, experience, sourceProjectId)
        } catch {
          useStore.getState().showToast(i18next.t('project.createFailed', { ns: 'agent' }), 'error')
          return false
        }
      })
    },

    async selectProject(projectId, isCurrent = () => true) {
      return changeProject(async () => {
        const sameAccount = accountScope()
        const project = useCanvasProjectStore
          .getState()
          .projects.find((one) => one.id === projectId)
        if (!project) return false
        if (!(await saveCurrentProject(get().conversationId)).ok) {
          useStore.getState().showToast(i18next.t('project.saveFailed', { ns: 'agent' }), 'error')
          return false
        }
        if (!isCurrent()) return false
        try {
          await useCanvasProjectStore.getState().update(project.id, { workspaceOpened: true })
        } catch {
          useStore.getState().showToast(i18next.t('project.openFailed', { ns: 'agent' }), 'error')
          return false
        }
        if (!isCurrent()) return false
        // 本机这份就足够开：画布自己回源（`openProject` 选中时的 `refreshCloud`），
        // 会话历史另有一条请求，面板有它自己的加载态。云端那份只用来纠正名字、revision
        // 与会话绑定——生产实测它要 1.5s，压在点击与画面之间就是纯粹的干等，
        // 所以放到后台，顺带让离线时也能打开项目。
        showProject(project, showPanel)
        void refreshOpenedProject(project, sameAccount, isCurrent)
        return true
      })
    },

    async deleteProject(projectId) {
      return changeProject(async () => {
        // 成对的两次自增作废在途的会话列表：删之前发出的那一份不能把项目重新导回来。
        conversationListRevision += 1
        try {
          const result = await deleteProject(projectId, deletePanel)
          if (result.ok) return true
          // 项目本来就不在了，没什么好说的；其余按「在忙」与「没删成」两句文案分。
          if (result.reason !== 'not_found')
            useStore
              .getState()
              .showToast(
                result.reason === 'busy'
                  ? i18next.t('project.deleteBusy', { ns: 'agent' })
                  : i18next.t('project.deleteFailed', { ns: 'agent' }),
                'error',
              )
          return false
        } finally {
          conversationListRevision += 1
        }
      })
    },

    async deleteProjects(projectIds) {
      if (changingProject) return { deletedIds: [], busyIds: [], failedIds: [...projectIds] }
      changingProject = true
      conversationListRevision += 1
      try {
        return await deleteProjects(projectIds, deletePanel)
      } finally {
        conversationListRevision += 1
        changingProject = false
      }
    },
  }

  return {
    isChangingProject: () => changingProject,
    actions,
  }
}

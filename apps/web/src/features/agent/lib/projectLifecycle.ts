import { PROJECT_BATCH_DELETE_MAX } from '@image-playground/shared'
import { accountScope } from '../../../lib/authScope'
import {
  currentCanvasWorkspace,
  forgetCanvasWorkspace,
  openProject,
  peekCanvasWorkspace,
  prepareCanvasRemoval,
  prepareOpenCanvasRemoval,
} from '../../canvas/lib/activeProject'
import {
  cloudProjectsEnabled,
  deleteCloudProject,
  deleteCloudProjectsBatch,
  ensureCloudProjectConversation,
  ProjectRequestError,
} from '../../canvas/lib/projectClient'
import { canvasSceneKey } from '../../canvas/lib/workspaceKeys'
import { currentCanvasProject, useCanvasProjectStore } from '../../canvas/projectStore'
import {
  AgentRequestError,
  createConversation,
  fetchMessages,
  removeConversation,
} from './agentClient'
import { conversationCache } from './conversationCache'
import { agentDraft, type DraftSession, removeProjectDraft } from './drafts'

/**
 * 当前项目此刻用的那份草稿。项目身份决定草稿归属，会话 id 只用来接住项目化之前
 * 留下的旧草稿，所以推导只有这一处，输入框与项目切换读的必须是同一个会话。
 */
export function currentProjectDraft(conversationId: string | null): DraftSession {
  const project = currentCanvasProject()
  return agentDraft(conversationId, project?.id, project?.sceneKey === canvasSceneKey(null))
}

export type SaveCurrentProjectResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'draft_save_failed' | 'save_failed' }

/**
 * 把当前项目未保存的输入与画布都落盘；任一半没落下就不算保存成功，调用方只看这一个结果。
 * 只停在 `CanvasWorkspace.flush()` 这一层：云同步由它代为触发，再往下探会出现两个主人。
 */
export async function saveCurrentProject(
  conversationId: string | null,
): Promise<SaveCurrentProjectResult> {
  // 先草稿后画布：草稿只写本机，画布的 flush() 会捎带触发云同步。
  const draft = currentProjectDraft(conversationId)
  await draft.ready
  // 草稿的 flush 不返回成败，写失败记在 snapshot 上。
  await draft.flush()
  if (draft.getSnapshot().error) return { ok: false, reason: 'draft_save_failed' }
  // 首页没有打开画布时，它的存档已在盘上；不要为保存去恢复上次的云端画布。
  const workspace = peekCanvasWorkspace()
  if (!workspace) return { ok: true }
  // 读失败的画布 flush() 一定是 false，等 ready 只是为了不抢在首次读取前写。
  await workspace.ready.catch(() => {})
  // 项目数到上限时被服务端拒建的那个空项目（BUG-54）从没存在过，读失败后编辑也一直拦着，
  // 没有任何东西要保存。把它当保存失败会让切换、新建、删除全部卡死在这一页。
  if (
    currentCanvasProject()?.quotaRejected &&
    workspace.getSnapshot().loadErrorCode === 'project_quota_exceeded'
  )
    return { ok: true }
  // 画布的 flush 反过来：不抛，直接返回成败。
  if (!(await workspace.flush())) return { ok: false, reason: 'save_failed' }
  return { ok: true }
}

/** 一个项目在界面上的最小身份：展示它要知道的就这两样。 */
export interface ShownProject {
  readonly id: string
  readonly conversationId: string | null
}

/** 展示项目时只有 store 走得了的那几步（zustand 状态与交付闭包）；顺序归本模块。 */
export interface ShowProjectPanel {
  /** 交付的当前代次是 store 里的闭包，作废它只有 store 做得到。 */
  resetDelivery(): void
  /** 必须是一次 `set`：任何一次渲染都不能看见「消息已清、会话还是旧的」这种中间态。 */
  reset(project: ShownProject): void
  open(conversationId: string): void
}

/**
 * 把这个项目摆到界面上：作废旧交付、认它当前项目、清面板、发布它的画布，最后读回会话。
 * 顺序不能动——清掉旧消息后再发布新画布，画布挂载的通知才不会把旧产物投到新项目里。
 */
export function showProject(project: ShownProject, panel: ShowProjectPanel): void {
  panel.resetDelivery()
  openProject(project.id, () => panel.reset(project))
  if (project.conversationId) panel.open(project.conversationId)
}

export type DeleteProjectResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly reason: 'not_found' | 'cloud_project' | 'busy' | 'save_failed' | 'failed'
    }

/** 删除时面板那一侧。前两样是面板此刻的事实，读它们与后面的判断之间没有 await。 */
export interface DeleteProjectPanel {
  /** 面板此刻跟着的会话：要保住的是它那份草稿。 */
  readonly conversationId: string | null
  /** 面板上有没有一轮在跑。 */
  readonly running: boolean
  /** 删掉当前项目之前先让新项目顶上：要清面板、发布新画布，只有 store 走得了这条。 */
  replaceCurrent(): Promise<void>
  /** 会话列表是面板状态，会话没了要由它摘掉。 */
  forgetConversation(conversationId: string | null): void
}

/** 删掉这个项目的草稿、项目记录与画布存档。 */
export async function deleteProject(
  projectId: string,
  panel: DeleteProjectPanel,
): Promise<DeleteProjectResult> {
  const projects = useCanvasProjectStore.getState()
  const project = projects.projects.find((one) => one.id === projectId)
  if (!project) return { ok: false, reason: 'not_found' }
  if (project.cloud && !cloudProjectsEnabled()) return { ok: false, reason: 'cloud_project' }
  const cached = project.conversationId ? conversationCache(project.conversationId) : null
  const isCurrent = accountScope()
  // 正在跑的那一轮还在往这张画布上落东西，连它一起删等于半路抽走目标
  //（ADR-0005 决策「运行中禁止切换、新建或删除当前会话」）。
  if (project.id === projects.activeId && panel.running) return { ok: false, reason: 'busy' }
  // 手头这份先保住：删除会把当前项目换掉，没落盘的输入与画布之后就找不回来了。
  if (!(await saveCurrentProject(panel.conversationId)).ok)
    return { ok: false, reason: 'save_failed' }
  try {
    // 画布那边只会抛，这里是把它翻成判别值的唯一一处；云端项目（含 revision === 0）只检查已打开工作区，避免删前误上云。
    if (project.cloud) await prepareOpenCanvasRemoval(project.sceneKey)
    else await prepareCanvasRemoval(project.sceneKey)
    if (project.cloud && project.cloud.revision > 0) {
      if (!isCurrent()) return { ok: false, reason: 'failed' }
      await deleteCloudProject(project.id)
      if (!isCurrent()) return { ok: false, reason: 'failed' }
      await useCanvasProjectStore.getState().markDeleted([project.id])
      if (!isCurrent()) return { ok: false, reason: 'failed' }
      if (project.id === useCanvasProjectStore.getState().activeId) await panel.replaceCurrent()
      if (!isCurrent()) return { ok: false, reason: 'failed' }
      forgetCanvasWorkspace(project.sceneKey)
      panel.forgetConversation(project.conversationId)
      await cached?.remove()
      return { ok: true }
    }
    if (project.conversationId && !(await removeIdleConversation(project.conversationId)))
      return { ok: false, reason: 'busy' }
    // 删的是当前项目就先让新项目顶上：界面一刻也不能没有当前项目。
    if (project.id === projects.activeId) await panel.replaceCurrent()
    await removeProjectDraft(projectId, project.conversationId)
    await projects.remove(projectId)
    forgetCanvasWorkspace(project.sceneKey)
    panel.forgetConversation(project.conversationId)
    await cached?.remove()
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: failureReason(error) }
  }
}

export interface BatchDeleteProjectsResult {
  readonly deletedIds: string[]
  readonly busyIds: string[]
  readonly failedIds: string[]
}

/** 批量删除多个项目：云端项目合为一次批量移入回收站请求，未落云端的项目只清理本机，跳过运行中的项目。 */
export async function deleteProjects(
  projectIds: readonly string[],
  panel: DeleteProjectPanel,
): Promise<BatchDeleteProjectsResult> {
  const uniqueIds = [...new Set(projectIds)]
  const deletedIds: string[] = []
  const busyIds: string[] = []
  const failedIds: string[] = []
  if (!uniqueIds.length) return { deletedIds, busyIds, failedIds }
  const isCurrent = accountScope()
  const store = useCanvasProjectStore.getState()
  const targets = uniqueIds.flatMap((id) => {
    const project = store.projects.find((one) => one.id === id)
    return project ? [project] : []
  })
  if (!targets.length) return { deletedIds, busyIds, failedIds }

  const activeId = store.activeId
  const deletingActive = targets.some((one) => one.id === activeId)
  if (!deletingActive && !(await saveCurrentProject(panel.conversationId)).ok) {
    return { deletedIds, busyIds, failedIds: targets.map((one) => one.id) }
  }

  const cloudReady: typeof targets = []
  const localReady: typeof targets = []
  for (const project of targets) {
    if (project.id === activeId && panel.running) {
      busyIds.push(project.id)
      continue
    }
    if (project.cloud && project.cloud.revision > 0) {
      if (!cloudProjectsEnabled()) {
        failedIds.push(project.id)
        continue
      }
      try {
        await prepareOpenCanvasRemoval(project.sceneKey)
        cloudReady.push(project)
      } catch (error) {
        if (failureReason(error) === 'busy') busyIds.push(project.id)
        else failedIds.push(project.id)
      }
    } else {
      try {
        if (project.cloud) await prepareOpenCanvasRemoval(project.sceneKey)
        else await prepareCanvasRemoval(project.sceneKey)
        localReady.push(project)
      } catch (error) {
        if (failureReason(error) === 'busy') busyIds.push(project.id)
        else failedIds.push(project.id)
      }
    }
  }

  let activeReplaced = false
  if (cloudReady.length) {
    const byId = new Map(cloudReady.map((one) => [one.id, one]))
    for (let i = 0; i < cloudReady.length; i += PROJECT_BATCH_DELETE_MAX) {
      const chunk = cloudReady.slice(i, i + PROJECT_BATCH_DELETE_MAX)
      if (!isCurrent()) {
        failedIds.push(...chunk.map((one) => one.id))
        break
      }
      try {
        const result = await deleteCloudProjectsBatch(chunk.map((one) => one.id))
        if (!isCurrent()) break
        const confirmed = [...result.deletedIds, ...result.notFoundIds]
        if (confirmed.length) await useCanvasProjectStore.getState().markDeleted(confirmed)
        if (!isCurrent()) break
        if (!activeReplaced && activeId && confirmed.includes(activeId)) {
          await panel.replaceCurrent()
          activeReplaced = true
        }
        if (!isCurrent()) break
        for (const id of confirmed) {
          const project = byId.get(id)
          if (!project) continue
          deletedIds.push(id)
          forgetCanvasWorkspace(project.sceneKey)
          panel.forgetConversation(project.conversationId)
          if (project.conversationId) await conversationCache(project.conversationId).remove()
        }
        busyIds.push(...result.busyIds)
      } catch {
        failedIds.push(...chunk.map((one) => one.id))
      }
    }
  }

  for (const project of localReady) {
    if (!isCurrent()) {
      failedIds.push(project.id)
      continue
    }
    try {
      if (project.conversationId && !(await removeIdleConversation(project.conversationId))) {
        busyIds.push(project.id)
        continue
      }
      // 先让新项目顶上再删除当前项目与销毁旧工作区，避免丢失当前入口类型或 flush 已销毁工作区。
      if (!activeReplaced && project.id === activeId) {
        await panel.replaceCurrent()
        activeReplaced = true
      }
      await removeProjectDraft(project.id, project.conversationId)
      await useCanvasProjectStore.getState().remove(project.id)
      forgetCanvasWorkspace(project.sceneKey)
      panel.forgetConversation(project.conversationId)
      if (project.conversationId) await conversationCache(project.conversationId).remove()
      deletedIds.push(project.id)
    } catch (error) {
      if (failureReason(error) === 'busy') busyIds.push(project.id)
      else failedIds.push(project.id)
    }
  }

  return { deletedIds, busyIds, failedIds }
}

/**
 * 删掉服务端那份会话；别的标签页还在这个会话上跑一轮时不删，返回 `false`。
 * 会话已经不在了正是我们要的结果，其余失败照旧抛出。
 */
async function removeIdleConversation(conversationId: string): Promise<boolean> {
  try {
    if ((await fetchMessages(conversationId, undefined, undefined, { limit: 1 })).activeTurn)
      return false
    await removeConversation(conversationId)
  } catch (error) {
    if (!(error instanceof AgentRequestError && error.status === 404)) throw error
  }
  return true
}

/** `prepareCanvasRemoval` 只用抛出报告失败，翻译它的字符串协议在这一处收口。 */
function failureReason(error: unknown): 'busy' | 'save_failed' | 'failed' {
  if (error instanceof ProjectRequestError && error.code === 'project_busy') return 'busy'
  const thrown = error instanceof Error ? error.message : ''
  if (thrown === 'busy') return 'busy'
  return thrown === 'save_failed' ? 'save_failed' : 'failed'
}

export async function createProjectConversation(): Promise<string> {
  const project = currentCanvasProject()
  if (!project?.cloud || !cloudProjectsEnabled()) return (await createConversation()).id
  const sameAccount = accountScope()
  const workspace = currentCanvasWorkspace()
  await workspace.ready
  if (!(await workspace.flush())) throw new Error('local_save_failed')
  await workspace.cloud?.sync()
  if (currentCanvasProject()?.id !== project.id || !sameAccount())
    throw new Error('project_changed')
  if (!currentCanvasProject()?.cloud?.revision) throw new Error('project_not_synced')
  const result = await ensureCloudProjectConversation(project.id)
  if (currentCanvasProject()?.id !== project.id || !sameAccount())
    throw new Error('project_changed')
  return result.conversation.id
}

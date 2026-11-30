import type { AgentTurnEvent } from '@image-playground/shared'
import { AGENT_IMAGE_MAX_N } from '@image-playground/shared'
import { accountScope } from '../../../lib/authScope'
import { notifyPrivateSubmissionSettled } from '../../../lib/privateOverlay'
import {
  autoNameProject,
  conversationSceneKey,
  openProject,
  selectCanvasWorkspace,
} from '../../canvas/lib/activeProject'
import { UNTITLED_PROJECT } from '../../canvas/lib/projectRepository'
import { currentCanvasProject, useCanvasProjectStore } from '../../canvas/projectStore'
import { type AgentConversationState, fetchMessages } from '../lib/agentClient'
import {
  type createArtifactDelivery,
  deliverable,
  type TurnArtifactDelivery,
} from '../lib/artifactDelivery'
import { type AgentJobSession, createAgentBackgroundJobs } from '../lib/backgroundJobs'
import { conversationCache } from '../lib/conversationCache'
import { createConversationOpener } from '../lib/conversationOpener'
import { agentDraft } from '../lib/drafts'
import type { createHistoryCacheWriter } from '../lib/historyCacheWriter'
import { reduceMessageQueue } from '../lib/messageQueue'
import { registerAgentNodeRunOrigin, releaseIdleAgentNodeRunOrigins } from '../lib/nodeRuns'
import { forgetOutgoing, type OutgoingMessage, outgoingMessages } from '../lib/outgoingJournal'
import {
  mergeLocalImageActions,
  panelMessage,
  panelStateFromHistory,
  reconcileToolCard,
} from '../lib/panelMessages'
import { promptAgentRecharge } from '../lib/toolFailure'
import { failPatch, reduceTurnEvent } from '../lib/turnEvents'
import { createTurnFollower } from '../lib/turnFollower'
import { applyTurnSessionEvent } from '../lib/turnSession'
import { firstMessageTitle, requestDiagnostic, sessionReset } from './helpers'
import type { AgentGet, AgentSet, AgentState } from './types'

export interface AgentSessionRuntimeDeps {
  set: AgentSet
  get: AgentGet
  historyCache: ReturnType<typeof createHistoryCacheWriter>
  delivery: ReturnType<typeof createArtifactDelivery>
  recoverReturnedMessages: (conversationId: string) => Promise<void>
}

export function createAgentSessionRuntime(deps: AgentSessionRuntimeDeps) {
  const { set, get, historyCache, delivery } = deps

  /** 后台任务经这几个口子读写面板；别的都在 `lib/backgroundJobs` 里面。 */
  const jobSession: AgentJobSession = {
    messages: () => get().messages,
    isCurrent: (conversationId) => get().conversationId === conversationId,
    isIdle: (conversationId) => get().conversationId === conversationId && get().turn !== 'running',
    replaceCard: (card) =>
      set((state) => ({
        messages: state.messages.map((message) => (message.id === card.id ? card : message)),
      })),
    appendCards: (cards) => set((state) => ({ messages: [...state.messages, ...cards] })),
    reportProgress: (messageId, progress) =>
      set((state) => ({ jobProgress: { ...state.jobProgress, [messageId]: progress } })),
    coverRefusal: (placeholderId, refusal) =>
      set((state) => ({ retryRefusals: { ...state.retryRefusals, [placeholderId]: refusal } })),
    adopt: async (conversationId, taken, options) => {
      if (options?.join) {
        await joinQueuedTurn(
          conversationId,
          taken,
          options.join,
          options.origin === true,
          options.originTurn,
        )
        return
      }
      adoptSnapshot(conversationId, taken)
      if (options?.originTurn) claimStageRunOrigins(conversationId, options.originTurn)
    },
  }
  const jobs = createAgentBackgroundJobs({ delivery, session: jobSession })

  /** 运行权附带的回调：这批运行的结局交上之后，接住智能体被唤醒的那一轮。 */
  function stageRunOrigin(conversationId: string) {
    return {
      onReported: (authorizationId: string) =>
        get().followStageRunWake(conversationId, authorizationId),
    }
  }

  /**
   * 本标签页的运行回报唤醒的那一轮在接上之前就跑完了：它登记、仍待确认的阶段授权照样归本标签页，
   * 与实时接上时一样开跑或等确认。只看这一轮的卡，不碰历史里别的轮。
   */
  function claimStageRunOrigins(conversationId: string, turnId: string) {
    if (get().conversationId !== conversationId) return
    for (const message of get().messages)
      if (
        message.kind === 'tool' &&
        message.turnId === turnId &&
        message.canvasRun?.authorizationId &&
        message.canvasRun.status === 'pending'
      )
        registerAgentNodeRunOrigin(message.id, stageRunOrigin(conversationId), message.canvasRun)
  }

  /**
   * 交付换代（切会话、新建会话、停止撞上 404 后按历史重来）：移交给后台任务的把手全部作废，
   * 本轮的交付也换一代。之后再结算的任务按当时的画布现开把手，不会拿着旧一代的来源落成
   * 「画布已离开」。
   */
  const resetDelivery = () => {
    jobs.reset()
    return delivery.reset()
  }

  /**
   * 先把事件归约进队列与面板，再做交付副作用。轮事件的状态变化（面板、计时、哪一轮在跑、
   * 回 idle 还是判失败）见 `lib/turnEvents` 的 `reduceTurnEvent`，这里只做队列归约与交付。
   */
  const apply = (
    event: AgentTurnEvent,
    pendingUserText: string | null,
    turnId: string,
    turnDelivery: TurnArtifactDelivery,
    conversationId: string,
    sent: boolean,
  ) => {
    if (turnDelivery.isCurrent()) {
      const queue = reduceMessageQueue(get().queue, event)
      if (queue !== get().queue) set({ queue: [...queue] })
    }
    if (turnDelivery.isCurrent())
      set((state) => reduceTurnEvent(state, event, { turnId, pendingUserText, conversationId }))
    // 扣费在轮与工具各自收尾时发生，顶栏余额属于用户而不属于某个项目：切了项目之后
    // 迟到的结算也要刷新，所以放在 `isCurrent()` 之外。没有私有 overlay 时是空操作。
    if (event.type === 'turnEnd' || event.type === 'toolEnd') notifyPrivateSubmissionSettled()
    // 工具一起跑画布就占好位、镜头跟过去；产物到了落进这些位，没跑成就在原地标错。
    if (event.type === 'toolStart' && event.outputCount) {
      turnDelivery.reserve(event.messageId, {
        // 数量来自服务端；按协议上限收口，坏值不会在画布上铺出一片空框。
        count: Math.min(AGENT_IMAGE_MAX_N, event.outputCount),
        media: event.toolName === 'generateVideo' ? 'video' : 'image',
        title: event.title,
        conversationId,
        ...(event.anchorObjectId ? { anchorObjectId: event.anchorObjectId } : {}),
      })
    }
    if (event.type === 'toolEnd') {
      // 交付拿的是与面板上同一张卡：投递前后不会出现第二种产物清单。
      const card = panelMessage(event.messageId, turnId, 'assistant', [
        { ...event, type: 'toolResult' },
      ])
      // Origin rights are memory-only. History, reconnects and other devices never auto-start.
      // 本标签页自己发出的轮，以及本标签页开跑的那批运行回报唤醒、由本标签页接上的那一轮，才带运行权。
      if (sent && card.kind === 'tool' && card.canvasRun)
        registerAgentNodeRunOrigin(card.id, stageRunOrigin(conversationId), card.canvasRun)
      if (card.kind !== 'tool') turnDelivery.discard(event.messageId)
      // 后台任务：占的位不随这一轮收掉，交给任务，等它结束再落。
      else if (event.status === 'submitted')
        jobs.track(conversationId, card, { kind: 'handOff', turn: turnDelivery })
      else if (event.status === 'failed') {
        turnDelivery.failed(event.messageId, event.message, card.errorCode)
        promptAgentRecharge(card.errorCode)
      } else if (deliverable(card)) turnDelivery.enqueue(card)
      else turnDelivery.discard(event.messageId)
    }
  }

  const fail = (message?: string, thrown?: unknown) =>
    set((state) => failPatch(state, message, requestDiagnostic(thrown, state.conversationId)))

  const follower = createTurnFollower({
    get,
    // 跟轮只写它读到的那几个字段；数组在 store 里本来就按不可变方式整体替换。
    set: (patch) =>
      set(
        typeof patch === 'function'
          ? (state) => patch(state) as Partial<AgentState>
          : (patch as Partial<AgentState>),
      ),
    apply,
    fail,
    adoptSnapshot: (conversationId, taken, options) =>
      adoptSnapshot(conversationId, taken, options),
    openConversation: (conversationId, turnId) => openConversation(conversationId, turnId),
    claimStageRunOrigins,
    beginTurn: () => delivery.beginTurn(),
  })
  const { follow, joinQueuedTurn, recoverSubmissionReceipt } = follower

  /**
   * 换上这份快照，面板与后台任务一起接管。
   *
   * 已经确认提交的那次生成只往前走（`reconcileToolCard`）：慢一步的历史里它还是草稿，盖回去
   * 就再没人等这个后台任务；交付状态是本机的，跟着面板上那张走。排队列表以快照为准。
   * 快照里已经结算的后台任务当场交付，还没结束的接着等——轮询只认没结束的卡，这一步不做，
   * 交出去的占位会一直转圈。
   *
   * `join` 是要挂上的那一轮；`keepPending` 留住本机那条还没上轮的用户气泡（新建会话读云端
   * 历史时用），其余情况下服务端那份就是全部。
   */
  const adoptSnapshot = (
    conversationId: string,
    taken: AgentConversationState,
    options: { readonly join?: string; readonly keepPending?: boolean } = {},
  ) => {
    // Cached cards are only a preview; their old confirmation/delivery state cannot override the server.
    const shown = new Map(
      (get().historyCached ? [] : get().messages).map((message) => [message.id, message]),
    )
    const history = panelStateFromHistory(taken)
    const pending = options.keepPending
      ? get().messages.filter((message) => message.kind === 'text' && message.pending)
      : []
    set({
      ...history,
      messages: mergeLocalImageActions(
        [
          ...history.messages.map((message) => reconcileToolCard(shown.get(message.id), message)),
          ...pending,
        ],
        get().messages,
      ),
      queue: [...(taken.queue ?? [])],
      ...(options.join
        ? {
            ...applyTurnSessionEvent(get(), 'start'),
            error: null,
            errorDiagnostic: null,
            activeTurn: { turnId: options.join },
          }
        : {}),
    })
    const project = currentCanvasProject()
    if (project?.conversationId === conversationId && project.name === UNTITLED_PROJECT) {
      const first = history.messages.find(
        (message) => message.kind === 'text' && message.role === 'user',
      )
      if (first?.kind === 'text') {
        const title = firstMessageTitle(first.text)
        if (title) void autoNameProject(project.id, title).catch(() => {})
      }
    }
    void delivery.restore(get().messages)
    jobs.resume(conversationId, get().messages)
  }

  const openConversation = createConversationOpener({
    get,
    set,
    sessionReset,
    resetDelivery,
    fetchMessages: (conversationId) => fetchMessages(conversationId),
    bindCache: (conversationId) => historyCache.bind(conversationCache(conversationId)),
    forgetCache: (conversationId) => historyCache.forget(conversationId),
    releaseRunOrigins: () => releaseIdleAgentNodeRunOrigins(),
    selectWorkspace: (conversationId) =>
      selectCanvasWorkspace(conversationSceneKey(conversationId)),
    adoptSnapshot: (conversationId, taken) => adoptSnapshot(conversationId, taken),
    recoverReturnedMessages: (conversationId) => deps.recoverReturnedMessages(conversationId),
    resumeOutgoing: (projectId) => void resumeOutgoing(projectId),
    followActive: (conversationId, source) =>
      follow(conversationId, source, null, delivery.beginTurn()),
    fail: (message) => fail(message),
    startNewConversation: () => get().startNewConversation(),
    project: {
      current: () => currentCanvasProject(),
      detach: async (projectId) => {
        await useCanvasProjectStore.getState().update(projectId, { conversationId: null })
      },
      open: (projectId) => openProject(projectId),
    },
  })

  /**
   * 服务端历史里已经有这一句了。文本与带图张数都对得上就算同一条：本机那份是交出去
   * 之后、确认之前留下的备份，服务端收下了就不必再留。
   */
  const deliveredAlready = (message: OutgoingMessage) =>
    get().messages.some(
      (one) =>
        one.kind === 'text' &&
        one.role === 'user' &&
        !one.pending &&
        one.text === message.text &&
        (one.references?.length ?? 0) === message.references.length,
    )

  const resuming = new Set<string>()
  /**
   * 交出去却没等到服务端应答的那几条（发送途中刷新、断网）：本机存着，回来时原样重发。
   * 带的是原来那个 `clientMessageId`，服务端按它认出是同一条——真收下过就不会排第二次。
   */
  const resumeOutgoing = async (projectId: string) => {
    if (resuming.has(projectId)) return
    resuming.add(projectId)
    const sameAccount = accountScope()
    try {
      for (const message of await outgoingMessages(projectId)) {
        // 项目换了就停：这几条属于刚才那个项目，发到别处去就串了。
        if (!sameAccount() || currentCanvasProject()?.id !== projectId) return
        // A crash can leave both staged draft and journal; the journal now owns this command.
        const draft = agentDraft(message.conversationId, projectId)
        await draft.ready
        if (!sameAccount()) return
        if (!(await draft.acceptSubmission(message.id))) return
        if (!sameAccount() || currentCanvasProject()?.id !== projectId) return
        if (deliveredAlready(message)) {
          await forgetOutgoing(projectId, message.id)
          continue
        }
        // 这个会话正跑着一轮：跑的可能就是它。等这一轮收尾后的下一次打开再说，
        // 本机这份留着，丢不了。
        if (get().turn === 'running') return
        await get().send(
          message.text,
          message.references,
          undefined,
          message.mode,
          message.id,
          {
            canvas: message.canvas,
            params: message.params,
            canvasReferenceIds: message.canvasReferenceIds,
            clarificationAnswer: message.clarificationAnswer,
          },
          message.modelOverride,
        )
      }
    } finally {
      resuming.delete(projectId)
    }
  }

  return {
    jobs,
    resetDelivery,
    fail,
    follower,
    follow,
    recoverSubmissionReceipt,
    adoptSnapshot,
    openConversation,
    resumeOutgoing,
  }
}

export type AgentSessionRuntime = ReturnType<typeof createAgentSessionRuntime>

import { create } from 'zustand'
import { safeLocalStorage } from '../../lib/authScope'
import { useStore } from '../../store'
import { useCanvasProjectStore } from '../canvas/projectStore'
import { clampPanelWidth } from './agentStyles'
import { createArtifactDelivery } from './lib/artifactDelivery'
import { readAutoSubmitPreference } from './lib/autoSubmitPreference'
import { onAgentCanvasSinkChange } from './lib/canvasSink'
import { browserConversationPrefetch } from './lib/conversationPrefetch'
import { type DraftSubmissionDispatch, submitDraft } from './lib/draftSubmission'
import { createHistoryCacheWriter } from './lib/historyCacheWriter'
import {
  configureAgentJobActivity,
  markAgentConversationSeen,
  reportAgentPanel,
} from './lib/jobActivity'
import { IDLE_TURN_FIELDS } from './lib/turnSession'
import { createAgentGenerationActions } from './store/generationActions'
import {
  AUTO_SUBMIT_KEY,
  MODEL_AUTO_KEY,
  PANEL_WIDTH_KEY,
  readModelAuto,
  readPanelWidth,
  readThinkingDepth,
  takeUnsentRetry,
  THINKING_DEPTH_KEY,
} from './store/helpers'
import { createAgentProjectSession } from './store/projectSession'
import { createAgentSessionRuntime } from './store/sessionRuntime'
import { createAgentTurnActions } from './store/turnActions'
import type { AgentState } from './store/types'

export { setAgentTitleRewriteDelayForTesting, unsentRetryAvailable } from './store/helpers'
export type { AgentPromptConfirmResult, AgentState } from './store/types'

export function retryUnsent(): void {
  const run = takeUnsentRetry(useAgentStore.getState().error)
  if (run) void run()
}

export const useAgentStore = create<AgentState>((set, get, store) => {
  let prefetch: ReturnType<typeof browserConversationPrefetch> | undefined
  store.subscribe((state, previous) => {
    if (prefetch && !prefetch.isCurrent()) {
      prefetch.dispose()
      prefetch = undefined
    }
    if (state.conversations !== previous.conversations && state.conversations.length && !prefetch)
      prefetch = browserConversationPrefetch()
    prefetch?.update(
      state.conversations,
      state.historyLoading || state.turn === 'running',
      state.conversationId,
    )
  })
  // 对话外也要知道生成出完了（BUG-16）：开着的对话每次变化报给 jobActivity，切走时还没出完的交给它。
  configureAgentJobActivity({
    viewing: (conversationId) =>
      useStore.getState().appMode === 'canvas' &&
      store.getState().conversationId === conversationId &&
      (typeof document === 'undefined' || document.visibilityState !== 'hidden'),
    refreshCovers: () => {
      // 目录正在拉（启动/手动刷新）时 refreshCloud 会直接跳过：等这次拉完再补一次，免得封面没换上。
      const projects = useCanvasProjectStore
      if (!projects.getState().cloudLoading) {
        void projects.getState().refreshCloud()
        return
      }
      const stop = projects.subscribe((state) => {
        if (state.cloudLoading) return
        stop()
        void projects.getState().refreshCloud()
      })
      // 订阅前那次拉取可能已经结束：再看一眼，免得补刷永远等不到。
      if (!projects.getState().cloudLoading) {
        stop()
        void projects.getState().refreshCloud()
      }
    },
  })
  store.subscribe((state, previous) => {
    if (state.conversationId !== previous.conversationId || state.messages !== previous.messages)
      reportAgentPanel(state.conversationId, state.messages, previous)
  })
  const seeCurrent = () => {
    const conversationId = store.getState().conversationId
    if (
      conversationId &&
      useStore.getState().appMode === 'canvas' &&
      (typeof document === 'undefined' || document.visibilityState !== 'hidden')
    )
      markAgentConversationSeen(conversationId)
  }
  useStore.subscribe((state, previous) => {
    if (state.appMode !== previous.appMode) seeCurrent()
  })
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', seeCurrent)
  const historyCache = createHistoryCacheWriter()
  store.subscribe(historyCache.observe)
  globalThis.addEventListener?.('pagehide', historyCache.flush)
  const delivery = createArtifactDelivery((messageId, status) =>
    set((state) => ({
      messages: state.messages.map((message) =>
        message.kind === 'tool' && message.id === messageId
          ? { ...message, delivery: status }
          : message,
      ),
    })),
  )
  // 画布挂回来（切回创作模式、画布重挂）就把它不在时错过的产物补落上去。
  onAgentCanvasSinkChange((sink) => {
    if (sink && !get().historyCached) void delivery.redeliverUnavailable(get().messages)
  })

  let recoverReturnedMessages: (conversationId: string) => Promise<boolean> = async () => false
  const sessionRuntime = createAgentSessionRuntime({
    set,
    get,
    historyCache,
    delivery,
    recoverReturnedMessages: (conversationId) => recoverReturnedMessages(conversationId),
  })
  const projectSession = createAgentProjectSession({
    set,
    get,
    historyCache,
    resetDelivery: sessionRuntime.resetDelivery,
    openConversation: sessionRuntime.openConversation,
    resumeOutgoing: sessionRuntime.resumeOutgoing,
  })
  const turnActions = createAgentTurnActions({
    set,
    get,
    store,
    delivery,
    jobs: sessionRuntime.jobs,
    follower: sessionRuntime.follower,
    follow: sessionRuntime.follow,
    recoverSubmissionReceipt: sessionRuntime.recoverSubmissionReceipt,
    adoptSnapshot: sessionRuntime.adoptSnapshot,
    openConversation: sessionRuntime.openConversation,
    resetDelivery: sessionRuntime.resetDelivery,
    fail: sessionRuntime.fail,
    isChangingProject: projectSession.isChangingProject,
  })
  recoverReturnedMessages = turnActions.recoverReturnedMessages
  const generationActions = createAgentGenerationActions({
    set,
    get,
    delivery,
    jobs: sessionRuntime.jobs,
  })
  const { jobs } = sessionRuntime

  const initial: Omit<AgentState, 'send' | 'submitDraft'> & { send: DraftSubmissionDispatch } = {
    open: true,
    tab: 'chat',
    conversationId: null,
    conversations: [],
    messages: [],
    turns: {},
    queue: [],
    ...IDLE_TURN_FIELDS,
    activeTurn: null,
    error: null,
    errorDiagnostic: null,
    loaded: false,
    historyCached: false,
    historyLoading: false,
    historyFailed: false,
    returnedMessagesPending: false,
    returnedMessagesError: null,
    panelWidth: readPanelWidth(),
    jobProgress: {},
    toolStartedAt: {},
    retryRefusals: {},
    promptDrafts: {},
    mode: 'image',
    setMode: (mode) => {
      if (get().mode !== mode) set({ mode })
    },
    thinkingDepth: readThinkingDepth(),
    setThinkingDepth: (thinkingDepth) => {
      safeLocalStorage.setItem(THINKING_DEPTH_KEY, thinkingDepth)
      set({ thinkingDepth })
    },
    autoSubmit: readAutoSubmitPreference(safeLocalStorage.getItem(AUTO_SUBMIT_KEY)),
    setAutoSubmit: (autoSubmit) => {
      safeLocalStorage.setItem(AUTO_SUBMIT_KEY, autoSubmit ? '1' : '0')
      set({ autoSubmit })
    },
    modelAuto: readModelAuto(),
    setModelAuto: (modelAuto) => {
      safeLocalStorage.setItem(MODEL_AUTO_KEY, modelAuto ? '1' : '0')
      set({ modelAuto })
    },

    followBatchWake(conversationId, batchId, version) {
      if (get().historyCached || get().historyLoading || get().historyFailed) return
      jobs.followBatch(conversationId, batchId, version)
    },
    followStageRunWake(conversationId, authorizationId) {
      if (get().historyCached || get().historyLoading || get().historyFailed) return
      jobs.followStageRun(conversationId, authorizationId)
    },
    setOpen: (open) => set({ open }),
    setTab: (tab) => set({ tab }),
    setPanelWidth: (width) => {
      const next = clampPanelWidth(width)
      safeLocalStorage.setItem(PANEL_WIDTH_KEY, String(next))
      set({ panelWidth: next })
    },
    ...projectSession.actions,
    ...turnActions.actions,
    ...generationActions,
  }
  return {
    ...initial,
    send: (text, references, onAccepted, mode, clientMessageId, replay, modelOverride, onUnsent) =>
      initial.send(
        text,
        references,
        onAccepted,
        mode,
        clientMessageId,
        replay,
        modelOverride,
        onUnsent,
      ),
    submitDraft: (input) => submitDraft(input, initial.send),
  }
})

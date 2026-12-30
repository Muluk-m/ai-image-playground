import type { AgentActiveTurnView, AgentMode } from '@image-playground/shared'
import { AGENT_QUEUE_MAX_PENDING, agentImageCount } from '@image-playground/shared'
import { requireAccount } from '../../../auth/loginPrompt'
import { i18next } from '../../../i18n'
import { clientProfileToApiProfile, getActiveApiProfile } from '../../../lib/apiProfiles'
import { accountScope, safeLocalStorage } from '../../../lib/authScope'
import { refreshChannels } from '../../../lib/channels/bootstrapChannels'
import { isClientCapabilityEnabled } from '../../../lib/clientCapabilities'
import { reportClientError } from '../../../lib/errorReporting'
import { notifyPrivateSubmissionSettled } from '../../../lib/privateOverlay'
import { useStore } from '../../../store'
import { autoNameProject, bindNewCanvasWorkspace } from '../../canvas/lib/activeProject'
import { cloudProjectsEnabled, ProjectRequestError } from '../../canvas/lib/projectClient'
import { UNTITLED_PROJECT } from '../../canvas/lib/projectRepository'
import { currentCanvasProject, useCanvasProjectStore } from '../../canvas/projectStore'
import { productionTurnContext } from '../../production/lib/productionContext'
import { useVideoStore } from '../../video/store'
import { abortRecoveries, type PendingAbortRecovery } from '../lib/abortRecovery'
import {
  type AgentConversationState,
  AgentRequestError,
  abortTurn,
  fetchMessages,
  interjectQueuedMessage,
  interjectTurn,
  type StartTurnOutcome,
  startTurn,
  withdrawQueuedMessage,
  withdrawSubmission,
} from '../lib/agentClient'
import type { createArtifactDelivery, TurnArtifactDelivery } from '../lib/artifactDelivery'
import type { DraftSubmissionDispatch } from '../lib/draftSubmission'
import { agentDraft, bindNewAgentDraft, DraftSession } from '../lib/drafts'
import { addQueuedMessage, removeQueuedMessage } from '../lib/messageQueue'
import { createOutgoingSubmission } from '../lib/outgoingSubmission'
import { answerableClarificationId, panelMessage } from '../lib/panelMessages'
import { createProjectConversation, currentProjectDraft } from '../lib/projectLifecycle'
import { describeSendFailure } from '../lib/sendFailure'
import { toAgentTurnParams } from '../lib/turnParams'
import { applyTurnSessionEvent } from '../lib/turnSession'
import { captureTurnSubmission, type TurnSubmissionSnapshot } from '../lib/turnSubmission'
import type { ReturnedMessagesErrorCode } from '../types'
import {
  ABORT_SETTLE_GRACE_MS,
  conversationKey,
  firstMessageTitle,
  getTitleRewriteMs,
  nextPendingMessageId,
  REFERENCES_NOT_UPLOADED,
  ReturnedMessagesPersistenceError,
  requestDiagnostic,
  returnedMessagesErrorText,
  STOP_ATTEMPTS,
  setUnsentRetry,
  TURN_RATE_LIMITED,
} from './helpers'
import type { AgentSessionRuntime } from './sessionRuntime'
import type { AgentGet, AgentSet, AgentState, AgentStoreApi } from './types'

export interface AgentTurnActionsDeps {
  set: AgentSet
  get: AgentGet
  store: AgentStoreApi
  delivery: ReturnType<typeof createArtifactDelivery>
  jobs: AgentSessionRuntime['jobs']
  follower: AgentSessionRuntime['follower']
  follow: AgentSessionRuntime['follow']
  recoverSubmissionReceipt: AgentSessionRuntime['recoverSubmissionReceipt']
  adoptSnapshot: AgentSessionRuntime['adoptSnapshot']
  openConversation: AgentSessionRuntime['openConversation']
  resetDelivery: AgentSessionRuntime['resetDelivery']
  fail: AgentSessionRuntime['fail']
  isChangingProject: () => boolean
}

export type AgentTurnActionSet = Pick<
  AgentState,
  'sendThroughAgent' | 'abort' | 'retryReturnedMessages' | 'withdrawQueued' | 'interjectQueued'
> & { send: DraftSubmissionDispatch }

export function createAgentTurnActions(deps: AgentTurnActionsDeps) {
  const {
    set,
    get,
    store,
    delivery,
    jobs,
    follower,
    follow,
    recoverSubmissionReceipt,
    adoptSnapshot,
    openConversation,
    resetDelivery,
    fail,
    isChangingProject,
  } = deps

  /** `sendThroughAgent` 起轮期间为真：这一轮不按「图片生成」直出。 */
  let agentOnlyTurn = false

  /**
   * 停止请求没拿到响应（超时、断网）时重发同一个请求：服务端那一刻可能已经撤下了排队消息，
   * 只在响应里交还，重发拿得回同一批。服务端明确答复的错误（例如 404）不重发。
   */
  const abortWithRetry = async (conversationId: string, turnId: string, current = () => true) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        if (!current()) throw new Error('stop_recovery_scope_changed')
        return await abortTurn(conversationId, turnId)
      } catch (error) {
        if (error instanceof AgentRequestError || attempt >= STOP_ATTEMPTS) throw error
      }
    }
  }

  // 发送请求尚未返回轮标识时，也必须记住用户的中止意图。
  let pendingStart: {
    cancelled: boolean
    delivery: TurnArtifactDelivery
    settled: Promise<void>
    stop?: () => Promise<void>
  } | null = null
  /** 还没落定的那次中止。界面已经放行，新的一轮在起轮前静默等它，不把话挂到正在停的轮上。 */
  let abortInFlight: Promise<unknown> | null = null
  let submissionAbortInFlight: Promise<void> | null = null
  /**
   * 服务端答应了停，轮的终帧还在流上飞：等它落地（有上限），紧接着发出的那一句才起成新的一轮，
   * 而不是被挂成正在停的这一轮的排队消息。等不到就按现状走，不把用户卡在这里。
   */
  const turnSettledAfterAbort = (conversationId: string) =>
    new Promise<void>((resolve) => {
      const now = get()
      if (now.conversationId !== conversationId || now.turn !== 'running' || !now.stopping) {
        resolve()
        return
      }
      const finish = () => {
        clearTimeout(timer)
        unsubscribe()
        resolve()
      }
      const timer = setTimeout(finish, ABORT_SETTLE_GRACE_MS)
      const unsubscribe = store.subscribe((next) => {
        if (next.conversationId !== conversationId || next.turn !== 'running' || !next.stopping)
          finish()
      })
    })
  const handoffReturnedMessages = async (
    conversationId: string,
    pointer: PendingAbortRecovery,
    receipts: ReturnType<typeof abortRecoveries>,
    draft: DraftSession,
  ) => {
    // An account/backend switch must never replay an old receipt against the new identity.
    if (!receipts.current()) return false
    let turnId = pointer.turnId
    if (pointer.clientMessageId) {
      const receipt = await withdrawSubmission(conversationId, pointer.clientMessageId)
      if (!receipts.current()) return false
      if (receipt.state === 'cancelled') {
        await receipts.forget(pointer.turnId)
        return true
      }
      if (receipt.state !== 'consumed' || !receipt.turnId)
        throw new Error('submission_stop_unconfirmed')
      turnId = receipt.turnId
    }
    let returned: Awaited<ReturnType<typeof abortWithRetry>>
    try {
      returned = await abortWithRetry(conversationId, turnId, receipts.current)
    } catch (error) {
      if (!pointer.clientMessageId || !(error instanceof AgentRequestError) || error.status !== 404)
        throw error
      const history = await fetchMessages(conversationId)
      if (!receipts.current()) return false
      if (
        history.activeTurn?.turnId === turnId ||
        !history.turns.some((turn) => turn.turnId === turnId)
      )
        throw error
      await receipts.forget(pointer.turnId)
      return true
    }
    if (!receipts.current()) return false
    try {
      if (returned.length && !(await draft.returnQueued(returned)))
        throw new Error('draft_handoff_failed')
      await receipts.forget(pointer.turnId)
    } catch (error) {
      throw new ReturnedMessagesPersistenceError(
        returned.length ? 'return_handoff_failed' : 'fallback',
        error,
      )
    }
    if (receipts.current() && get().conversationId === conversationId)
      set((state) => ({
        queue: state.queue.filter((one) => !returned.some((back) => back.id === one.id)),
      }))
    return true
  }

  const recoverReturnedMessages = async (conversationId: string) => {
    const receipts = abortRecoveries(conversationId)
    const current = () => receipts.current() && get().conversationId === conversationId
    const initial = get()
    const ownsError = Boolean(
      initial.returnedMessagesError &&
        initial.error === returnedMessagesErrorText(initial.returnedMessagesError),
    )
    const errorUnchanged = () =>
      get().error === initial.error && get().errorDiagnostic === initial.errorDiagnostic
    try {
      const pointers = await receipts.read()
      for (const pointer of pointers) {
        if (!receipts.current()) return
        const cached = agentDraft(conversationId, pointer.projectId)
        const draft =
          cached.key === pointer.draftKey
            ? cached
            : new DraftSession(pointer.draftKey, undefined, pointer.projectId)
        try {
          if (!(await handoffReturnedMessages(conversationId, pointer, receipts, draft))) return
        } catch (error) {
          // A stopped turn with no returned messages has no receipt. Verify history before
          // retiring its pointer, then continue with later receipts instead of blocking them.
          if (
            !pointer.clientMessageId &&
            error instanceof AgentRequestError &&
            error.status === 404
          ) {
            const history = await fetchMessages(conversationId)
            if (!receipts.current()) return
            if (history.activeTurn?.turnId !== pointer.turnId) {
              await receipts.forget(pointer.turnId)
              continue
            }
          }
          throw error
        }
      }
      const pending = (await receipts.read()).length > 0
      if (current())
        set({
          returnedMessagesPending: pending,
          returnedMessagesError: pending ? 'fallback' : null,
          ...(pointers.length && ownsError && errorUnchanged()
            ? { error: null, errorDiagnostic: null }
            : {}),
        })
    } catch (error) {
      const code = error instanceof ReturnedMessagesPersistenceError ? error.code : 'fallback'
      if (current())
        set({
          returnedMessagesPending: true,
          returnedMessagesError: code,
          ...(errorUnchanged() && (initial.error === null || ownsError)
            ? {
                error: returnedMessagesErrorText(code),
                errorDiagnostic: requestDiagnostic(error, conversationId),
              }
            : {}),
        })
    }
  }

  const requestAbort = async (conversationId: string, turnId: string) => {
    const receipts = abortRecoveries(conversationId)
    const shown = () => receipts.current() && get().conversationId === conversationId
    const current = () => shown() && get().activeTurn?.turnId === turnId
    // Capture the destination before asynchronous storage/network work or project changes.
    const draft = currentProjectDraft(conversationId)
    const pointer = { turnId, draftKey: draft.key, projectId: currentCanvasProject()?.id }
    let remembered = false
    let stopped = false
    try {
      if (current())
        set({ ...applyTurnSessionEvent(get(), 'requestStop'), error: null, errorDiagnostic: null })
      // The server emits queue-withdrawn before returning the receipt. Persist its identity first.
      await receipts.remember(pointer)
      remembered = true
      if (!(await handoffReturnedMessages(conversationId, pointer, receipts, draft))) return
      stopped = true
      const pending = (await receipts.read()).length > 0
      if (shown())
        set({
          returnedMessagesPending: pending,
          returnedMessagesError: pending ? get().returnedMessagesError : null,
        })
    } catch (error) {
      if (!shown()) return
      if (!remembered) {
        // No stop request was sent: preserve the running turn and its normal stop action.
        set({
          ...(current() ? applyTurnSessionEvent(get(), 'clearStop') : {}),
          error: i18next.t('error.stopFailed', { ns: 'agent' }),
          errorDiagnostic: requestDiagnostic(error, conversationId),
        })
        return
      }
      // A genuine missing turn is checked against history; a local handoff error never takes this path.
      if (error instanceof AgentRequestError && error.status === 404) {
        try {
          const history = await fetchMessages(conversationId)
          if (!shown()) return
          if (!history.activeTurn) {
            await receipts.forget(turnId)
            const pending = (await receipts.read()).length > 0
            if (!shown()) return
            resetDelivery()
            set({
              ...applyTurnSessionEvent(get(), 'finish'),
              activeTurn: null,
              error: null,
              errorDiagnostic: null,
              returnedMessagesPending: pending,
              returnedMessagesError: pending ? get().returnedMessagesError : null,
            })
            adoptSnapshot(conversationId, history)
            return
          }
        } catch {
          /* Keep the receipt available for explicit retry. */
        }
      }
      let code: ReturnedMessagesErrorCode = 'stop_failed'
      if (error instanceof ReturnedMessagesPersistenceError) code = error.code
      else if (stopped) code = 'fallback'
      if (shown())
        set({
          ...(current() ? applyTurnSessionEvent(get(), 'clearStop') : {}),
          returnedMessagesPending: true,
          returnedMessagesError: code,
          error: returnedMessagesErrorText(code),
          errorDiagnostic: requestDiagnostic(error, conversationId),
        })
    }
  }

  /** 起轮这一刻的参数快照：轮跑到一半用户改了 chip，改的是下一轮，不该追改这一轮。 */
  const currentTurnParams = (mode: AgentMode) => {
    const { params, settings, createTarget } = useStore.getState()
    const imageDirect = createTarget === 'generate' && mode !== 'video' && !agentOnlyTurn
    const selected = clientProfileToApiProfile(getActiveApiProfile(settings)).model
    const model = imageDirect || !get().modelAuto ? selected : undefined
    const { thinkingDepth } = get()
    return {
      ...toAgentTurnParams(params, model, imageDirect || get().autoSubmit, {
        includeCount: imageDirect,
      }),
      // 工作台出图模型单独送：默认智能选模型时不把它写进对话模型，阶段授权仍要按它报价。
      ...(selected ? { canvasImageModel: selected } : {}),
      // 张数同理：画布轮不送 n，报价却要和原标签页 buildNodeBatch 提交的张数（同一个 agentImageCount）一致。
      canvasImageCount: agentImageCount({ n: params.n }),
      ...(imageDirect ? { directImage: true as const } : {}),
      ...(thinkingDepth === 'auto' ? { autoThinking: true as const } : { thinkingDepth }),
      ...(mode === 'video' && useVideoStore.getState().draft.model
        ? {
            video: {
              model: useVideoStore.getState().draft.model,
              durationSeconds: useVideoStore.getState().draft.duration,
              aspectRatio: useVideoStore.getState().draft.aspectRatio,
              resolution: useVideoStore.getState().draft.resolution,
              voiceIds: useVideoStore.getState().draft.voices,
            },
          }
        : {}),
    }
  }

  const submitWithRecovery = async (
    conversationId: string,
    clientMessageId: string,
    submit: () => Promise<StartTurnOutcome>,
    current: () => boolean,
    signal?: AbortSignal,
  ): Promise<StartTurnOutcome> => {
    try {
      return await submit()
    } catch (error) {
      if (signal?.aborted || (error instanceof AgentRequestError && error.status < 500)) throw error
      reportClientError('error', error, {
        flow: 'agent_submission',
        clientMessageId,
        ...requestDiagnostic(error, conversationId),
      })
      const receipt = await recoverSubmissionReceipt(
        conversationId,
        clientMessageId,
        current,
        signal,
      )
      if (!receipt) throw error
      return { kind: 'queued', body: receipt }
    }
  }

  /** 智能体忙时发的话进服务端的排队列表，当前回复结束后按顺序处理。 */
  const queueMessage = async (
    conversationId: string,
    active: AgentActiveTurnView | null,
    text: string,
    onAccepted: (() => void) | undefined,
    mode: AgentMode,
    clarificationAnswer: boolean,
    clientMessageId: string,
    prepare: () => Promise<TurnSubmissionSnapshot | null>,
  ) => {
    const current = () => get().conversationId === conversationId
    try {
      const prepared = await prepare()
      if (!prepared) {
        if (current()) set({ error: REFERENCES_NOT_UPLOADED(), errorDiagnostic: null })
        return false
      }
      if (!current()) return false
      const outcome = await submitWithRecovery(
        conversationId,
        clientMessageId,
        () =>
          startTurn(
            conversationId,
            text,
            prepared.references,
            prepared.params,
            mode,
            undefined,
            clientMessageId,
            clarificationAnswer,
            prepared.canvas,
            prepared.experience,
            prepared.surface,
          ),
        current,
      )
      if (outcome.kind === 'queued' && outcome.body.state === 'cancelled') {
        // 服务端说它已不在队里（没能开轮被退回、或被别的设备撤回）：这句话没有被收下，草稿留着。
        if (current())
          set({ error: i18next.t('error.queueFailed', { ns: 'agent' }), errorDiagnostic: null })
        return 'cancelled' as const
      }
      if (outcome.kind === 'alreadyRunning') {
        // 老服务端没有排队：忙时照旧是插话。
        await interjectTurn(
          conversationId,
          active?.turnId ?? outcome.turnId,
          text,
          prepared.references,
          undefined,
          clientMessageId,
        )
      } else if (
        outcome.kind === 'frames' ||
        (outcome.kind === 'queued' && outcome.body.state === 'consumed')
      ) {
        // 上一轮刚好收尾，这句话已经开了新的一轮；那条流不在这里读，上一轮收尾后去挂它。
        follower.expectSuccessor(conversationId)
        if (outcome.kind === 'frames') void outcome.frames.return(undefined)
      }
      onAccepted?.()
      if (!current()) return true
      set((state) => ({
        error: null,
        errorDiagnostic: null,
        ...(outcome.kind === 'queued' &&
        (outcome.body.state === 'pending' || outcome.body.state === 'failed')
          ? { queue: addQueuedMessage(state.queue, outcome.body.queued) }
          : {}),
      }))
      return true
    } catch (thrown) {
      if (!current()) return false
      const code = thrown instanceof AgentRequestError ? thrown.code : undefined
      set({
        errorDiagnostic: requestDiagnostic(thrown, conversationId),
        error:
          code === 'queue_full'
            ? i18next.t('error.queueFull', { ns: 'agent', count: AGENT_QUEUE_MAX_PENDING })
            : (describeSendFailure(thrown)?.message ??
              i18next.t('error.queueFailed', { ns: 'agent' })),
      })
      return false
    }
  }

  const actions: AgentTurnActionSet = {
    sendThroughAgent(text, mode) {
      // send 在第一个 await 之前就定下本轮参数，所以开关只需罩住这一次同步调用。
      agentOnlyTurn = true
      try {
        return get().send(text, [], undefined, mode)
      } finally {
        agentOnlyTurn = false
      }
    },
    async send(
      text,
      references = [],
      onAccepted,
      mode = get().mode,
      clientMessageId,
      replay,
      modelOverride,
      onUnsent,
      localPersistence,
    ) {
      // 这一轮可能在画布上发起运行：原标签页报价前把模型清单刷新一下（有节流，失败保留原清单）。
      void refreshChannels()
      // 重试沿用这一次已经定下的消息 id：服务端可能其实收下了，同一个 id 才认得出是同一条、不会再排一次。
      // 参数、画布与是否回答澄清也沿用这一次定下的：同一个 id 只能代表同一个请求，用户中途改了
      // 设置或画布，重试的仍是没发出去的那一条。
      let retryMessageId = clientMessageId
      let retryReplay = replay
      const resend = () =>
        get().send(text, references, onAccepted, mode, retryMessageId, retryReplay, modelOverride)
      /** 服务端收下之前就失败：说清原因与下一步，能重试的给卡片挂上「重试」。 */
      const failUnsent = (fallback: string | undefined, thrown?: unknown) => {
        const described = describeSendFailure(thrown)
        fail(described?.message ?? fallback, thrown)
        const shown = get().error
        setUnsentRetry(
          shown && (described ? described.retryable : true) ? { error: shown, run: resend } : null,
        )
      }
      const sameAccount = accountScope()
      const turnParams = replay?.params ?? {
        ...currentTurnParams(mode),
        ...productionTurnContext(get().conversationId),
        ...(modelOverride ? { model: modelOverride } : {}),
      }
      const conversationId = get().conversationId
      const sourceProject = currentCanvasProject()
      const captured = captureTurnSubmission({
        references,
        params: turnParams,
        conversationId,
        project: sourceProject,
        replay,
      })
      if (captured.resolveCanvasBindings) await captured.resolveCanvasBindings()
      if (!sameAccount()) return 'cancelled'
      references = captured.snapshot.references
      // 停止是秒生效的界面动作，后台还在跟服务端交涉。这几百毫秒里用户又发了一句：不报错、
      // 不拦下，静默等中止落定再起新轮——否则这一句会被当成排队消息挂到正在停的那一轮上。
      if (get().stopping && abortInFlight) await abortInFlight
      if (submissionAbortInFlight) await submissionAbortInFlight
      if (conversationId && get().returnedMessagesPending) {
        try {
          const stops = abortRecoveries(conversationId)
          if ((await stops.read()).some((stop) => stop.clientMessageId)) {
            await recoverReturnedMessages(conversationId)
            // 控制请求失败时保留草稿，不能把下一句话送进尚未停下的旧轮。
            if (!stops.current() || (await stops.read()).some((stop) => stop.clientMessageId))
              return
          }
        } catch (error) {
          if (sameAccount() && get().conversationId === conversationId) {
            const code = error instanceof ReturnedMessagesPersistenceError ? error.code : 'fallback'
            set({
              returnedMessagesPending: true,
              returnedMessagesError: code,
              error: returnedMessagesErrorText(code),
              errorDiagnostic: requestDiagnostic(error, conversationId),
            })
          }
          return
        }
      }
      if (isChangingProject() || get().historyLoading || get().historyFailed) return
      const trimmed = text.trim()
      if (!trimmed) return
      // 计费部署的起轮要账号（BFF 在 `/api/agent/turns` 上直接 401）：先弹登录框，
      // 别把这句话上屏再被打回。没开积分计费的部署照旧按 deviceId 放匿名设备对话过。
      if (isClientCapabilityEnabled('billing:credits') && !requireAccount()) return

      if (
        !sameAccount() ||
        get().conversationId !== conversationId ||
        currentCanvasProject()?.id !== sourceProject?.id
      )
        return 'cancelled'
      const active = get().activeTurn
      // 末尾还有没作答的澄清：这句话就是在回答它（卡片与输入框同一个口径），服务端把它排在队首。
      const clarificationAnswer =
        replay?.clarificationAnswer ?? answerableClarificationId(get().messages) !== null
      const messageId = clientMessageId ?? crypto.randomUUID()
      retryMessageId = messageId
      const { references: _captured, ...unsentSnapshot } = captured.snapshot
      retryReplay = { ...unsentSnapshot, clarificationAnswer }
      // 交出去之前先落本机，并且等它写完：这句话与服务端之间隔着几秒网络，刷新、断网都在
      // 这段里，只在内存里就等于没发过。写完才发，回来时照样看得到，也能拿同一个 id 重发。
      const outgoing = createOutgoingSubmission({
        id: messageId,
        text: trimmed,
        mode,
        clarificationAnswer,
        conversationId,
        projectId: sourceProject?.id,
        modelOverride,
        snapshot: captured.snapshot,
        prepare: () => captured.prepare(),
        sameAccount,
        localPersistence,
        onUnsent,
      })
      const persisted = outgoing.persist()
      if (!(typeof persisted === 'boolean' ? persisted : await persisted)) return 'cancelled'
      let quietUnsent = false
      if (get().turn === 'running' && conversationId) {
        const accepted = await queueMessage(
          conversationId,
          active,
          trimmed,
          onAccepted,
          mode,
          clarificationAnswer,
          messageId,
          () => outgoing.prepare(),
        )
        if (accepted === true) await outgoing.settle()
        else await outgoing.returnUnsent(accepted === 'cancelled')
        return accepted === 'cancelled' ? 'cancelled' : undefined
      }
      if (get().turn === 'running') {
        void outgoing.settle()
        return
      }

      // 首轮才会定标题、才会有新会话进列表；之后每轮再拉一次是白拉。
      const firstTurn = get().messages.length === 0
      // 敲下回车这一刻消息就上屏，不等服务端：起轮要过网络，空着几秒像没反应。
      const pendingId = nextPendingMessageId()
      // 旧跟随者被重置后发不出它收尾的「已接上」，这里不清，新轮一开场就挂着重连提示。
      set((state) => ({
        ...applyTurnSessionEvent(state, 'start'),
        error: null,
        errorDiagnostic: null,
        activeTurn: null,
        messages: [
          ...state.messages.filter((one) => one.kind !== 'text' || !one.pending),
          {
            kind: 'text',
            id: pendingId,
            turnId: pendingId,
            role: 'user',
            text: trimmed,
            ...(references.length ? { references } : {}),
            streaming: false,
            pending: true,
          },
        ],
      }))
      // 标题这一刻就跟上：Agent 也会取名，但那是一轮跑完之后的事，中间几十秒顶栏挂着
      // 「未命名项目」，项目列表里连着几条也分不出谁是谁。用户自己改过名的不动。
      if (
        (firstTurn || sourceProject?.name === UNTITLED_PROJECT) &&
        sourceProject &&
        (!sourceProject.customName || sourceProject.name === UNTITLED_PROJECT)
      ) {
        const titled = firstMessageTitle(trimmed)
        if (titled && titled !== sourceProject.name)
          void autoNameProject(sourceProject.id, titled).catch(() => {})
      }
      const turnDelivery = delivery.beginTurn()
      let settleSubmission = () => {}
      const submitted = new Promise<void>((resolve) => {
        settleSubmission = resolve
      })
      const cancellation = new AbortController()
      const submission: NonNullable<typeof pendingStart> = {
        cancelled: false,
        delivery: turnDelivery,
        settled: submitted,
      }
      pendingStart = submission
      let accepted = false
      let withdrawn = false
      const cancelUnsent = async () => {
        if (turnDelivery.isCurrent())
          set((state) => ({
            ...applyTurnSessionEvent(state, 'finish'),
            activeTurn: null,
            error: null,
            errorDiagnostic: null,
            messages: state.messages.filter((one) => one.kind !== 'text' || !one.pending),
          }))
        await turnDelivery.settled()
        return 'cancelled' as const
      }
      try {
        let target = conversationId
        try {
          if (!target) {
            target = await createProjectConversation()
            if (!sameAccount()) return 'cancelled'
            if (submission.cancelled) return await cancelUnsent()
            if (!turnDelivery.isCurrent()) {
              await turnDelivery.settled()
              return
            }
            if (!(await bindNewCanvasWorkspace(target))) {
              if (turnDelivery.isCurrent())
                fail(i18next.t('error.canvasBindFailed', { ns: 'agent' }))
              await turnDelivery.settled()
              return
            }
            if (!turnDelivery.isCurrent()) {
              await turnDelivery.settled()
              return
            }
            if (!sameAccount()) return 'cancelled'
            safeLocalStorage.setItem(conversationKey(), target)
            bindNewAgentDraft(target, currentCanvasProject()?.id)
            set({ conversationId: target })
            // 会话是刚刚建出来的：本机那份补上它，重发时才知道发去哪个会话。
            if (!sameAccount()) return 'cancelled'
            await outgoing.bindConversation(target)
            if (sourceProject?.cloud && cloudProjectsEnabled()) {
              let history: AgentConversationState
              try {
                history = await fetchMessages(target)
              } catch (error) {
                if (turnDelivery.isCurrent()) set({ historyFailed: true })
                throw error
              }
              if (!turnDelivery.isCurrent()) return
              // 云端项目原来那段历史先摆上，敲下回车那条先上屏的消息留在末尾等这一轮。
              adoptSnapshot(target, history, { keepPending: true })
              if (history.activeTurn) {
                await openConversation(target, history.activeTurn.turnId)
                return
              }
            }
          }
        } catch (thrown) {
          // 项目数已到上限，项目本身没建成：画布那边已经亮出上限提示，这里干净收手——
          // 撤下刚上屏的消息、草稿原样放回，不挂「这一轮没有跑完」，也不另弹提示（BUG-54）。
          if (thrown instanceof ProjectRequestError && thrown.code === 'project_quota_exceeded') {
            quietUnsent = true
            return await cancelUnsent()
          }
          // 建会话这一步只在本机报「这一轮没有跑完」，服务端看不到：把真实原因记下来（BUG-45）。
          if (!conversationId)
            reportClientError('error', thrown, {
              operation: 'agent.conversation.create',
              stage: target ? 'bind' : 'create',
            })
          if (turnDelivery.isCurrent()) failUnsent(undefined, thrown)
          await turnDelivery.settled()
          return
        }
        if (submission.cancelled) return await cancelUnsent()
        let prepared: TurnSubmissionSnapshot | null
        try {
          prepared = await outgoing.prepare()
        } catch (thrown) {
          if (submission.cancelled) return await cancelUnsent()
          if (turnDelivery.isCurrent()) failUnsent(REFERENCES_NOT_UPLOADED(), thrown)
          await turnDelivery.settled()
          return
        }
        if (!prepared) {
          if (turnDelivery.isCurrent()) fail(REFERENCES_NOT_UPLOADED())
          await turnDelivery.settled()
          return
        }
        if (submission.cancelled) return await cancelUnsent()
        if (!turnDelivery.isCurrent()) return
        submission.stop = async () => {
          const receipts = abortRecoveries(target)
          const draft = currentProjectDraft(target)
          await receipts.remember({
            turnId: `submission:${messageId}`,
            clientMessageId: messageId,
            draftKey: draft.key,
            projectId: sourceProject?.id,
          })
          submission.cancelled = true
          cancellation.abort(new DOMException('Agent submission stopped', 'AbortError'))
          if (turnDelivery.isCurrent())
            set({
              ...applyTurnSessionEvent(get(), 'finish'),
              activeTurn: null,
              returnedMessagesPending: true,
              returnedMessagesError: 'fallback',
            })
          const recovery = recoverReturnedMessages(target)
          submissionAbortInFlight = recovery
          void recovery.finally(() => {
            if (submissionAbortInFlight === recovery) submissionAbortInFlight = null
          })
        }
        // 首包丢了也可能已开轮，先按原消息 id 核对回执再收场。
        let outcome: StartTurnOutcome
        try {
          outcome = await submitWithRecovery(
            target,
            messageId,
            () =>
              startTurn(
                target,
                trimmed,
                prepared.references,
                prepared.params,
                mode,
                undefined,
                messageId,
                clarificationAnswer,
                prepared.canvas,
                prepared.experience,
                prepared.surface,
                cancellation.signal,
              ),
            () => turnDelivery.isCurrent(),
            cancellation.signal,
          )
        } catch (thrown) {
          if (submission.cancelled && !(thrown instanceof AgentRequestError))
            return await cancelUnsent()
          if (turnDelivery.isCurrent())
            failUnsent(
              thrown instanceof AgentRequestError && thrown.status === 429
                ? TURN_RATE_LIMITED()
                : undefined,
              thrown,
            )
          await turnDelivery.settled()
          return
        }
        if (outcome.kind === 'confirmed') {
          accepted = true
          notifyPrivateSubmissionSettled()
          if (turnDelivery.isCurrent()) {
            set((state) => ({
              ...applyTurnSessionEvent(state, 'finish'),
              activeTurn: null,
              error: null,
              errorDiagnostic: null,
              messages: state.messages
                .filter((one) => one.kind !== 'text' || !one.pending)
                .map((one) => {
                  const updated = outcome.messages.find((message) => message.id === one.id)
                  if (!updated) return one
                  const card = panelMessage(
                    updated.id,
                    updated.turnId,
                    updated.role,
                    updated.content,
                  )
                  return card.kind === 'tool' ? card : one
                }),
            }))
            for (const view of outcome.messages) {
              const card = panelMessage(view.id, view.turnId, view.role, view.content)
              if (card.kind === 'tool') jobs.track(target, card, { kind: 'reserve' })
            }
            if (outcome.continued) jobs.followContinuation(target)
          }
          onAccepted?.()
          await turnDelivery.settled()
          return
        }
        if (outcome.kind === 'frames' && sourceProject)
          void useCanvasProjectStore
            .getState()
            .update(sourceProject.id, { hasContent: true, updatedAt: Date.now() })
            .catch(() => {})
        const refused = outcome.kind === 'queued' && outcome.body.state === 'cancelled'
        withdrawn = refused
        accepted = outcome.kind === 'frames' || (outcome.kind === 'queued' && !refused)
        if (!turnDelivery.isCurrent()) {
          if (outcome.kind === 'queued' && !refused) onAccepted?.()
          if (outcome.kind === 'frames') {
            onAccepted?.()
            await follow(
              target,
              { frames: outcome.frames },
              trimmed,
              turnDelivery,
              async (turnId) => {
                if (submission.cancelled) await requestAbort(target, turnId)
              },
              undefined,
              true,
            )
          } else await turnDelivery.settled()
          return
        }
        if (refused) {
          // 服务端说这句话已不在队里：没被收下，草稿留着，与起轮请求失败同样收场。
          fail(i18next.t('error.queueFailed', { ns: 'agent' }))
          await turnDelivery.settled()
          return 'cancelled'
        }
        if (submission.cancelled) return await cancelUnsent()
        if (outcome.kind === 'queued') {
          // 别的标签页或设备正占着这个会话：这句话排进了队，挂到在跑的那一轮上去。
          onAccepted?.()
          await turnDelivery.settled()
          set(applyTurnSessionEvent(get(), 'clearStop'))
          await openConversation(target, outcome.body.turnId)
          return
        }
        if (outcome.kind === 'alreadyRunning') {
          // 别的标签页已经在这个会话里跑轮了。它那条用户消息只在服务端，先把历史读回来再续播。
          await turnDelivery.settled()
          set(applyTurnSessionEvent(get(), 'clearStop'))
          await openConversation(target, outcome.turnId)
          if (get().conversationId === target)
            set({
              error: i18next.t('error.turnAlreadyRunning', { ns: 'agent' }),
              errorDiagnostic: null,
            })
          return
        }
        // The draft and outgoing journal release local originals after acceptance. The live
        // message must own the confirmed identities before those callbacks clear its sources.
        set((state) => ({
          messages: state.messages.map((message) =>
            message.kind === 'text' && message.pending
              ? { ...message, references: prepared.references }
              : message,
          ),
        }))
        onAccepted?.()
        await follow(
          target,
          { frames: outcome.frames },
          trimmed,
          turnDelivery,
          async (turnId) => {
            if (submission.cancelled) await requestAbort(target, turnId)
          },
          { clientMessageId: messageId, signal: cancellation.signal },
        )
        if (firstTurn) {
          await get().refreshConversations()
          setTimeout(() => void get().refreshConversations(), getTitleRewriteMs())
        }
      } finally {
        if (accepted || submission.cancelled) await outgoing.settle()
        else await outgoing.returnUnsent(withdrawn, quietUnsent)
        settleSubmission()
        if (pendingStart === submission) pendingStart = null
      }
    },

    async abort() {
      if (get().turn !== 'running' || get().stopping) return
      const active = get().activeTurn
      const conversationId = get().conversationId
      if (!active || !conversationId) {
        if (pendingStart?.delivery.isCurrent()) {
          if (pendingStart.stop) {
            const submission = pendingStart
            set({
              ...applyTurnSessionEvent(get(), 'requestStop'),
              error: null,
              errorDiagnostic: null,
            })
            try {
              await submission.stop?.()
            } catch (error) {
              if (submission.delivery.isCurrent())
                set({
                  ...applyTurnSessionEvent(get(), 'clearStop'),
                  error: i18next.t('error.stopFailed', { ns: 'agent' }),
                  errorDiagnostic: requestDiagnostic(error, conversationId),
                })
            }
            return
          }
          pendingStart.cancelled = true
          abortInFlight = pendingStart.settled
          set({
            ...applyTurnSessionEvent(get(), 'requestStop'),
            error: null,
            errorDiagnostic: null,
          })
        }
        return
      }
      set({ ...applyTurnSessionEvent(get(), 'requestStop'), error: null, errorDiagnostic: null })
      const settling = requestAbort(conversationId, active.turnId)
      // 界面已经放行；下一句要等的是「请求回来 + 终帧落地」，`abort()` 自己只等请求。
      const settled = settling.then(() => turnSettledAfterAbort(conversationId))
      abortInFlight = settled
      void settled.finally(() => {
        if (abortInFlight === settled) abortInFlight = null
      })
      await settling
    },

    async retryReturnedMessages() {
      const conversationId = get().conversationId
      if (conversationId) await recoverReturnedMessages(conversationId)
    },

    async withdrawQueued(queueId) {
      const conversationId = get().conversationId
      if (!conversationId) return
      const current = () => get().conversationId === conversationId
      try {
        const result = await withdrawQueuedMessage(conversationId, queueId)
        if (!current()) return
        // 三种结局都意味着它不再排着：撤回了、被处理了、或者本来就没有。
        set((state) => ({
          queue: removeQueuedMessage(state.queue, queueId),
          errorDiagnostic: null,
          error:
            result === 'already_consumed'
              ? i18next.t('error.queueAlreadyConsumed', { ns: 'agent' })
              : null,
        }))
      } catch (thrown) {
        if (current())
          set({
            error: i18next.t('error.queueWithdrawFailed', { ns: 'agent' }),
            errorDiagnostic: requestDiagnostic(thrown, conversationId),
          })
      }
    },

    async interjectQueued(queueId) {
      const conversationId = get().conversationId
      if (!conversationId) return
      const current = () => get().conversationId === conversationId
      try {
        const result = await interjectQueuedMessage(conversationId, queueId)
        if (!current()) return
        // 那一轮刚好收尾：它照旧排着，下一轮处理。
        if (result === 'not_running') {
          set({
            error: i18next.t('error.queueInterjectTooLate', { ns: 'agent' }),
            errorDiagnostic: null,
          })
          return
        }
        // 其余结局都意味着它不再排着：插进去了、被处理了、撤回了或者本来就没有。
        set((state) => ({
          queue: removeQueuedMessage(state.queue, queueId),
          errorDiagnostic: null,
          error:
            result === 'already_consumed'
              ? i18next.t('error.queueInterjectConsumed', { ns: 'agent' })
              : null,
        }))
      } catch (thrown) {
        if (current())
          set({
            error: i18next.t('error.queueInterjectFailed', { ns: 'agent' }),
            errorDiagnostic: requestDiagnostic(thrown, conversationId),
          })
      }
    },
  }

  return {
    recoverReturnedMessages,
    actions,
  }
}

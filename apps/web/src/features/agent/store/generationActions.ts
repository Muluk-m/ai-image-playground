import type { AgentMessageView } from '@image-playground/shared'
import { i18next } from '../../../i18n'
import { notifyPrivateSubmissionSettled } from '../../../lib/privateOverlay'
import { AgentRequestError, confirmToolCard, retryToolCall } from '../lib/agentClient'
import { type createArtifactDelivery, deliverable } from '../lib/artifactDelivery'
import { agentCanvasSink } from '../lib/canvasSink'
import { agentDraftStillDrafting } from '../lib/draftingTurn'
import { agentJobUnsettled } from '../lib/jobProgress'
import {
  appendImageAction,
  panelMessage,
  patchImageAction,
  reconcileToolCard,
} from '../lib/panelMessages'
import { isProductionDraft } from '../lib/promptDraft'
import { type AgentRetryRefusal, agentRetryRemaining, agentRetrySlotTasks } from '../lib/retry'
import { agentToolFailureText } from '../lib/toolFailure'
import { requestDiagnostic } from './helpers'
import type { AgentSessionRuntime } from './sessionRuntime'
import type { AgentGet, AgentSet, AgentState } from './types'

export interface AgentGenerationActionsDeps {
  set: AgentSet
  get: AgentGet
  delivery: ReturnType<typeof createArtifactDelivery>
  jobs: AgentSessionRuntime['jobs']
}

export type AgentGenerationActions = Pick<
  AgentState,
  | 'placeOnCanvas'
  | 'appendImageAction'
  | 'patchImageAction'
  | 'dismissImageAction'
  | 'cancelJob'
  | 'retry'
  | 'retryRemaining'
  | 'setPromptDraft'
  | 'acceptGenerationReceipt'
  | 'confirmPrompt'
  | 'confirmAllPrompts'
>

export function createAgentGenerationActions(
  deps: AgentGenerationActionsDeps,
): AgentGenerationActions {
  const { set, get, delivery, jobs } = deps

  return {
    async placeOnCanvas(messageId) {
      if (get().historyCached) return
      const message = get().messages.find((one) => one.id === messageId)
      if (message?.kind !== 'tool') return
      if (message.status === 'succeeded' && deliverable(message))
        await delivery.placeOnCanvas(message)
    },

    appendImageAction(step) {
      set((state) => ({ messages: appendImageAction(state.messages, step) }))
    },

    patchImageAction(id, patch) {
      set((state) => ({ messages: patchImageAction(state.messages, id, patch) }))
    },

    dismissImageAction(id) {
      set((state) => ({ messages: state.messages.filter((message) => message.id !== id) }))
    },

    async cancelJob(messageId) {
      if (get().historyCached) return
      const conversationId = get().conversationId
      if (conversationId) await jobs.cancel(conversationId, messageId)
    },

    async retry(messageId, placeholderId, generationId) {
      if (get().historyCached) return false
      const conversationId = get().conversationId
      if (!conversationId) return false
      let view: AgentMessageView
      try {
        view = await retryToolCall(conversationId, messageId, placeholderId)
      } catch (thrown) {
        if (get().conversationId !== conversationId) return false
        // 没提交成：按拒绝的码给出路（去充值、去登录、让助手重新处理），不读服务端文字。
        const code = thrown instanceof AgentRequestError ? thrown.toolErrorCode : undefined
        if (code && placeholderId) {
          // 本机占位写进占位本身；云端占位由画布跳过，出路靠盖在上面的这一层。
          agentCanvasSink()?.markFailed([placeholderId], '', code)
          const refusal: AgentRetryRefusal = generationId ? { code, generationId } : { code }
          set((state) => ({ retryRefusals: { ...state.retryRefusals, [placeholderId]: refusal } }))
        }
        set({
          error: agentToolFailureText(code) ?? i18next.t('error.retryFailed', { ns: 'agent' }),
          errorDiagnostic: requestDiagnostic(thrown, conversationId),
        })
        return false
      }
      if (get().conversationId !== conversationId) return true
      const card = panelMessage(view.id, view.turnId, view.role, view.content)
      if (card.kind !== 'tool') return true
      // 同一个占位上已有一次重试时，服务端原样给回那一条：这台设备已经在等它就不再开第二个把手。
      const shown = get().messages.some((message) => message.id === card.id)
      set((state) => {
        const { [placeholderId ?? '']: _cleared, ...retryRefusals } = state.retryRefusals
        return {
          error: null,
          errorDiagnostic: null,
          retryRefusals,
          messages: shown ? state.messages : [...state.messages, card],
        }
      })
      if (shown) {
        if (card.status === 'submitted' && placeholderId)
          await agentCanvasSink()?.revive?.([placeholderId])
        return true
      }
      if (card.status === 'queued') {
        // 排在别的重试后面：还没提交、没扣费，占位保持失败并标着排队中，轮到时再转圈。
        jobs.track(conversationId, card, { kind: 'adopt', placeholderId })
        return true
      }
      // 重试有自己的消耗：预扣已经发生，顶栏余额跟着刷新。
      notifyPrivateSubmissionSettled()
      if (placeholderId) await agentCanvasSink()?.revive?.([placeholderId])
      if (get().conversationId !== conversationId) return true
      // 给回的那一条已经结束（别的设备点的重试已经补上）时，`track` 照后台任务的终局落一次。
      jobs.track(conversationId, card, { kind: 'adopt', placeholderId })
      return true
    },

    async retryRemaining(messageId) {
      const origin = get().messages.find((message) => message.id === messageId)
      if (origin?.kind !== 'tool') return
      const remaining = agentRetryRemaining(
        get().messages,
        origin,
        agentCanvasSink()?.failedPlaceholders?.({
          messageId,
          taskIds: agentRetrySlotTasks(get().messages, origin),
        }) ?? [],
        get().retryRefusals,
      )
      // 按占位的先后逐个点：第一条当场提交，其余在服务端排队。被拒（积分不够等）就停下，
      // 不刷出一串同样的错。
      for (const placeholder of remaining) {
        const accepted = await get().retry(
          messageId,
          placeholder.id,
          ...(placeholder.generationId ? [placeholder.generationId] : []),
        )
        if (!accepted) return
      }
    },

    setPromptDraft(messageId, prompt) {
      set((state) => ({ promptDrafts: { ...state.promptDrafts, [messageId]: prompt } }))
    },

    acceptGenerationReceipt(conversationId, view, continued = false) {
      if (get().conversationId !== conversationId) return
      const incoming = panelMessage(view.id, view.turnId, view.role, view.content)
      const shown = get().messages.find((one) => one.id === incoming.id)
      // 续跑跟进放在最前：卡片本身是否需要改写，都不影响那一轮已经在服务端起跑。确认的响应丢了、
      // 由同步读回时没有 `continued`：读回来的确认门卡已提交、任务还没出结果，就去跟进一次。不看
      // 面板上原来那张卡的状态——别的标签页或快照可能先把它改成了已提交。跟进按会话去重，那一轮
      // 没在跑时是空操作。
      const gateSettled =
        incoming.kind === 'tool' && incoming.gated === true && agentJobUnsettled(incoming)
      if (continued || gateSettled) jobs.followContinuation(conversationId)
      if (incoming.kind !== 'tool') return
      if (
        shown?.kind === 'tool' &&
        agentJobUnsettled(incoming) &&
        (shown.status === 'succeeded' || shown.status === 'failed')
      )
        return
      const card = reconcileToolCard(shown, incoming)
      if (card.kind !== 'tool') return
      set((state) => {
        const { [card.id]: _confirmed, ...promptDrafts } = state.promptDrafts
        return {
          promptDrafts: card.status === 'awaiting_confirmation' ? state.promptDrafts : promptDrafts,
          messages: shown
            ? state.messages.map((one) => (one.id === card.id ? card : one))
            : [...state.messages, card],
        }
      })
      if (card.status !== 'awaiting_confirmation' && card.status !== 'running') {
        notifyPrivateSubmissionSettled()
        jobs.track(conversationId, card, card.retryOf ? { kind: 'adopt' } : { kind: 'reserve' })
      }
    },

    async confirmPrompt(messageId, prompt) {
      if (get().historyCached) return { ok: false, reason: 'failed' }
      const conversationId = get().conversationId
      const draft = get().messages.find((one) => one.id === messageId)
      const text = prompt.trim()
      // 空提示词提交不了；界面按住了按钮，这里守住第二道。
      if (!conversationId || draft?.kind !== 'tool' || !text) return { ok: false, reason: 'failed' }
      // 确认门拦下的稿：用户已经发出新消息、新的一轮正在起（`turn` 在消息上屏那一刻就是 running），
      // 服务端起轮时会把它作废。这时的确认与新轮抢跑，不交出去；起轮失败回到空闲后仍可确认。
      // 拟它的那一轮自己还在跑（计划没拟完）：说明还在拟，不说成已失效。
      if (agentDraftStillDrafting(get(), draft)) return { ok: false, reason: 'drafting' }
      if (draft.gated && get().turn === 'running') return { ok: false, reason: 'notConfirmable' }
      let view: AgentMessageView
      let continued = false
      try {
        const confirmed = await confirmToolCard(
          conversationId,
          messageId,
          text,
          undefined,
          draft.productionDraftRevision,
        )
        view = confirmed.message
        continued = confirmed.continued === true
      } catch (thrown) {
        if (!(thrown instanceof AgentRequestError)) return { ok: false, reason: 'failed' }
        if (thrown.status === 404) return { ok: false, reason: 'gone' }
        if (thrown.status === 422) return { ok: false, reason: 'notConfirmable' }
        // 服务端拒了这次提交：按码给出路（去充值、去登录、让助手换个做法），不读服务端文字。
        return thrown.toolErrorCode
          ? { ok: false, reason: 'refused', code: thrown.toolErrorCode }
          : { ok: false, reason: 'failed' }
      }
      // 生成任务的预扣在服务端已经发生（拟稿不扣），顶栏余额属于用户而不属于某个项目：
      // 即使这会儿已经切走，也要刷新，否则余额与提交门禁一直停在确认之前那一份。
      notifyPrivateSubmissionSettled()
      // 卡与画布归那个会话：切走之后不再动它们，回到这个项目时由读回的历史接手。
      if (get().conversationId !== conversationId) return { ok: true }
      const card = panelMessage(view.id, view.turnId, view.role, view.content)
      if (card.kind !== 'tool') return { ok: true }
      const shown = get().messages.find((one) => one.id === card.id)
      // 两次确认的响应乱序回来：终局那一份已经落过画布，慢一步的「已提交」不能把它拉回去，
      // 更不能再占一次位——那些位没有人会来认领，只会在画布上一直转圈。
      if (
        shown?.kind === 'tool' &&
        agentJobUnsettled(card) &&
        (shown.status === 'succeeded' || shown.status === 'failed')
      )
        return { ok: true }
      // 服务端就地改写同一条消息：草稿卡原地换成提交之后的样子，不会多出一张。
      set((state) => {
        const { [messageId]: _confirmed, ...promptDrafts } = state.promptDrafts
        return {
          error: null,
          errorDiagnostic: null,
          promptDrafts,
          messages: state.messages.map((one) => (one.id === card.id ? card : one)),
        }
      })
      jobs.track(conversationId, card, { kind: 'reserve' })
      // 确认门拦下的那一轮卡都确认完了，服务端接着它起了续跑：跟进去，回复接在原来那段后面。
      if (continued) jobs.followContinuation(conversationId)
      return { ok: true }
    },

    async confirmAllPrompts() {
      // 先把这一刻的清单定死：确认会就地换掉卡片，边遍历边读 messages 会漏掉后面那些。
      const pending = get().messages.flatMap((one) =>
        one.kind === 'tool' && one.status === 'awaiting_confirmation' && !isProductionDraft(one)
          ? [{ id: one.id, prompt: get().promptDrafts[one.id] ?? one.prompt ?? '' }]
          : [],
      )
      let confirmed = 0
      for (const card of pending) {
        const result = await get().confirmPrompt(card.id, card.prompt)
        if (!result.ok) return { confirmed, failure: result }
        confirmed += 1
      }
      return { confirmed, failure: null }
    },
  }
}

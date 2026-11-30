import type { AgentThinkingDepth } from '@image-playground/shared'
import { PROJECT_NAME_MAX_LENGTH, stripTitleMarkdown } from '@image-playground/shared'
import { i18next } from '../../../i18n'
import { AGENT_CONVERSATION_KEY, safeLocalStorage, scopedStorageName } from '../../../lib/authScope'
import { clampPanelWidth, PANEL_DEFAULT_WIDTH } from '../agentStyles'
import { AgentRequestError, AgentTransportError } from '../lib/agentClient'
import { readAutoSubmitPreference } from '../lib/autoSubmitPreference'
import { TURN_FAILED } from '../lib/turnEvents'
import { IDLE_TURN_FIELDS } from '../lib/turnSession'
import type { ReturnedMessagesErrorCode } from '../types'
import type { AgentState } from './types'

// 文案按调用时取，不在模块加载时定死：切语言之后新出的报错要跟着换语言。
export const TURN_RATE_LIMITED = () => i18next.t('error.rateLimited', { ns: 'agent' })

/** 登录后 scope 会变，所以每次现算，不缓存。 */
export const conversationKey = () => scopedStorageName(AGENT_CONVERSATION_KEY)

export const THINKING_DEPTH_KEY = 'image-playground-agent-thinking-depth'
export function readThinkingDepth(): AgentThinkingDepth {
  const value = safeLocalStorage.getItem(THINKING_DEPTH_KEY)
  return value === 'fast' || value === 'deep' ? value : 'medium'
}

/**
 * 直接出图（生成工具拟好稿当场提交，不逐张等确认）。与思考档位同样是本机偏好：
 * 它换掉的是用户那道花钱闸门，跨会话记住才不用每批都重开，但也绝不跟着账号同步。
 * 没存过时默认打开；读法见 `readAutoSubmitPreference`。
 */
export const AUTO_SUBMIT_KEY = 'image-playground-agent-auto-submit'

/** 智能体模式默认不指定模型，让部署默认去选。用户点过具体模型之后才记住。 */
export const MODEL_AUTO_KEY = 'image-playground-agent-model-auto'
export function readModelAuto(): boolean {
  return safeLocalStorage.getItem(MODEL_AUTO_KEY) !== '0'
}

export class ReturnedMessagesPersistenceError extends Error {
  readonly code: 'return_handoff_failed' | 'fallback'
  readonly cause: unknown
  constructor(code: 'return_handoff_failed' | 'fallback', cause: unknown) {
    super(code)
    this.code = code
    this.cause = cause
  }
}

export const returnedMessagesErrorText = (code: ReturnedMessagesErrorCode) =>
  i18next.getFixedT(null, 'errors')(`agentQueue.${code}`)

export function requestDiagnostic(
  thrown: unknown,
  conversationId: string | null,
): Record<string, unknown> {
  if (thrown instanceof ReturnedMessagesPersistenceError)
    return { ...requestDiagnostic(thrown.cause, conversationId), recoveryCode: thrown.code }
  return {
    conversationId,
    occurredAt: new Date().toISOString(),
    message: thrown instanceof Error ? thrown.message : TURN_FAILED(),
    ...(thrown instanceof AgentTransportError
      ? { phase: thrown.phase, requestId: thrown.requestId }
      : {}),
    ...(thrown instanceof AgentRequestError
      ? {
          code: thrown.code,
          httpStatus: thrown.status,
          requestId: thrown.requestId,
          serverMessage: thrown.serverMessage,
        }
      : {}),
  }
}

export const REFERENCES_NOT_UPLOADED = () => i18next.t('error.referencesNotUploaded', { ns: 'agent' })

/**
 * 最近一次没能发出去（服务端还没收下）的那条话，卡片上的「重试」按原样再发一次。
 * 只在错误卡还显示着同一句话时有效；别处改了 `error` 就自然失效。
 */
let unsentRetry: { error: string; run: () => Promise<unknown> } | null = null

export function unsentRetryAvailable(error: string | null): boolean {
  return Boolean(error && unsentRetry?.error === error)
}

export function setUnsentRetry(next: { error: string; run: () => Promise<unknown> } | null): void {
  unsentRetry = next
}

export function takeUnsentRetry(currentError: string | null): (() => Promise<unknown>) | null {
  const pending = unsentRetry
  unsentRetry = null
  return pending && currentError === pending.error ? pending.run : null
}

let pendingSeq = 0
export function nextPendingMessageId(): string {
  pendingSeq += 1
  return `${PENDING_PREFIX}${pendingSeq}`
}

export const PENDING_PREFIX = 'pending_'

export const PANEL_WIDTH_KEY = 'image-playground.agent_panel_width'

/**
 * 用第一句话给项目起的名字。
 *
 * 附图的哨兵（`[image N]`）是发给模型的坐标，不是用户写的字，留在标题里只会变成
 * 「把[image 1]改成」这种半截话。全是附图、一个字没写的那条返回空串，标题仍等 Agent 取。
 *
 * 直接删而不是换成空格：中文句子里哨兵两侧没有空格，换成空格会留下「把 和 换成」；
 * 英文句子里它本来就被空格夹着，删掉多出来的那个由后面的合并收掉。
 */
export function firstMessageTitle(text: string): string {
  return stripTitleMarkdown(text)
    .replace(/\[image\s+\d+\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PROJECT_NAME_MAX_LENGTH)
}

/** 停止请求没拿到响应时，连同第一次一共发这么多次。 */
export const STOP_ATTEMPTS = 3
/**
 * 停止已经答应下来、轮的终帧还没到时，紧接着发出的那一句最多等这么久。等到了就起新的一轮，
 * 等不到就按当时的状态走（挂成排队消息，服务端收尾后照样处理），不把用户卡在这里。
 */
export const ABORT_SETTLE_GRACE_MS = 2_000

/**
 * 服务端在起轮时把首句标题交给小模型改写，改完不另行通知。首轮收尾读到的多半还是首句，
 * 所以隔这么久再补拉一次会话列表，项目名跟着一起更新。只补这一次，不轮询。
 */
const DEFAULT_TITLE_REWRITE_MS = 4_000
let titleRewriteMs = DEFAULT_TITLE_REWRITE_MS

/** 测试注入点；不传恢复真实节奏。 */
export function setAgentTitleRewriteDelayForTesting(ms?: number): void {
  titleRewriteMs = ms ?? DEFAULT_TITLE_REWRITE_MS
}

export function getTitleRewriteMs(): number {
  return titleRewriteMs
}

/**
 * 换会话时要清掉的一切：属于上一个会话的消息、页脚、排队、草稿卡上改过的字、任务进度、
 * 工具起跑时刻、重试被拒盖在占位上的那一层，连同断线提示与上一次的报错。
 * 返回的是一份补丁，调用方一次 `set` 下去：任何一次渲染都不能看见「消息已清、会话还是旧的」。
 * 运行卡来源要在这次 `set` 返回之后再释放，订阅者不能先看见旧消息配上已经清掉的来源。
 */
export const sessionReset = (conversationId: string | null): Partial<AgentState> => {
  return {
    conversationId,
    messages: [],
    turns: {},
    queue: [],
    promptDrafts: {},
    jobProgress: {},
    toolStartedAt: {},
    retryRefusals: {},
    ...IDLE_TURN_FIELDS,
    activeTurn: null,
    error: null,
    errorDiagnostic: null,
    historyCached: false,
    historyLoading: false,
    historyFailed: false,
    returnedMessagesPending: false,
    returnedMessagesError: null,
  }
}

export function readPanelWidth(): number {
  const raw = Number(safeLocalStorage.getItem(PANEL_WIDTH_KEY))
  if (Number.isFinite(raw) && raw > 0) return clampPanelWidth(raw)
  // 窄桌面默认最多占视口四成；用户主动拖过的宽度不被新默认值覆盖。
  return clampPanelWidth(
    Math.min(PANEL_DEFAULT_WIDTH, (globalThis.innerWidth || Number.POSITIVE_INFINITY) * 0.4),
  )
}

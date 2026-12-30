import type {
  AgentActiveTurnView,
  AgentBackgroundJobProgress,
  AgentConversationView,
  AgentMessageView,
  AgentMode,
  AgentQueuedMessageView,
  AgentThinkingDepth,
  AgentToolErrorCode,
  AgentTurnReference,
  ProjectKind,
} from '@image-playground/shared'
import type { StoreApi } from 'zustand'
import type { DraftSubmissionInput } from '../lib/draftSubmission'
import type { BatchDeleteProjectsResult } from '../lib/projectLifecycle'
import type { AgentRetryRefusal } from '../lib/retry'
import type { TurnSubmissionReplay, UnsentTurnSubmission } from '../lib/turnSubmission'
import type {
  AgentImageActionStep,
  AgentPanelMessage,
  AgentPanelTab,
  AgentTurnFooter,
  AgentTurnStatus,
  ReturnedMessagesErrorCode,
} from '../types'

/**
 * 确认一张草稿卡的结局。界面只按它在卡上说一句话、给一个出路（ADR 0006），不读服务端文字：
 *
 * - `refused`：服务端拒了这次提交（积分不够、没登录、参数不成立……），码即出路。
 * - `gone`：这条消息不在了（换了账号、会话已删）。
 * - `notConfirmable`：它已经不是待确认的草稿（别处确认过、草稿过期）。
 * - `drafting`：拟它的那一轮还在跑（计划还没拟完），这时不交确认；那一轮结束后再点即可。
 * - `failed`：请求本身没成（断网、超时、服务端出错），原样再点一次即可。
 */
export type AgentPromptConfirmResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly reason: 'refused' | 'gone' | 'notConfirmable' | 'drafting' | 'failed'
      readonly code?: AgentToolErrorCode
    }

export interface AgentState {
  thinkingDepth: AgentThinkingDepth | 'auto'
  setThinkingDepth(depth: AgentThinkingDepth | 'auto'): void
  /**
   * 直接出图：生成工具拟好稿当场提交，不再逐张等确认（`AgentTurnParams.autoSubmit`）。
   * 与思考档位同属本机偏好，起轮时随参数快照送到服务端。没记下过选择时为开。
   */
  autoSubmit: boolean
  setAutoSubmit(autoSubmit: boolean): void
  /** 智能体模式用「智能」选模型。图片生成模式始终用当前模型，不读这个开关。 */
  modelAuto: boolean
  setModelAuto(modelAuto: boolean): void
  /**
   * 这个会话此刻在做什么。输入框上的开关是它的唯一写入口，草稿仍然负责持久化；
   * 放在 store 里是因为「代用户发一轮」的入口（澄清作答等）看不见输入框，
   * 而 mode 不落库，服务端也无从替它们补。
   */
  mode: AgentMode
  setMode(mode: AgentMode): void
  open: boolean
  tab: AgentPanelTab
  conversationId: string | null
  conversations: AgentConversationView[]
  messages: AgentPanelMessage[]
  turns: Record<string, AgentTurnFooter>
  turn: AgentTurnStatus
  stopping: boolean
  /** 跟着的那一轮断了流、正在续播：面板顶部据此出断线提示。 */
  reconnecting: boolean
  /** 正在跟的那一轮；中止与插话都指向它。 */
  activeTurn: AgentActiveTurnView | null
  /** 智能体忙时发出、服务端还排着的消息，按处理顺序。 */
  queue: AgentQueuedMessageView[]
  error: string | null
  errorDiagnostic: Record<string, unknown> | null
  loaded: boolean
  /** The displayed history has not yet been reconciled with the server. */
  historyCached: boolean
  historyLoading: boolean
  historyFailed: boolean
  returnedMessagesPending: boolean
  returnedMessagesError: ReturnedMessagesErrorCode | null
  /** 对话面板宽度（CSS 像素），用户拖过就记住。 */
  panelWidth: number
  /**
   * 后台任务此刻的进度（排队还是在生成、何时受理），按结果卡的 messageId 索引。
   * 来自服务端的任务表，所以刷新、换设备后看到的阶段与已用时间不变。
   */
  jobProgress: Readonly<Record<string, AgentBackgroundJobProgress>>
  /**
   * 工具起跑的时刻，按结果卡的 messageId 索引：服务端盖在 `toolStart` 上的那个，旧记录才是本机
   * 看到的时刻。服务端还没报后台任务进度时拿它算已用时间。
   */
  toolStartedAt: Readonly<Record<string, number>>
  /**
   * 一次重试被拒（积分不够、没登录……）后，那个失败占位该给的出路，按占位 id 索引。本机占位
   * 直接把码写进占位；云端占位的失败状态归服务端，本机不能改写云端文档，只能在这里盖一层。
   * 带着被拒时占位所属的云端任务：占位被别处的重试换过之后，这一层不再作数。
   */
  retryRefusals: Readonly<Record<string, AgentRetryRefusal>>
  /**
   * 待确认的草稿卡上，用户此刻改到的提示词，按那张卡的 messageId 索引。卡会随着切页签、
   * 收起面板卸载，改过的字放在这里才不会没了；确认成交或换会话时清掉。
   * 缺席即还没动过，界面显示模型拟的那份。
   */
  promptDrafts: Readonly<Record<string, string>>

  setOpen(open: boolean): void
  setTab(tab: AgentPanelTab): void
  setPanelWidth(width: number): void
  /** 读回会话列表与上次那个会话的消息，并挂回仍在进行的那一轮。 */
  load(): Promise<void>
  refreshConversations(): Promise<void>
  followBatchWake(conversationId: string, batchId: string, version: number): void
  /** 画布节点运行的结局交上之后，接住智能体被唤醒的那一轮；跳过时卡上说明原因。 */
  followStageRunWake(conversationId: string, authorizationId: string): void
  selectConversation(conversationId: string): Promise<void>
  deleteConversation(conversationId: string): Promise<void>
  startNewConversation(): void
  retryHistory(): Promise<void>
  /** 画布类型建项目时定死：视频入口建视频画布，其余入口建图片画布。 */
  createProject(
    kind?: ProjectKind,
    reuseEmpty?: boolean,
    experience?: 'chat' | 'canvas',
    sourceProjectId?: string,
  ): Promise<boolean>
  selectProject(projectId: string, isCurrent?: () => boolean): Promise<boolean>
  deleteProject(projectId: string): Promise<boolean>
  deleteProjects(projectIds: readonly string[]): Promise<BatchDeleteProjectsResult>
  /** onAccepted 只在服务端接收后触发，输入框此时才清掉已提交草稿。 */
  send(
    text: string,
    references?: readonly AgentTurnReference[],
    onAccepted?: () => void,
    /** 这一轮要创作什么；缺席即沿用会话此刻的那个。插话不带它——mode 是起轮时定下的。 */
    mode?: AgentMode,
    /**
     * 这条消息的客户端 id。刷新后重发本机存着的那条时带上原来的那个：服务端按它认出是
     * 同一条，不会排第二次，也不会重复扣费。缺席即新生成一个。
     */
    clientMessageId?: string,
    /** 仅供本机未确认消息重发：沿用首次发话的画布与设置。 */
    replay?: TurnSubmissionReplay,
    /** 快捷编辑在校验遮罩能力时固定的模型，避免上传期间切换模型造成校验与起轮不一致。 */
    modelOverride?: string,
    /**
     * 服务端没收下（拒收、断网、撤回）时把这句话交还给发送方自己的草稿；返回是否已落盘。
     * 首屏交接用它把话放回新项目的输入框，而不是只留在补发日志里、输入框却空着。
     */
    onUnsent?: (submission: UnsentTurnSubmission, quiet?: boolean) => Promise<boolean>,
  ): Promise<void | 'cancelled'>
  /**
   * 不管输入框此刻是不是「图片生成」，这一句都交给智能体：给智能体听的请求句（如改图卡的「再次生成」）
   * 在直出模式下会被原样当成提示词。其余同 `send`。
   */
  sendThroughAgent(text: string, mode?: AgentMode): Promise<void | 'cancelled'>
  submitDraft(input: DraftSubmissionInput): Promise<void>
  abort(): Promise<void>
  retryReturnedMessages(): Promise<void>
  /** 撤回一条排队消息；它已经被处理了就照实说。 */
  withdrawQueued(queueId: string): Promise<void>
  /** 把一条排队消息升级为插话：插进正在跑的那一轮，在它下一个动作边界生效。 */
  interjectQueued(queueId: string): Promise<void>
  /** 产物没能落下去（画布已离开等）时，由用户把那张结果卡的产出放进画布。 */
  placeOnCanvas(messageId: string): Promise<void>
  appendImageAction(step: AgentImageActionStep): void
  patchImageAction(id: string, patch: Partial<Omit<AgentImageActionStep, 'kind' | 'id'>>): void
  dismissImageAction(id: string): void
  /**
   * 单独取消这张结果卡提交的后台任务；服务端按原桶退回，卡随即换成取消后的结局。
   * 还在重试队列里排着的重试记录也走这里：撤回它，失败占位保持原来那次失败。
   */
  cancelJob(messageId: string): Promise<void>
  /**
   * 单张重试：按那张失败卡起跑时的参数重出一张，不经对话模型。结果落回 `placeholderId`
   * 那个失败占位；对话末尾追加一条重试记录。`generationId` 是云端占位此刻挂着的那次生成。
   * 占位真正换成生成中（云端项目要等文档拉回来）之后才兑现，调用方据此一直按住按钮。
   * 排在别的重试后面时当场兑现：占位保持失败并标着排队中。兑现为 false 即这次重试被拒。
   */
  retry(messageId: string, placeholderId?: string, generationId?: string): Promise<boolean>
  /**
   * 一键补齐：这张失败卡在画布上剩下的失败占位（还没有排着、在跑或已补上的重试）逐个重试。
   * 第一条当场提交，其余进服务端的重试队列依次执行。
   */
  retryRemaining(messageId: string): Promise<void>
  /** 草稿卡上改提示词：只留在本机，确认时才提交。 */
  setPromptDraft(messageId: string, prompt: string): void
  /**
   * 确认一张草稿卡：把这份提示词原样交给服务端提交生成任务，面板换上提交之后的那张卡，
   * 并接着等任务结果。重复点击、多标签页同时确认都只会有一个任务。
   */
  /** `continued`：服务端接着确认门拦下的那一轮起了续跑，面板跟进那一轮的流。 */
  acceptGenerationReceipt(conversationId: string, view: AgentMessageView, continued?: boolean): void
  confirmPrompt(messageId: string, prompt: string): Promise<AgentPromptConfirmResult>
  /**
   * 按面板上的先后逐张确认所有待确认草稿。一张被拒（余额不够、没登录）就停下，
   * 不刷出一串同样的错；返回停下之前成交的张数与那个出路。
   */
  confirmAllPrompts(): Promise<{ confirmed: number; failure: AgentPromptConfirmResult | null }>
}

export type AgentSet = StoreApi<AgentState>['setState']
export type AgentGet = StoreApi<AgentState>['getState']
export type AgentStoreApi = StoreApi<AgentState>

import type { AppMode } from '../lib/appPaths'
import type { ClientProfile } from '../lib/channels/types'
import type { PlatformGenerationRow } from '../lib/platformGenerations'
import type { SlotValues } from '../lib/promptSlots'
import type { ReferenceAdmission, ReplaceOptions } from '../lib/referenceDraft'
import type {
  AppSettings,
  InputImage,
  MaskDraft,
  MaskEditorSession,
  TaskOrigin,
  TaskParams,
  TaskRecord,
} from '../types'

export type ProjectCreationTarget = 'generate' | 'chat' | 'video'

// ===== Store 类型 =====

export interface AppState {
  // 设置
  settings: AppSettings
  setSettings: (s: Partial<AppSettings>) => void

  // 输入
  prompt: string
  setPrompt: (p: string) => void
  slotValues: SlotValues
  setSlotValues: (name: string, values: string[]) => void
  inputImages: InputImage[]
  /**
   * 往参考图条里附一组图：整组落地或整组不落，被拒的理由已经提示过。返回每张图在条里的
   * 序号（按入参顺序，已在条里的复用原序号），被拒时返回 null。
   * 准入默认按当前模型算、意图按「附图」算；图不是给当前模型用的（首屏交给画布第一轮）、
   * 或者这一次是拿图去改（`intent: 'edit'`），由调用方自己给一份。
   */
  attachInputImages: (
    images: readonly InputImage[],
    admission?: ReferenceAdmission,
  ) => number[] | null
  removeInputImage: (idx: number) => void
  clearInputImages: () => void
  /** 批量生图模式「共用参考」区：每条遍历任务都会附带这一组固定参考图（最多 15 张）。 */
  batchSharedImages: InputImage[]
  attachBatchSharedImages: (
    images: readonly InputImage[],
    admission?: ReferenceAdmission,
  ) => number[] | null
  removeBatchSharedImage: (idx: number) => void
  clearBatchSharedImages: () => void
  promoteInputImageToShared: (
    loopIdx: number,
  ) => { sharedIndex: number; mentionIndex: number; image: InputImage } | null
  demoteSharedImageToInput: (
    sharedIdx: number,
  ) => { image: InputImage; hadCitation: boolean } | null
  /** 跨区拖拽 / `@` 自动归类后的可撤销提示条（不持久化）。 */
  batchZoneNotice: {
    message: string
    snapshot: {
      prompt: string
      inputImages: InputImage[]
      batchSharedImages: InputImage[]
      createTarget?: AppState['createTarget']
      maskDraft?: MaskDraft | null
    }
  } | null
  setBatchZoneNotice: (notice: AppState['batchZoneNotice']) => void
  undoBatchZoneNotice: () => void
  /** 整条换掉。带上 `prompt` 就是连提示词一起换，两件事在同一次写入里完成。 */
  replaceInputImages: (imgs: InputImage[], options?: ReplaceOptions) => void
  moveInputImage: (fromIdx: number, toIdx: number) => void
  maskDraft: MaskDraft | null
  setMaskDraft: (draft: MaskDraft | null) => void
  clearMaskDraft: () => void
  maskEditorImageId: string | null
  setMaskEditorImageId: (id: string | null) => void
  /** 非 composer 的调用方开的编辑会话；为 null 时编辑器按 composer 的老路走。 */
  maskEditorSession: MaskEditorSession | null
  openMaskEditorSession: (imageId: string, session: MaskEditorSession) => void

  // 参数
  params: TaskParams
  setParams: (p: Partial<TaskParams>) => void

  // 任务列表：只有本机自己跑的那些。平台记录是缓存，见 `lib/platformGenerations`。
  tasks: TaskRecord[]
  setTasks: (t: TaskRecord[]) => void
  platformGenerations: PlatformGenerationRow[]
  setPlatformGenerations: (rows: PlatformGenerationRow[]) => void

  // 搜索和筛选
  searchQuery: string
  setSearchQuery: (q: string) => void
  filterStatus: 'all' | 'running' | 'done' | 'error'
  setFilterStatus: (status: AppState['filterStatus']) => void
  filterFavorite: boolean
  setFilterFavorite: (f: boolean) => void

  // 多选
  selectedTaskIds: string[]
  setSelectedTaskIds: (ids: string[] | ((prev: string[]) => string[])) => void
  toggleTaskSelection: (id: string, force?: boolean) => void
  clearSelection: () => void

  // UI
  /** 当前会话的顶层页面；每次打开应用从工作台开始，不持久化或跨设备同步。 */
  appMode: AppMode
  setAppMode: (mode: AppMode) => void
  /**
   * 首屏输入框把这句话交给谁：`generate` 直接出图；`canvas` 新建一个画布项目、打开它，
   * 把这句话和参考图作为第一轮发给智能体。只是首屏的一个开关，不落盘。
   */
  projectCreationTargets: Record<string, 'generate' | 'chat' | 'video'>
  creationSelections: Partial<
    Record<'generate' | 'chat', { params: TaskParams; profileId: string; model: string }>
  >
  createTarget: 'generate' | 'batch' | 'chat' | 'canvas' | 'video'
  setCreateTarget: (target: 'generate' | 'batch' | 'chat' | 'canvas' | 'video') => void
  /** 图片生成档：多张参考图各自用同一句提示词生成，而不是合成一次。 */
  batchGenerate: boolean
  setBatchGenerate: (on: boolean) => void
  /**
   * 侧栏此刻摊开还是收起。`null` 表示按入口默认：首页与对话摊开，画布收起。
   * 用户按折叠键就写成明确的开或关，换入口时回到默认。
   */
  sidebarExpanded: boolean | null
  toggleSidebar: () => void
  /**
   * 「工作台图片 → 创作模式画布」一次性 handoff 队列（不持久化）：browse 卡片点「送入画布」
   * 时暂存待放入的 dataUrl，切到 create 后由画布 onMount 消费。是内存传递，跨刷新不复现。
   */
  pendingCanvasImages: Array<string | { dataUrl: string; groupId?: string }>
  queueCanvasImages: (images: Array<string | { dataUrl: string; groupId?: string }>) => void
  consumeCanvasImages: () => Array<string | { dataUrl: string; groupId?: string }>
  detailTaskId: string | null
  setDetailTaskId: (id: string | null) => void
  lightboxImageId: string | null
  lightboxImageList: string[]
  setLightboxImageId: (id: string | null, list?: string[]) => void
  showSettings: boolean
  setShowSettings: (v: boolean) => void
  /** 新人引导：第一次访问、还没生成过图时在 Header 灵感库按钮上引出气泡。 */
  inspirationCoachDismissed: boolean
  dismissInspirationCoach: () => void
  /** 素材与模板引导：出现即持久化为不再自动展示，本次气泡由 Header 本地状态控制。 */
  libraryCoachDismissed: boolean
  dismissLibraryCoach: () => void
  libraryPanelOpened: boolean
  markLibraryPanelOpened: () => void
  /** 参考图缩略图上方的一次性提示，出现过就不再出现。 */
  assetHintShown: boolean
  markAssetHintShown: () => void
  /** 用户手动置顶的灵感 id 列表；顺序 = pin 顺序（最近 pin 的在前）。 */
  pinnedInspirationIds: string[]
  /** toggle 置顶状态：未 pin → pin（插到最前）；已 pin → unpin。 */
  toggleInspirationPin: (id: string) => void

  // Toast
  toast: { message: string; type: 'info' | 'success' | 'error' } | null
  showToast: (message: string, type?: 'info' | 'success' | 'error') => void

  // Confirm dialog
  confirmDialog: {
    title: string
    message: string
    confirmText?: string
    cancelText?: string
    showCancel?: boolean
    icon?: 'info' | 'copy'
    minConfirmDelayMs?: number
    messageAlign?: 'left' | 'center'
    tone?: 'danger' | 'warning'
    action: () => void
    cancelAction?: () => void
  } | null
  setConfirmDialog: (d: AppState['confirmDialog']) => void
}

export type ConfirmDialog = NonNullable<AppState['confirmDialog']>

export interface PreparedSubmission {
  /** 冻结的配置；提交前仍重新检查当前身份和模型准入。 */
  profile?: ClientProfile
  prompt: string
  inputImages: InputImage[]
  params: TaskParams
  /** 槽位值；省略即按字面提交。 */
  slotValues?: SlotValues
  maskDraft?: MaskDraft | null
  mask?: { imageId: string; targetImageId: string } | null
  /** 提交所用的 API 配置；省略用当前活动配置。 */
  profileId?: string
  modelId?: string
  /** 幂等键；只在本次提交恰好产出一条任务时生效。 */
  clientRequestId?: string
  /** 归属信息（套 / 镜头）；零散提交不带。 */
  origin?: TaskOrigin
  /**
   * 逐张生成：每张遍历原图各发一条任务、各出 1 张，同一句提示词；这批任务折成「我的作品」里的一组。
   * 与遮罩、`origin` 互斥。
   */
  eachImage?: true
  /** 逐张生成时每条任务都会附带的共用参考图（紧跟在当前遍历原图后面）。 */
  sharedImages?: InputImage[]
}

/**
 * 显式参数提交入口，composer 与套内逐镜提交共用：归一化、槽位展开、数量分发、
 * 落库并发起，返回创建的任务 id。提交校验只在这一处；composer 的状态回写与收尾在 submitTask 里。
 */
export interface PreparedSubmissionOptions {
  signal?: AbortSignal
  isCurrent?: () => boolean
  pendingId?: string
  sourcePath?: string
  ownerScope?: string
  template?: true
  onConfirmationPending?: (pending: boolean) => void
  onLoginQueued?: () => void
  /** 服务端受理或提交失败后决议，不等出图结束。创作页提交按钮锁到这一刻。 */
  onAcknowledged?: (ack: Promise<void>) => void
}

export type CanvasProfileSnapshot = Pick<
  TaskRecord,
  'apiProvider' | 'apiProfileId' | 'apiProfileName' | 'apiModel'
>

/** 清空数据选项 */
export interface ClearOptions {
  clearConfig?: boolean
  clearTasks?: boolean
}

/** 导出选项 */
export interface ExportOptions {
  exportConfig?: boolean
  exportTasks?: boolean
}


/** 导入选项 */
export interface ImportOptions {
  importConfig?: boolean
  importTasks?: boolean
}


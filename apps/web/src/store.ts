/**
 * 工作台主 store 薄门面（ADR 0036 Wave 5）：
 * 保持全部历史公开导出路径不变，内部按无环分层拆分为 `store/*` 子模块：
 * - `store/types.ts`：状态、提交与数据导入导出类型
 * - `lib/imageCache.ts`：图片/缩略图内存缓存与文件/URL 入库（底层公共能力）
 * - `store/persistence.ts`：导航元数据、持久化筛选与恢复合并
 * - `store/state.ts`：Zustand store、依赖反转端口注册、确认弹窗与平台详情水合
 * - `store/taskProfile.ts`：任务 profile/参数/错误辅助与云端引用本地化
 * - `store/generation.ts`：初始化、提交管线、工作台 sink/report 与目录续跑
 * - `store/taskOperations.ts`：复用、重试、编辑、画布放置、收藏与删除
 * - `store/dataTransfer.ts`：清空、导出 ZIP 与导入
 */

export { APP_MODES, type AppMode } from './lib/appPaths'
export {
  blobToDataUrl,
  ensureImageCached,
  ensureImageThumbnailCached,
  getCachedImage,
  refreshImageThumbnail,
  storeImageFromFile,
  storeImageFromUrl,
  subscribeImageThumbnail,
} from './lib/imageCache'
export { clearData, exportData, importData } from './store/dataTransfer'
export { initStore, submitPrepared, submitTask } from './store/generation'
export {
  APP_MODE_LABELS,
  defaultSidebarExpanded,
  getPersistedState,
  isWorkbenchMode,
  NAV_APP_MODES,
} from './store/persistence'
export { confirmDialogAsync, updateTaskInStore, useStore } from './store/state'
export {
  addCompletedCanvasTask,
  editImageInComposer,
  editOutputImage,
  materializeRemoteTask,
  removeMatchingWorks,
  removeMultipleTasks,
  removeTask,
  removeTaskOutput,
  retryTask,
  reuseConfig,
  sendTaskToCanvas,
  setTasksFavorite,
  syncLocalFavorites,
} from './store/taskOperations'
export {
  getTaskApiProfile,
  isModelAvailableForProfile,
  markInterruptedOpenAIRunningTasks,
} from './store/taskProfile'
export type {
  AppState,
  CanvasProfileSnapshot,
  ClearOptions,
  ExportOptions,
  ImportOptions,
  PreparedSubmission,
  PreparedSubmissionOptions,
} from './store/types'
export {
  type PreparedVideoSubmission,
  submitPreparedVideo,
  submitVideoTask,
} from './store/videoGeneration'

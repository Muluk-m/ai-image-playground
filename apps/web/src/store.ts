import type { GenerationDetail } from '@image-playground/shared'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { accountRequired, requireAccount } from './auth/loginPrompt'
import { discardPendingSubmission, queuePendingSubmission } from './auth/pendingSubmission'
import { projectExperience } from './features/canvas/lib/projectRepository'
import { readProjectRoute } from './features/canvas/lib/projectRoute'
import { useCanvasProjectStore } from './features/canvas/projectStore'
import { describeError, i18next, UserFacingError } from './i18n'
import {
  type ApiProfile,
  clientProfileToApiProfile,
  createBuiltinEdgeProfile,
  DEFAULT_SETTINGS,
  getActiveApiProfile,
  mergeImportedSettings,
  normalizeSettings,
  validateClientProfile,
} from './lib/apiProfiles'
import { isChangelogPath, isCliConnectPath, pathAppMode } from './lib/appPaths'
import { registerAppStorePort } from './lib/appStorePort'
import { accountScope, STORE_PERSIST_KEY, scopedLocalStorage } from './lib/authScope'
import {
  BATCH_GENERATE_CONCURRENCY,
  BATCH_GENERATE_MAX,
  batchPerImage,
  batchSharedAdmission,
  clearBatchSharedImagesFromDraft,
  demoteSharedImageToLoop,
  mergeDraftFromBatchMode,
  oversizedReferenceIndexes,
  oversizedReferenceMessage,
  promoteLoopImageToShared,
  quickGenerateAdmission,
  removeBatchSharedImageFromDraft,
  splitDraftForBatchMode,
} from './lib/batchGenerate'
import { validateMaskMatchesImage } from './lib/canvasImage'
import { ensureChannelsLoaded } from './lib/channels/bootstrapChannels'
import { channelsSettled, subscribeChannels } from './lib/channels/channelStore'
import { getProfileModels, updateSelectedModel } from './lib/channels/profileSelectors'
import { getPublicChannels } from './lib/channels/publicChannels'
import type { ClientProfile } from './lib/channels/types'
import { isVideoModeAvailable } from './lib/channels/videoChannels'
import { mediaIdentity, resolveMediaSource } from './lib/cloudMedia'
import { composerMaskSession } from './lib/composerMaskSession'
import { compressInputImageDataUrls } from './lib/compressInputImage'
import { createConcurrencyLimit } from './lib/concurrencyLimit'
import {
  CURRENT_THUMBNAIL_VERSION,
  clearImages,
  clearTasks as dbClearTasks,
  deleteTask as dbDeleteTask,
  deleteImage,
  getAllImageIds,
  getAllImages,
  getAllTasks,
  getImage,
  getImageThumbnail,
  getReferencedImageIds,
  getStoredFreshImageThumbnail,
  hashDataUrl,
  putImage,
  putImageThumbnail,
  putTask,
  storeImage,
} from './lib/db'
import { markFeatureSeen } from './lib/featureDiscovery'
import {
  activityFromRecord,
  applyGenerationActivity,
  type GenerationEvent,
  generationActivityMachine,
  isGenerationOpen,
  projectGenerationActivity,
  reportEvent,
} from './lib/generationActivity'
import {
  type GenerationReport,
  type GenerationSink,
  resumeGeneration,
  startGeneration,
} from './lib/generationJob'
import { markHistoryReady } from './lib/historyReady'
import { IMAGE_FETCH_CORS_HINT, bytesToDataUrl as sharedBytesToDataUrl } from './lib/imageApiShared'
import { compressUploadFiles } from './lib/imageFiles'
import { orderInputImagesForMask } from './lib/mask'
import { writeModeAddress } from './lib/navigation/address'
import { getChangedParams, normalizeParamsForSettings } from './lib/paramCompatibility'
import { placeCloudGeneration } from './lib/placeCloudGeneration'
import {
  cloudReuseSourceFromGeneration,
  dropPlatformGeneration,
  dropPlatformGenerationOutput,
  isPlatformGeneration,
  loadPlatformGenerations,
  type PlatformGenerationRow,
  promptFromGeneration,
  refreshPlatformGeneration,
  setPlatformFavorite,
  watchPlatformGeneration,
} from './lib/platformGenerations'
import { remapImageMentions, replaceImageMentionsForApi } from './lib/promptImageMentions'
import {
  expandPromptSlots,
  getSubmissionImageCount,
  getUnfilledPromptSlots,
  MAX_BATCH_IMAGES,
  type SlotValues,
} from './lib/promptSlots'
import {
  attachReferences,
  moveReference,
  type ReferenceAdmission,
  type ReplaceOptions,
  referenceAdmission,
  referenceRefusalMessage,
  removeReference,
  replaceReferences,
} from './lib/referenceDraft'
import {
  deleteRemoteGeneration,
  deleteRemoteGenerationOutput,
  mediaRef,
  readRemoteGeneration,
} from './lib/remoteGenerations'
import { cloudReuseSourceFromTask, reuseCloudGeneration } from './lib/reuseCloudGeneration'
import { batchAttempts } from './lib/setHistory'
import { watchSubmissionContext } from './lib/submissionContext'
import { noteUserSubmittedTasks } from './lib/submittedTaskAttention'
import { readPendingChanges, writePendingChanges } from './lib/sync/pending'
import { taskErrorTypeOf } from './lib/taskError'
import {
  createTransparentOutputMeta,
  getTransparentRequestParams,
  removeKeyedBackgroundFromDataUrl,
  type TransparentOutputMeta,
} from './lib/transparentImage'
import type {
  AppSettings,
  ExportData,
  InputImage,
  MaskDraft,
  MaskEditorSession,
  TaskOrigin,
  TaskParams,
  TaskRecord,
} from './types'
import { DEFAULT_PARAMS } from './types'

// ===== Image cache =====
// 内存缓存，id → dataUrl。只保留少量最近使用图片，避免大量 4K data URL 常驻内存。

const imageCache = new Map<string, string>()
const thumbnailCache = new Map<
  string,
  { dataUrl: string; width?: number; height?: number; thumbnailVersion?: number }
>()
const thumbnailBackfillIds = new Map<string, 'visible' | 'background'>()
const thumbnailBackfillRunningIds = new Set<string>()
const thumbnailSubscribers = new Map<
  string,
  Set<(thumbnail: { dataUrl: string; width?: number; height?: number }) => void>
>()
let thumbnailBackfillScheduled = false
const MAX_IMAGE_CACHE_ENTRIES = 8
const MAX_THUMBNAIL_CACHE_ENTRIES = 80
const MAX_THUMBNAIL_BACKFILL_CONCURRENT = 4
/** 任务文案在写进任务那一刻才求值：模块级常量会被之后的语言切换甩在身后。 */
function createOpenAIInterruptedError() {
  return i18next.t('task.interrupted', { ns: 'store' })
}

function createOpenAITimeoutError(timeoutSeconds: number) {
  return i18next.t('task.timeout', { ns: 'store', timeoutSeconds })
}

export function getCachedImage(id: string): string | undefined {
  const dataUrl = imageCache.get(id)
  if (dataUrl) {
    imageCache.delete(id)
    imageCache.set(id, dataUrl)
  }
  return dataUrl
}

function cacheImage(id: string, dataUrl: string) {
  imageCache.delete(id)
  imageCache.set(id, dataUrl)
  while (imageCache.size > MAX_IMAGE_CACHE_ENTRIES) {
    const oldestKey = imageCache.keys().next().value
    if (oldestKey == null) break
    imageCache.delete(oldestKey)
  }
}

interface StoredGeneratedImagesResult {
  outputIds: string[]
  outputDataUrls: string[]
  transparentOriginalImageIds?: string[]
}

/** 生成成功路径共用：输出图逐张写 image store 并回填内存缓存。 */
async function storeGeneratedImages(
  images: string[],
  task?: Pick<TaskRecord, 'transparentOutput'>,
  current?: () => boolean,
): Promise<StoredGeneratedImagesResult> {
  const outputIds: string[] = []
  const outputDataUrls: string[] = []
  const transparentOriginalImageIds: string[] = []

  for (const dataUrl of images) {
    if (current && !current()) throw new Error('account_changed')
    let outputDataUrl = dataUrl

    if (task?.transparentOutput) {
      const originalId = await storeImage(dataUrl, 'generated')
      cacheImage(originalId, dataUrl)
      try {
        outputDataUrl = await removeKeyedBackgroundFromDataUrl(dataUrl)
        transparentOriginalImageIds.push(originalId)
      } catch (err) {
        console.warn('transparent background post-processing failed, kept the raw output', err)
        outputIds.push(originalId)
        outputDataUrls.push(dataUrl)
        transparentOriginalImageIds.push('')
        continue
      }
    }

    const imgId = await storeImage(outputDataUrl, 'generated')
    if (current && !current()) throw new Error('account_changed')
    cacheImage(imgId, outputDataUrl)
    outputIds.push(imgId)
    outputDataUrls.push(outputDataUrl)
  }

  return {
    outputIds,
    outputDataUrls,
    transparentOriginalImageIds: transparentOriginalImageIds.length
      ? transparentOriginalImageIds
      : undefined,
  }
}

function getCachedThumbnail(id: string) {
  const thumbnail = thumbnailCache.get(id)
  if (thumbnail?.thumbnailVersion === CURRENT_THUMBNAIL_VERSION) {
    thumbnailCache.delete(id)
    thumbnailCache.set(id, thumbnail)
    return thumbnail
  }
  if (thumbnail) {
    thumbnailCache.delete(id)
  }
  return undefined
}

function cacheThumbnail(
  id: string,
  thumbnail: { dataUrl: string; width?: number; height?: number; thumbnailVersion?: number },
) {
  if (thumbnail.thumbnailVersion !== CURRENT_THUMBNAIL_VERSION) return
  thumbnailCache.delete(id)
  thumbnailCache.set(id, thumbnail)
  while (thumbnailCache.size > MAX_THUMBNAIL_CACHE_ENTRIES) {
    const oldestKey = thumbnailCache.keys().next().value
    if (oldestKey == null) break
    thumbnailCache.delete(oldestKey)
  }
}

export async function ensureImageCached(id: string): Promise<string | undefined> {
  const cached = getCachedImage(id)
  if (cached) return cached
  const rec = await getImage(id)
  if (rec) {
    cacheImage(id, rec.dataUrl)
    return rec.dataUrl
  }
  return undefined
}

export async function ensureImageThumbnailCached(
  id: string,
): Promise<{ dataUrl: string; width?: number; height?: number } | undefined> {
  const cached = getCachedThumbnail(id)
  if (cached) return cached

  const rec = await getStoredFreshImageThumbnail(id)
  if (!rec?.thumbnailDataUrl) {
    scheduleThumbnailBackfill([id], 'visible')
    return undefined
  }

  const thumbnail = {
    dataUrl: rec.thumbnailDataUrl,
    width: rec.width,
    height: rec.height,
    thumbnailVersion: rec.thumbnailVersion,
  }
  cacheThumbnail(id, thumbnail)
  return thumbnail
}

export function subscribeImageThumbnail(
  id: string,
  callback: (thumbnail: { dataUrl: string; width?: number; height?: number }) => void,
) {
  let subscribers = thumbnailSubscribers.get(id)
  if (!subscribers) {
    subscribers = new Set()
    thumbnailSubscribers.set(id, subscribers)
  }
  subscribers.add(callback)
  return () => {
    subscribers?.delete(callback)
    if (subscribers?.size === 0) thumbnailSubscribers.delete(id)
  }
}

/** 惰性取回素材图之后：把缩略图补出来，推给正在等它的卡片。 */
export function refreshImageThumbnail(id: string) {
  scheduleThumbnailBackfill([id], 'visible')
}

function notifyImageThumbnail(
  id: string,
  thumbnail: { dataUrl: string; width?: number; height?: number },
) {
  thumbnailSubscribers.get(id)?.forEach((callback) => callback(thumbnail))
}

function scheduleThumbnailBackfill(
  ids: Iterable<string>,
  priority: 'visible' | 'background' = 'background',
) {
  for (const id of ids) {
    if (getCachedThumbnail(id) || thumbnailBackfillRunningIds.has(id)) continue
    const currentPriority = thumbnailBackfillIds.get(id)
    if (!currentPriority || priority === 'visible') thumbnailBackfillIds.set(id, priority)
  }
  scheduleThumbnailBackfillTick()
}

function scheduleThumbnailBackfillTick() {
  if (thumbnailBackfillScheduled || thumbnailBackfillIds.size === 0) return
  thumbnailBackfillScheduled = true

  const run = () => {
    thumbnailBackfillScheduled = false
    // The tick can outlive its page, so a rejection here has nowhere to go.
    processNextThumbnailBackfill().catch((err) => {
      console.warn('thumbnail backfill scheduling failed', err)
    })
  }

  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(run, { timeout: 2_000 })
  } else {
    globalThis.setTimeout(run, 250)
  }
}

async function processNextThumbnailBackfill() {
  if (thumbnailBackfillRunningIds.size > 0) return

  const ids = await getNextThumbnailBackfillBatch()
  for (const id of ids) startThumbnailBackfill(id)

  if (thumbnailBackfillIds.size > 0) scheduleThumbnailBackfillTick()
}

async function getNextThumbnailBackfillBatch() {
  const candidates = getOrderedThumbnailBackfillIds().slice(0, MAX_THUMBNAIL_BACKFILL_CONCURRENT)
  if (candidates.length === 0) return []

  const sizes = await Promise.all(
    candidates.map(async (id) => {
      const image = await getImage(id)
      return { width: image?.width, height: image?.height }
    }),
  )
  const concurrency = getThumbnailConcurrencyForBatch(sizes)
  const selected = candidates.slice(0, concurrency)
  for (const id of selected) thumbnailBackfillIds.delete(id)
  return selected
}

function getOrderedThumbnailBackfillIds() {
  const visible: string[] = []
  const background: string[] = []
  for (const [id, priority] of thumbnailBackfillIds) {
    if (priority === 'visible') visible.push(id)
    else background.push(id)
  }
  return [...visible, ...background]
}

function getThumbnailConcurrencyForBatch(sizes: Array<{ width?: number; height?: number }>) {
  let maxMegapixels = 0
  for (const { width, height } of sizes) {
    if (!width || !height) return 1
    maxMegapixels = Math.max(maxMegapixels, (width * height) / 1_000_000)
  }
  const megapixels = maxMegapixels
  if (megapixels >= 8) return 1
  if (megapixels >= 4) return 2
  if (megapixels >= 2) return 3
  return 4
}

function startThumbnailBackfill(id: string) {
  thumbnailBackfillRunningIds.add(id)

  void (async () => {
    if (getCachedThumbnail(id)) return

    const thumbnail = await getImageThumbnail(id)
    if (thumbnail?.thumbnailDataUrl) {
      cacheThumbnail(id, {
        dataUrl: thumbnail.thumbnailDataUrl,
        width: thumbnail.width,
        height: thumbnail.height,
        thumbnailVersion: thumbnail.thumbnailVersion,
      })
      notifyImageThumbnail(id, {
        dataUrl: thumbnail.thumbnailDataUrl,
        width: thumbnail.width,
        height: thumbnail.height,
      })
    }
  })()
    .catch(() => {
      // Keep thumbnail generation best-effort; cards remain on placeholders if it fails.
    })
    .finally(() => {
      thumbnailBackfillRunningIds.delete(id)
      scheduleThumbnailBackfillTick()
    })
}

function orderImagesWithMaskFirst(
  images: InputImage[],
  maskTargetImageId: string | null | undefined,
) {
  if (!maskTargetImageId) return images
  const maskIdx = images.findIndex((img) => img.id === maskTargetImageId)
  if (maskIdx <= 0) return images
  const next = [...images]
  const [maskImage] = next.splice(maskIdx, 1)
  next.unshift(maskImage)
  return next
}

/** 一级入口四个：创作、探索、项目、资产。画布是项目的实例，不是导航项。 */
export const APP_MODES = ['image', 'canvas', 'explore', 'library', 'tools'] as const
export type AppMode = (typeof APP_MODES)[number]

/**
 * 取值时才翻译：模块加载那一刻语言可能还没切完，而写死的字面量在切换后也不会跟着变。
 * 消费方（侧栏）用 `useTranslation` 订阅语言变化，重渲染时会重新读到当前语言的标签。
 */
export const APP_MODE_LABELS: Record<AppMode, string> = {
  get image() {
    return i18next.t('appMode.image', { ns: 'store' })
  },
  get canvas() {
    return i18next.t('appMode.canvas', { ns: 'store' })
  },
  get explore() {
    return i18next.t('appMode.explore', { ns: 'store' })
  },
  get library() {
    return i18next.t('appMode.library', { ns: 'store' })
  },
  get tools() {
    return i18next.t('appMode.tools', { ns: 'store' })
  },
}

/** 侧栏顶部列的三项。画布不在这里：它是下面那段列表，「全部」才去项目页。 */
export const NAV_APP_MODES: readonly AppMode[] = ['image', 'explore', 'library', 'tools']

/** 工作台入口：主区铺满。侧栏开合见 `defaultSidebarExpanded`。 */
export function isWorkbenchMode(mode: AppMode): boolean {
  return mode === 'canvas'
}

/**
 * 侧栏没被手动开合时的默认：首页、对话和画布都摊开。
 * 收起只发生在用户自己折叠，或从列表里选了沉浸式打开。
 */
export function defaultSidebarExpanded(
  _appMode: AppMode,
  _experience: 'chat' | 'canvas' | null,
): boolean {
  return true
}

function currentSidebarExperience(): 'chat' | 'canvas' | null {
  const { projects, activeId } = useCanvasProjectStore.getState()
  const project = projects.find((one) => one.id === activeId)
  return project ? projectExperience(project) : null
}

export function getPersistedState(state: AppState) {
  const settings = normalizeSettings(state.settings)
  return {
    settings,
    params: state.params,
    ...(settings.persistInputOnRestart
      ? {
          prompt: state.prompt,
          slotValues: state.slotValues,
          inputImages: state.inputImages.map((img) => ({ id: img.id, dataUrl: '' })),
          ...(state.createTarget === 'batch'
            ? {
                createTarget: 'batch' as const,
                batchSharedImages: state.batchSharedImages.map((img) => ({
                  id: img.id,
                  dataUrl: '',
                })),
              }
            : {}),
          maskDraft: persistedMaskDraft(state),
        }
      : {}),
    inspirationCoachDismissed: state.inspirationCoachDismissed,
    libraryCoachDismissed: state.libraryCoachDismissed,
    libraryPanelOpened: state.libraryPanelOpened,
    assetHintShown: state.assetHintShown,
    pinnedInspirationIds: state.pinnedInspirationIds,
    projectCreationTargets: recentCreationTargets(state.projectCreationTargets),
  }
}

type ProjectCreationTarget = 'generate' | 'chat' | 'video'

/** 记住的会话创作模式上限：只留最近选过的这些，旧的让位，本地存储不随会话数增长。 */
const CREATION_TARGETS_KEPT = 200

/**
 * 每个会话选的创作模式（Agent／图片生成／视频生成）要跨刷新、跨进出会话留住；
 * 不然一刷新就回到 Agent，用户以为在图片生成里，发出去却走了智能体。
 */
function recentCreationTargets(
  targets: Readonly<Record<string, unknown>> | undefined,
): Record<string, ProjectCreationTarget> {
  if (!targets || typeof targets !== 'object') return {}
  const valid = Object.entries(targets).filter(
    (entry): entry is [string, ProjectCreationTarget] =>
      entry[1] === 'generate' || entry[1] === 'chat' || entry[1] === 'video',
  )
  return Object.fromEntries(valid.slice(-CREATION_TARGETS_KEPT))
}

/** 只有落进 IndexedDB 的遮罩才写进 localStorage，本体留空，启动时按 id 读回。 */
function persistedMaskDraft(state: AppState): MaskDraft | null {
  // 启动恢复还没结束时 store 里没有遮罩，这期间任何一次写盘都得把待恢复的引用原样留着，
  // 不然恢复前再刷新一次，IndexedDB 里的遮罩就成了孤图被清掉。用户自己设或清遮罩会先取消它。
  const draft = state.maskDraft ?? pendingPersistedMaskDraft
  if (!draft?.maskImageId) return null
  return { ...draft, maskDataUrl: '' }
}

/** 本地存储里读出的遮罩引用，等 initStore 读回本体后再进 store；先进 store 会被当成空遮罩提交。 */
let pendingPersistedMaskDraft: MaskDraft | null = null

function readPersistedMaskDraft(persisted: unknown): MaskDraft | null {
  if (!persisted || typeof persisted !== 'object') return null
  const { targetImageId, maskImageId, updatedAt } = persisted as Partial<MaskDraft>
  if (typeof targetImageId !== 'string' || typeof maskImageId !== 'string') return null
  return {
    targetImageId,
    maskImageId,
    maskDataUrl: '',
    updatedAt: typeof updatedAt === 'number' ? updatedAt : Date.now(),
  }
}

function normalizeSlotValues(persisted: unknown): SlotValues {
  if (!persisted || typeof persisted !== 'object') return {}
  return Object.fromEntries(
    Object.entries(persisted).flatMap(([name, values]) =>
      Array.isArray(values)
        ? [[name, values.filter((v): v is string => typeof v === 'string')]]
        : [],
    ),
  )
}

function mergePersistedState(persistedState: unknown, currentState: AppState): AppState {
  if (!persistedState || typeof persistedState !== 'object') return currentState

  const { profileModelCache: _droppedModelCache, ...persisted } =
    persistedState as Partial<AppState> & { profileModelCache?: unknown }
  const settings = normalizeSettings(persisted.settings ?? currentState.settings)
  const inputImages =
    settings.persistInputOnRestart && Array.isArray(persisted.inputImages)
      ? persisted.inputImages
      : []
  const persistedBatch = settings.persistInputOnRestart && persisted.createTarget === 'batch'
  const batchSharedImages =
    persistedBatch && Array.isArray(persisted.batchSharedImages) ? persisted.batchSharedImages : []
  const maskDraft = settings.persistInputOnRestart
    ? readPersistedMaskDraft(persisted.maskDraft)
    : null
  // 目标图不在恢复的参考图条里，这份遮罩就是孤儿：从源头丢掉，它的位图随后按孤图清理。
  pendingPersistedMaskDraft =
    maskDraft && inputImages.some((img) => img?.id === maskDraft.targetImageId) ? maskDraft : null
  return {
    ...currentState,
    ...persisted,
    settings,
    // 旧版本持久化的 params 可能缺新增字段，与 DEFAULT_PARAMS 合并补齐
    params: { ...DEFAULT_PARAMS, ...persisted.params, moderation: DEFAULT_PARAMS.moderation },
    inspirationCoachDismissed: Boolean(persisted.inspirationCoachDismissed),
    libraryCoachDismissed: Boolean(persisted.libraryCoachDismissed),
    libraryPanelOpened: Boolean(persisted.libraryPanelOpened),
    assetHintShown: Boolean(persisted.assetHintShown),
    pinnedInspirationIds: Array.isArray(persisted.pinnedInspirationIds)
      ? persisted.pinnedInspirationIds.filter((x): x is string => typeof x === 'string')
      : [],
    // 水合前这一次会话里已经选过的模式优先，盘上的只补没选过的会话。
    projectCreationTargets: {
      ...recentCreationTargets(persisted.projectCreationTargets),
      ...currentState.projectCreationTargets,
    },
    // Navigation belongs to this session, not saved settings or another device.
    appMode: currentState.appMode,
    createTarget: persistedBatch ? 'batch' : currentState.createTarget,
    prompt:
      settings.persistInputOnRestart && typeof persisted.prompt === 'string'
        ? persisted.prompt
        : '',
    inputImages,
    batchSharedImages,
    batchZoneNotice: null,
    slotValues: settings.persistInputOnRestart ? normalizeSlotValues(persisted.slotValues) : {},
    maskDraft: null,
  }
}

// ===== Store 类型 =====

interface AppState {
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

export const useStore = create<AppState>()(
  persist(
    (set, get) => ({
      // Settings
      settings: { ...DEFAULT_SETTINGS },
      setSettings: (s) => set((st) => ({ settings: normalizeSettings({ ...st.settings, ...s }) })),

      // Input
      prompt: '',
      setPrompt: (prompt) => set({ prompt, batchZoneNotice: null }),
      slotValues: {},
      setSlotValues: (name, values) =>
        set((s) => ({ slotValues: { ...s.slotValues, [name]: values } })),
      inputImages: [],
      attachInputImages: (images, admission) => {
        const { prompt, inputImages, settings, maskDraft, showToast } = get()
        // 没指定准入的入口（素材库、作品「用作参考」等）按快速生成输入框那一份：逐张生成放得下 50 张。
        const base = referenceAdmission(getActiveApiProfile(settings))
        const effective = admission ?? (maskDraft ? base : quickGenerateAdmission(base))
        const result = attachReferences({ prompt, references: inputImages }, images, effective)
        if (!result.ok) {
          showToast(referenceRefusalMessage(result.reason, effective.limit), 'error')
          return null
        }
        set({ inputImages: [...result.draft.references], batchZoneNotice: null })
        return [...result.indexes]
      },
      removeInputImage: (idx) =>
        set((s) => {
          if (s.createTarget === 'batch') {
            if (idx < 0 || idx >= s.inputImages.length) return s
            return {
              inputImages: s.inputImages.filter((_, i) => i !== idx),
              batchZoneNotice: null,
            }
          }
          const shouldClearMask = s.inputImages[idx]?.id === s.maskDraft?.targetImageId
          const draft = removeReference({ prompt: s.prompt, references: s.inputImages }, idx)
          return {
            inputImages: [...draft.references],
            prompt: draft.prompt,
            batchZoneNotice: null,
            ...(shouldClearMask ? { maskDraft: null, maskEditorImageId: null } : {}),
          }
        }),
      clearInputImages: () =>
        set((s) => {
          if (s.createTarget === 'batch') {
            return {
              inputImages: [],
              maskDraft: null,
              maskEditorImageId: null,
              batchZoneNotice: null,
            }
          }
          for (const img of s.inputImages) imageCache.delete(img.id)
          return {
            inputImages: [],
            prompt: replaceReferences({ prompt: s.prompt, references: s.inputImages }, []).prompt,
            maskDraft: null,
            maskEditorImageId: null,
            batchZoneNotice: null,
          }
        }),
      batchSharedImages: [],
      attachBatchSharedImages: (images, admission) => {
        const { batchSharedImages, settings, showToast } = get()
        const base = referenceAdmission(getActiveApiProfile(settings))
        const effective = admission ?? batchSharedAdmission(base)
        const result = attachReferences(
          { prompt: '', references: batchSharedImages },
          images,
          effective,
        )
        if (!result.ok) {
          showToast(referenceRefusalMessage(result.reason, effective.limit), 'error')
          return null
        }
        set({ batchSharedImages: [...result.draft.references], batchZoneNotice: null })
        return [...result.indexes]
      },
      removeBatchSharedImage: (idx) =>
        set((s) => {
          const next = removeBatchSharedImageFromDraft({
            prompt: s.prompt,
            batchSharedImages: s.batchSharedImages,
            sharedIndex: idx,
          })
          return {
            batchSharedImages: next.batchSharedImages,
            prompt: next.prompt,
            batchZoneNotice: null,
          }
        }),
      clearBatchSharedImages: () =>
        set((s) => {
          return {
            batchSharedImages: [],
            prompt: clearBatchSharedImagesFromDraft(s.prompt),
            batchZoneNotice: null,
          }
        }),
      promoteInputImageToShared: (loopIdx) => {
        const s = get()
        const mergeLimit = referenceAdmission(getActiveApiProfile(s.settings)).limit
        const result = promoteLoopImageToShared({
          inputImages: s.inputImages,
          batchSharedImages: s.batchSharedImages,
          loopIndex: loopIdx,
          mergeLimit,
        })
        if (!result.ok) {
          if (result.reason === 'overflow') {
            s.showToast(referenceRefusalMessage('overflow', Math.max(0, mergeLimit - 1)), 'error')
          }
          return null
        }
        set({
          inputImages: result.inputImages,
          batchSharedImages: result.batchSharedImages,
        })
        return {
          sharedIndex: result.sharedIndex,
          mentionIndex: result.mentionIndex,
          image: result.movedImage,
        }
      },
      demoteSharedImageToInput: (sharedIdx) => {
        const s = get()
        const result = demoteSharedImageToLoop({
          prompt: s.prompt,
          inputImages: s.inputImages,
          batchSharedImages: s.batchSharedImages,
          sharedIndex: sharedIdx,
        })
        if (!result.ok) {
          if (result.reason === 'overflow') {
            s.showToast(referenceRefusalMessage('overflow', BATCH_GENERATE_MAX), 'error')
          }
          return null
        }
        set({
          inputImages: result.inputImages,
          batchSharedImages: result.batchSharedImages,
          prompt: result.prompt,
        })
        return { image: result.movedImage, hadCitation: result.hadCitation }
      },
      batchZoneNotice: null,
      setBatchZoneNotice: (batchZoneNotice) => set({ batchZoneNotice }),
      undoBatchZoneNotice: () => {
        const current = get()
        if (!current.batchZoneNotice) return
        const { prompt, inputImages, batchSharedImages, createTarget, maskDraft } =
          current.batchZoneNotice.snapshot
        if (createTarget && createTarget !== current.createTarget) {
          get().setCreateTarget(createTarget)
        }
        set({
          prompt,
          inputImages: [...inputImages],
          batchSharedImages: [...batchSharedImages],
          batchZoneNotice: null,
        })
        if (maskDraft !== undefined) {
          get().setMaskDraft(maskDraft)
        }
      },
      replaceInputImages: (imgs, options) =>
        set((s) => {
          if (s.createTarget === 'batch' && options?.prompt === undefined) {
            return {
              inputImages: [...imgs],
              batchZoneNotice: null,
            }
          }
          const keepsMask =
            Boolean(s.maskDraft) && imgs.some((img) => img.id === s.maskDraft?.targetImageId)
          const references = keepsMask
            ? orderImagesWithMaskFirst(imgs, s.maskDraft?.targetImageId)
            : imgs
          const draft = replaceReferences(
            { prompt: s.prompt, references: s.inputImages },
            references,
            options,
          )
          return {
            inputImages: [...draft.references],
            prompt: draft.prompt,
            batchZoneNotice: null,
            ...(s.maskDraft && !keepsMask ? { maskDraft: null, maskEditorImageId: null } : {}),
          }
        }),
      moveInputImage: (fromIdx, toIdx) =>
        set((s) => {
          const maskTargetImageId = s.maskDraft?.targetImageId
          // 被遮的那张钉在第一位：它自己不能挪，别的也插不到它前面去。
          if (maskTargetImageId && s.inputImages[fromIdx]?.id === maskTargetImageId) return s
          const pinned =
            maskTargetImageId && s.inputImages.some((img) => img.id === maskTargetImageId) ? 1 : 0
          const draft = moveReference(
            { prompt: s.prompt, references: s.inputImages },
            fromIdx,
            Math.max(pinned, toIdx),
          )
          if (draft.references === s.inputImages) return s
          return { inputImages: [...draft.references], prompt: draft.prompt }
        }),
      maskDraft: null,
      setMaskDraft: (maskDraft) => {
        pendingPersistedMaskDraft = null
        // 遮罩编辑只面向普通单次生图坐标系：批量模式下创建遮罩时先切回普通模式并合并两区。
        if (maskDraft && get().createTarget === 'batch') {
          get().setCreateTarget('generate')
        }
        set((s) => {
          const draft = replaceReferences(
            { prompt: s.prompt, references: s.inputImages },
            orderImagesWithMaskFirst(s.inputImages, maskDraft?.targetImageId),
          )
          return { maskDraft, inputImages: [...draft.references], prompt: draft.prompt }
        })
        if (maskDraft && !maskDraft.maskImageId) {
          void storeImage(maskDraft.maskDataUrl, 'mask')
            .then((maskImageId) => {
              // 存盘期间遮罩换过或清掉了，就别把旧的写回去。
              if (get().maskDraft !== maskDraft) return
              set({ maskDraft: { ...maskDraft, maskImageId } })
            })
            .catch(() => {
              if (get().maskDraft !== maskDraft) return
              get().showToast(i18next.t('mask.persistFailed', { ns: 'store' }), 'error')
            })
        }
      },
      clearMaskDraft: () => {
        pendingPersistedMaskDraft = null
        set({ maskDraft: null })
      },
      maskEditorImageId: null,
      setMaskEditorImageId: (maskEditorImageId) => {
        if (maskEditorImageId && get().createTarget === 'batch') {
          get().setCreateTarget('generate')
        }
        // 这是 composer 的入口：会话一律换成 composer 自己那份，否则保存会写到别人那里去。
        set({
          maskEditorImageId,
          maskEditorSession: maskEditorImageId ? composerMaskSession(maskEditorImageId) : null,
        })
      },
      maskEditorSession: null,
      openMaskEditorSession: (imageId, maskEditorSession) => {
        set({ maskEditorImageId: imageId, maskEditorSession })
      },

      // Params
      params: { ...DEFAULT_PARAMS },
      setParams: (p) =>
        set((s) => ({ params: { ...s.params, ...p, moderation: DEFAULT_PARAMS.moderation } })),

      // Tasks
      tasks: [],
      setTasks: (tasks) => set(() => ({ tasks })),
      platformGenerations: [],
      setPlatformGenerations: (platformGenerations) => set(() => ({ platformGenerations })),

      // Search & Filter
      searchQuery: '',
      setSearchQuery: (searchQuery) => set({ searchQuery }),
      filterStatus: 'all',
      setFilterStatus: (filterStatus) => set({ filterStatus }),
      filterFavorite: false,
      setFilterFavorite: (filterFavorite) => set({ filterFavorite }),

      // Selection
      selectedTaskIds: [],
      setSelectedTaskIds: (updater) =>
        set((s) => ({
          selectedTaskIds: typeof updater === 'function' ? updater(s.selectedTaskIds) : updater,
        })),
      toggleTaskSelection: (id, force) =>
        set((s) => {
          const isSelected = s.selectedTaskIds.includes(id)
          const shouldSelect = force !== undefined ? force : !isSelected
          if (shouldSelect === isSelected) return s
          return {
            selectedTaskIds: shouldSelect
              ? [...s.selectedTaskIds, id]
              : s.selectedTaskIds.filter((x) => x !== id),
          }
        }),
      clearSelection: () => set({ selectedTaskIds: [] }),

      // UI
      detailTaskId: null,
      setDetailTaskId: (detailTaskId) => {
        set({ detailTaskId })
        if (detailTaskId) {
          const local = get().tasks.find((task) => task.id === detailTaskId)
          void hydratePlatformGeneration(local?.bffRequestId ?? detailTaskId)
        }
      },
      lightboxImageId: null,
      lightboxImageList: [],
      setLightboxImageId: (lightboxImageId, list) => {
        set({
          lightboxImageId,
          lightboxImageList: list ?? (lightboxImageId ? [lightboxImageId] : []),
        })
      },
      // 项目地址（`/p/<项目>`）由项目导航切到画布；其余地址与 `/` 都落在创作入口，不先闪一下画布。
      appMode:
        pathAppMode(globalThis.location?.pathname ?? '/') ??
        (readProjectRoute(globalThis.location?.pathname ?? '/') !== null ? 'canvas' : 'image'),
      setAppMode: (appMode) => {
        set({ appMode, sidebarExpanded: null })
        // 模式没变时订阅者不会改地址；从辅助页点当前入口也要回到工作区。
        const pathname = globalThis.location?.pathname ?? ''
        if (isChangelogPath(pathname) || isCliConnectPath(pathname))
          writeModeAddress(appMode, useCanvasProjectStore.getState().activeId)
      },
      createTarget: 'generate',
      batchGenerate: false,
      setBatchGenerate: (batchGenerate) => set({ batchGenerate }),
      creationSelections: {},
      projectCreationTargets: {},
      setCreateTarget: (createTarget) => {
        const state = get()
        if (createTarget === state.createTarget) return
        const isDirect = (target: AppState['createTarget']) =>
          target === 'generate' || target === 'batch'
        const key = isDirect(state.createTarget) ? 'generate' : 'chat'
        const nextKey = isDirect(createTarget) ? 'generate' : 'chat'
        const profile = getActiveApiProfile(state.settings)
        // Text/references are shared. Only model selection and parameters belong to a mode.
        // Video parameters live in useVideoStore and never overwrite either image selection.
        const selections =
          state.createTarget === 'video'
            ? { ...state.creationSelections }
            : {
                ...state.creationSelections,
                [key]: {
                  params: state.params,
                  profileId: profile.id,
                  model: clientProfileToApiProfile(profile).model,
                },
              }
        const candidate = createTarget === 'video' ? undefined : selections[nextKey]
        const savedProfile =
          candidate?.profileId && state.settings.profiles.find((p) => p.id === candidate.profileId)
        // 清单还没到时，档案可能还没注入，这次选择先留着。
        // 清单到了、档案不在了或模型已经不在上面，才算这次选择作废。
        const catalogPending = !channelsSettled()
        const waitingForCatalog = Boolean(candidate?.profileId && !savedProfile && catalogPending)
        const models = savedProfile ? clientProfileToApiProfile(savedProfile).models : undefined
        const saved =
          candidate &&
          (waitingForCatalog ||
            !candidate.profileId ||
            (savedProfile && (models === undefined || models.includes(candidate.model))))
            ? candidate
            : undefined
        if (candidate && !saved) delete selections[nextKey]

        // 切入「批量生图」：提示词里已 `@` 引用的图自动归入共用参考，并记录可撤销快照；
        // 离开「批量生图」：把共用参考合并回普通参考图条，保持引用不丢。
        let draftPatch: Partial<AppState> = { batchZoneNotice: null }
        if (createTarget === 'batch') {
          const split = splitDraftForBatchMode({
            prompt: state.prompt,
            inputImages: state.inputImages,
            batchSharedImages: state.batchSharedImages,
            mergeLimit: referenceAdmission(profile).limit,
          })
          if (!split.ok) {
            state.showToast(referenceRefusalMessage('overflow', split.maxShared), 'error')
            return
          }
          markFeatureSeen('composer.batchMode')
          draftPatch = {
            prompt: split.prompt,
            inputImages: split.inputImages,
            batchSharedImages: split.batchSharedImages,
            maskDraft: null,
            maskEditorImageId: null,
            batchZoneNotice:
              split.promotedImages.length > 0
                ? {
                    message: i18next.t('batch.autoPromotedOnSwitch', {
                      ns: 'composer',
                      count: split.promotedImages.length,
                    }),
                    snapshot: {
                      prompt: state.prompt,
                      inputImages: [...state.inputImages],
                      batchSharedImages: [...state.batchSharedImages],
                      createTarget: state.createTarget,
                      maskDraft: state.maskDraft,
                    },
                  }
                : null,
          }
        } else if (state.createTarget === 'batch') {
          const merged = mergeDraftFromBatchMode({
            prompt: state.prompt,
            inputImages: state.inputImages,
            batchSharedImages: state.batchSharedImages,
          })
          draftPatch = {
            prompt: merged.prompt,
            inputImages: merged.inputImages,
            batchSharedImages: [],
            batchZoneNotice: null,
          }
        }

        set({
          createTarget,
          creationSelections: selections,
          ...draftPatch,
          ...(saved ? { params: saved.params } : {}),
          ...(saved?.profileId && savedProfile
            ? {
                settings: {
                  ...state.settings,
                  activeProfileId: saved.profileId,
                  profiles: state.settings.profiles.map((p) =>
                    p.id === saved.profileId
                      ? updateSelectedModel(p, saved.model, getPublicChannels())
                      : p,
                  ),
                },
              }
            : {}),
        })
      },
      sidebarExpanded: null,
      toggleSidebar: () =>
        set((s) => ({
          sidebarExpanded: !(
            s.sidebarExpanded ?? defaultSidebarExpanded(s.appMode, currentSidebarExperience())
          ),
        })),
      pendingCanvasImages: [],
      queueCanvasImages: (dataUrls) =>
        set((s) => ({ pendingCanvasImages: [...s.pendingCanvasImages, ...dataUrls] })),
      consumeCanvasImages: () => {
        const pending = get().pendingCanvasImages
        if (pending.length > 0) set({ pendingCanvasImages: [] })
        return pending
      },
      showSettings: false,
      setShowSettings: (showSettings) => {
        set({ showSettings })
      },
      inspirationCoachDismissed: false,
      dismissInspirationCoach: () => set({ inspirationCoachDismissed: true }),
      libraryCoachDismissed: false,
      dismissLibraryCoach: () => set({ libraryCoachDismissed: true }),
      libraryPanelOpened: false,
      markLibraryPanelOpened: () => set({ libraryPanelOpened: true }),
      assetHintShown: false,
      markAssetHintShown: () => set({ assetHintShown: true }),
      pinnedInspirationIds: [],
      toggleInspirationPin: (id) =>
        set((st) => {
          const exists = st.pinnedInspirationIds.includes(id)
          return {
            pinnedInspirationIds: exists
              ? st.pinnedInspirationIds.filter((x) => x !== id)
              : [id, ...st.pinnedInspirationIds],
          }
        }),

      // Toast
      toast: null,
      showToast: (message, type = 'info') => {
        set({ toast: { message, type } })
        setTimeout(() => {
          set((s) => (s.toast?.message === message ? { toast: null } : s))
        }, 3000)
      },

      // Confirm
      confirmDialog: null,
      setConfirmDialog: (confirmDialog) => {
        set({ confirmDialog })
      },
    }),
    {
      name: STORE_PERSIST_KEY,
      storage: createJSONStorage(() => scopedLocalStorage),
      version: 2,
      // v0 → v1：防改写默认值翻转为开启。v0 里 no_rewrite=false 是只上线过数小时的
      // 旧默认值而非用户主动选择，一次性抬升为 true；之后的显式关闭会随 v1 持久化保留。
      // v1 → v2：回车即发送翻转为默认开启。旧默认 enterSubmit=false 绝大多数人从没碰过，
      // 和对话输入框（回车发送）不一致；一次性抬升，之后在设置里显式关掉的会随 v2 保留。
      migrate: (persisted, version) => {
        const p = persisted as { params?: TaskParams; settings?: { enterSubmit?: boolean } } | null
        if (version < 1 && p?.params) p.params = { ...p.params, no_rewrite: true }
        if (version < 2 && p?.settings) {
          p.settings = { ...p.settings, enterSubmit: true }
          // 设置跨设备整份 LWW：不标脏，服务端那份旧的 false 会在下一轮把它压回去。
          writePendingChanges({ ...readPendingChanges(), settingsUpdatedAt: Date.now() })
        }
        return p
      },
      partialize: getPersistedState,
      merge: mergePersistedState,
    },
  ),
)

registerAppStorePort(useStore)

// ===== Actions =====

let uid = 0
function genId(): string {
  return Date.now().toString(36) + (++uid).toString(36) + Math.random().toString(36).slice(2, 6)
}

/**
 * 能接着跑的只有平台队列任务：已经有队列号，或是这次版本写下的平台任务
 * （带幂等键）。旧的自带密钥任务只有 clientRequestId / customTaskId，没有这两样。
 */
function isResumablePlatformTask(task: TaskRecord): boolean {
  const activity = activityFromRecord(task)
  if (!isGenerationOpen(activity) || activity.phase === 'batch-queued') return false
  // 还在本机排队的那张从没发出去，刷新后无从续跑，按中断处理、留给重试。
  if (task.bffRequestId || task.queuePhase || activity.phase !== 'submitting') return true
  return task.platformTask === true && Boolean(task.clientRequestId) && !task.customTaskId
}

function isRetiredByokTask(task: TaskRecord): boolean {
  if (task.bffRequestId || task.queuePhase || task.platformTask) return false
  return Boolean(task.customTaskId || task.customRecoverable || task.clientRequestId)
}

export function markInterruptedOpenAIRunningTasks(tasks: TaskRecord[], now = Date.now()) {
  const interruptedTasks: TaskRecord[] = []
  const updatedTasks = tasks.map((task) => {
    const current = activityFromRecord(task)
    if (!isGenerationOpen(current) || isResumablePlatformTask(task)) return task
    const activity = applyGenerationActivity(current, 'interrupt')
    const updated: TaskRecord = {
      ...task,
      ...projectGenerationActivity(activity),
      activity,
      error: isRetiredByokTask(task)
        ? i18next.t('task.byokUnrecoverable', { ns: 'store' })
        : createOpenAIInterruptedError(),
      customRecoverable: false,
      finishedAt: now,
      elapsed: Math.max(0, now - task.createdAt),
    }
    interruptedTasks.push(updated)
    return updated
  })

  return { tasks: updatedTasks, interruptedTasks }
}

export function getTaskApiProfile(settings: AppSettings, task: TaskRecord): ClientProfile | null {
  const normalized = normalizeSettings(settings)
  const provider = task.apiProvider
  const profilesWithView = normalized.profiles.map((p) => ({ p, v: clientProfileToApiProfile(p) }))

  if (task.apiProfileId) {
    const byId = profilesWithView.find(({ p }) => p.id === task.apiProfileId)
    if (byId && (!provider || byId.v.provider === provider)) return byId.p
    return null
  }

  if (!provider) return null

  const candidates = profilesWithView.filter(({ v }) => v.provider === provider)
  if (!candidates.length) return null

  if (task.apiProfileName) {
    const byName = candidates.find(({ v }) => v.name === task.apiProfileName)
    if (byName) return byName.p
  }

  if (task.apiModel) {
    const modelMatches = candidates.filter(({ v }) => v.model === task.apiModel)
    if (modelMatches.length === 1) return modelMatches[0].p
  }

  return candidates.length === 1 ? candidates[0].p : null
}

function createSettingsForApiProfile(settings: AppSettings, profile: ClientProfile): AppSettings {
  const normalized = normalizeSettings(settings)
  const found = normalized.profiles.some((item) => item.id === profile.id)
  const nextProfiles = found
    ? normalized.profiles.map((item) => (item.id === profile.id ? profile : item))
    : [...normalized.profiles, profile]
  return normalizeSettings({
    ...normalized,
    profiles: nextProfiles,
    activeProfileId: profile.id,
  })
}

/**
 * 到得了任务卡的 abort 只可能是我们自己挂的超时（渠道 timeout）——没有取消按钮能中断在跑的任务。
 * 浏览器给的是 `The user aborted a request.`，照抄等于告诉用户「你取消了」，
 * 所以换成 watchdog 同款超时文案。
 */
function isOwnTimeoutAbortError(err: unknown) {
  return (
    typeof DOMException !== 'undefined' &&
    err instanceof DOMException &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  )
}

function isApiRequestNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) {
    const message = err.message.toLowerCase()
    return /failed to fetch|fetch failed|load failed|networkerror|network request failed/i.test(
      message,
    )
  }
  return false
}

function getApiRequestNetworkErrorHint(err: unknown): string | null {
  if (!isApiRequestNetworkError(err)) return null
  return i18next.t('networkHint.generic', { ns: 'store' })
}

function getRawErrorPayload(
  err: unknown,
): Pick<Partial<TaskRecord>, 'rawImageUrls' | 'rawResponsePayload'> {
  if (!(err instanceof Error)) return {}

  const rawImageUrls =
    'rawImageUrls' in err ? (err as { rawImageUrls?: unknown }).rawImageUrls : undefined
  const rawResponsePayload =
    'rawResponsePayload' in err
      ? (err as { rawResponsePayload?: unknown }).rawResponsePayload
      : undefined
  return {
    rawImageUrls:
      Array.isArray(rawImageUrls) && rawImageUrls.length
        ? rawImageUrls.filter((url): url is string => typeof url === 'string')
        : undefined,
    rawResponsePayload: typeof rawResponsePayload === 'string' ? rawResponsePayload : undefined,
  }
}

function hasActualParams(params: Partial<TaskParams> | undefined): params is Partial<TaskParams> {
  return Boolean(params && Object.keys(params).length > 0)
}

function firstActualParams(
  paramsList: Array<Partial<TaskParams> | undefined> | undefined,
): Partial<TaskParams> | undefined {
  return paramsList?.find(hasActualParams)
}

function mapActualParamsByImage(
  outputIds: string[],
  paramsList: Array<Partial<TaskParams> | undefined> | undefined,
) {
  const mapped = paramsList?.reduce<Record<string, Partial<TaskParams>>>((acc, params, index) => {
    const imgId = outputIds[index]
    if (imgId && hasActualParams(params)) acc[imgId] = params
    return acc
  }, {})
  return mapped && Object.keys(mapped).length > 0 ? mapped : undefined
}

async function readImageSizeParam(dataUrl: string): Promise<Partial<TaskParams> | undefined> {
  if (typeof Image === 'undefined') return undefined

  return new Promise((resolve) => {
    let settled = false
    const image = new Image()
    const finish = (params: Partial<TaskParams> | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(params)
    }
    const timer = setTimeout(() => finish(undefined), 2000)
    image.onload = () => {
      if (image.naturalWidth > 0 && image.naturalHeight > 0) {
        finish({ size: `${image.naturalWidth}x${image.naturalHeight}` })
      } else {
        finish(undefined)
      }
    }
    image.onerror = () => finish(undefined)
    image.src = dataUrl
    if (image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
      finish({ size: `${image.naturalWidth}x${image.naturalHeight}` })
    }
  })
}

async function readImageSizeParamsList(
  images: string[],
): Promise<Array<Partial<TaskParams> | undefined>> {
  return Promise.all(images.map((image) => readImageSizeParam(image)))
}

async function resolveImageSizeParamsList(
  images: string[],
  preferred?: Array<Partial<TaskParams> | undefined>,
): Promise<Array<Partial<TaskParams> | undefined>> {
  if (preferred?.length === images.length && preferred.every(hasActualParams)) return preferred
  const fallback = await readImageSizeParamsList(images)
  return images.map((_, index) =>
    hasActualParams(preferred?.[index]) ? preferred?.[index] : fallback[index],
  )
}

/**
 * 孤图判断要异步读库，判断完到真删之间新任务可能已经用上同一张图：真删之前再按此刻的
 * 任务列表和输入框同步核一遍，被用上的留着。
 */
function referencedNow(imageId: string): boolean {
  const { tasks, inputImages, batchSharedImages, maskDraft } = useStore.getState()
  if (inputImages.some((image) => image.id === imageId)) return true
  if (batchSharedImages.some((image) => image.id === imageId)) return true
  if (maskDraft && (maskDraft.targetImageId === imageId || maskDraft.maskImageId === imageId)) {
    return true
  }
  return tasks.some(
    (task) =>
      task.inputImageIds?.includes(imageId) ||
      task.maskImageId === imageId ||
      task.maskTargetImageId === imageId ||
      task.outputImages?.includes(imageId) ||
      task.transparentOriginalImages?.includes(imageId),
  )
}

async function imageIdsInUse(tasks: readonly TaskRecord[]): Promise<Set<string>> {
  const ids = await getReferencedImageIds(tasks)
  const { inputImages, batchSharedImages, maskDraft } = useStore.getState()
  for (const image of inputImages) ids.add(image.id)
  for (const image of batchSharedImages) ids.add(image.id)
  for (const draft of [maskDraft, pendingPersistedMaskDraft]) {
    if (!draft) continue
    ids.add(draft.targetImageId)
    if (draft.maskImageId) ids.add(draft.maskImageId)
  }
  return ids
}

/** 迁移写入失败不能挡住后面的平台任务恢复。 */
async function persistTaskMigration(tasks: readonly TaskRecord[]): Promise<void> {
  const results = await Promise.allSettled(tasks.map((task) => putTask(task)))
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      console.error('[tasks] failed to persist task migration', tasks[index]?.id, result.reason)
    }
  }
}

/** 初始化：从 IndexedDB 加载任务与平台记录缓存，按需恢复输入图片，并清理孤立图片 */
export async function initStore() {
  let tasks: TaskRecord[]
  try {
    const storedTasks = await getAllTasks()
    const marked = markInterruptedOpenAIRunningTasks(storedTasks)
    tasks = marked.tasks
    await persistTaskMigration(marked.interruptedTasks)
    useStore.getState().setTasks(tasks)
  } finally {
    // 读盘失败也结束骨架，后面的清理仍不跑。
    markHistoryReady()
  }
  // 平台记录的权威在平台，本机只留一份可整体替换的缓存，作品页第一帧靠它有东西可看。
  void loadPlatformGenerations()
  const retiredCustom = tasks.filter((task) => task.customRecoverable)
  if (retiredCustom.length) {
    const cleared = tasks.map((task) =>
      task.customRecoverable ? { ...task, customRecoverable: false } : task,
    )
    tasks = cleared
    useStore.getState().setTasks(cleared)
    await persistTaskMigration(retiredCustom.map((task) => ({ ...task, customRecoverable: false })))
  }
  // 刷新前没跑完的平台任务要等渠道清单落地再解析档案。清单暂时失败就保持 running，
  // 等后台重试把清单写进来后续跑，不能先写成「找不到配置」。
  void resumePlatformTasksAfterCatalog()

  const referencedIds = await imageIdsInUse(tasks)
  const persistedInputImages = useStore.getState().inputImages
  const persistedSharedImages = useStore.getState().batchSharedImages

  // 只枚举 key 清理孤立图片，避免启动时把所有 4K 原图读进内存。
  const imageIds = await getAllImageIds()
  const referencedImageIds: string[] = []
  for (const imgId of imageIds) {
    if (referencedIds.has(imgId)) {
      referencedImageIds.push(imgId)
    } else {
      await deleteImage(imgId)
    }
  }
  scheduleThumbnailBackfill(referencedImageIds)

  const hydrateList = async (list: readonly InputImage[]) => {
    const restored: InputImage[] = []
    for (const img of list) {
      if (img.dataUrl) {
        restored.push(img)
        cacheImage(img.id, img.dataUrl)
        continue
      }
      const storedImage = await getImage(img.id)
      if (storedImage?.dataUrl) {
        restored.push({ ...img, dataUrl: storedImage.dataUrl })
        cacheImage(img.id, storedImage.dataUrl)
      }
    }
    return restored
  }

  const restoredInputImages = await hydrateList(persistedInputImages)
  if (
    restoredInputImages.length !== persistedInputImages.length ||
    restoredInputImages.some((img, index) => img.dataUrl !== persistedInputImages[index]?.dataUrl)
  ) {
    useStore.getState().replaceInputImages(restoredInputImages)
  }
  const restoredSharedImages = await hydrateList(persistedSharedImages)
  const currentShared = useStore.getState().batchSharedImages
  if (currentShared.length > 0 && persistedSharedImages.length > 0) {
    const persistedSharedIds = new Set(persistedSharedImages.map((img) => img.id))
    const hydratedById = new Map(restoredSharedImages.map((img) => [img.id, img.dataUrl]))
    const mergedShared: InputImage[] = []
    let changed = false
    for (const img of currentShared) {
      if (img.dataUrl) {
        mergedShared.push(img)
        continue
      }
      const dataUrl = hydratedById.get(img.id)
      if (dataUrl) {
        mergedShared.push({ ...img, dataUrl })
        changed = true
      } else if (persistedSharedIds.has(img.id)) {
        // 持久化的共用图在 IndexedDB 中已缺失，剔除并在下方重映射引用。
        changed = true
      } else {
        mergedShared.push(img)
      }
    }
    if (changed) {
      const nextSharedIndexById = new Map(mergedShared.map((img, i) => [img.id, i + 1]))
      const nextPrompt =
        mergedShared.length === currentShared.length
          ? useStore.getState().prompt
          : remapImageMentions(useStore.getState().prompt, (imageIndex) => {
              if (imageIndex === 0) return 0
              const oldShared = currentShared[imageIndex - 1]
              if (!oldShared) return null
              return nextSharedIndexById.get(oldShared.id) ?? -1
            })
      useStore.setState({
        batchSharedImages: mergedShared,
        prompt: nextPrompt,
      })
    }
  }
  await restorePersistedMaskDraft(restoredInputImages)
}

async function restorePersistedMaskDraft(inputImages: readonly InputImage[]) {
  const pending = pendingPersistedMaskDraft
  try {
    if (!pending?.maskImageId || useStore.getState().maskDraft) return
    if (!inputImages.some((img) => img.id === pending.targetImageId)) return
    const stored = await getImage(pending.maskImageId)
    // 读盘期间用户设过或清过遮罩（会取消待恢复引用），或把目标图移出了参考图条，旧遮罩都不能回写；
    // 只是加了别的图、调了顺序不算。
    const state = useStore.getState()
    if (!stored?.dataUrl || pendingPersistedMaskDraft !== pending || state.maskDraft) return
    if (!state.inputImages.some((img) => img.id === pending.targetImageId)) return
    cacheImage(pending.maskImageId, stored.dataUrl)
    state.setMaskDraft({ ...pending, maskDataUrl: stored.dataUrl })
  } finally {
    if (pendingPersistedMaskDraft === pending) pendingPersistedMaskDraft = null
  }
}

/** 归一化 + 透明输出改写。幂等：composer 的参数回写与提交接缝各推导一次，结果相同。 */
function deriveTaskParams(
  params: TaskParams,
  requestSettings: AppSettings,
  hasInputImages: boolean,
): TaskParams {
  const normalized = normalizeParamsForSettings(params, requestSettings, { hasInputImages })
  return normalized.output_format === 'png' && normalized.transparent_output
    ? getTransparentRequestParams(normalized)
    : { ...normalized, transparent_output: false }
}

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

type ConfirmDialog = NonNullable<AppState['confirmDialog']>

/** 弹确认框并等结果；被别的弹窗顶掉、关掉或 signal 中止都算取消。 */
export function confirmDialogAsync(
  dialog: Omit<ConfirmDialog, 'action' | 'cancelAction'>,
  signal?: AbortSignal,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    let unsubscribe: (() => void) | undefined
    const finish = (confirmed: boolean) => {
      if (settled) return
      settled = true
      unsubscribe?.()
      signal?.removeEventListener('abort', abort)
      if (useStore.getState().confirmDialog === shown) useStore.getState().setConfirmDialog(null)
      resolve(confirmed)
    }
    const abort = () => finish(false)
    const shown: ConfirmDialog = {
      ...dialog,
      action: () => finish(true),
      cancelAction: () => finish(false),
    }
    if (signal?.aborted) {
      resolve(false)
      return
    }
    signal?.addEventListener('abort', abort, { once: true })
    useStore.getState().setConfirmDialog(shown)
    unsubscribe = useStore.subscribe((state) => {
      if (state.confirmDialog !== shown) finish(false)
    })
  })
}

/** 指定模型提交时：这份配置档案仍在设置里，并且仍提供这个模型。 */
export function isModelAvailableForProfile(
  settings: AppSettings,
  profile: ClientProfile,
  modelId: string,
): boolean {
  return (
    normalizeSettings(settings).profiles.some((item) => item.id === profile.id) &&
    getProfileModels(profile, getPublicChannels()).includes(modelId)
  )
}

export async function submitPrepared(
  input: PreparedSubmission,
  options: PreparedSubmissionOptions = {},
): Promise<string[]> {
  const current = () => !options.signal?.aborted && (options.isCurrent?.() ?? true)
  if (!current()) return []
  const { settings, showToast } = useStore.getState()
  const normalizedSettings = normalizeSettings(settings)
  const selectedProfile =
    input.profile ??
    normalizedSettings.profiles.find((item) => item.id === input.profileId) ??
    getActiveApiProfile(normalizedSettings)
  if (input.modelId && !isModelAvailableForProfile(settings, selectedProfile, input.modelId)) {
    showToast(i18next.t('submit.modelUnavailable', { ns: 'store' }), 'error')
    return []
  }
  const profile = input.modelId
    ? { ...selectedProfile, selectedModelId: input.modelId }
    : selectedProfile
  const requestSettings = createSettingsForApiProfile(normalizedSettings, profile)

  if (!profile.channelId || !profile.selectedModelId) {
    showToast(i18next.t('submit.noChannel', { ns: 'store' }), 'error')
    return []
  }

  const validationError = validateClientProfile(profile)
  if (validationError) {
    showToast(i18next.t('submit.invalidProfile', { ns: 'store', reason: validationError }), 'error')
    return []
  }

  const trimmedPrompt = input.prompt.trim()
  if (!trimmedPrompt) {
    showToast(i18next.t('submit.promptRequired', { ns: 'store' }), 'error')
    return []
  }

  const unfilledSlots = getUnfilledPromptSlots(input.prompt, input.slotValues ?? {})
  if (unfilledSlots.length) {
    showToast(
      i18next.t('submit.slotUnfilled', { ns: 'store', slot: `{${unfilledSlots[0]}}` }),
      'error',
    )
    return []
  }
  const admission = referenceAdmission(profile)
  const eachImage = Boolean(input.eachImage) && !input.maskDraft && !input.mask
  const sharedImages = eachImage ? (input.sharedImages ?? []) : []
  // 逐张生成时每条任务带「1 张遍历原图 + 共用参考图」，单条受模型上限管，整批按 BATCH_GENERATE_MAX 收口。
  const referenceLimit = eachImage ? BATCH_GENERATE_MAX : admission.limit
  const totalImages = input.inputImages.length + sharedImages.length
  if (
    input.inputImages.length > referenceLimit ||
    (eachImage && sharedImages.length > 0 && 1 + sharedImages.length > admission.limit) ||
    (totalImages > 0 && !admission.acceptsReferences)
  ) {
    const overflowLimit =
      eachImage && 1 + sharedImages.length > admission.limit
        ? Math.max(0, admission.limit - 1)
        : referenceLimit
    showToast(
      referenceRefusalMessage(
        totalImages > 0 && !admission.acceptsReferences ? 'noEdit' : 'overflow',
        overflowLimit,
      ),
      'error',
    )
    return []
  }
  const oversized = oversizedReferenceIndexes([...input.inputImages, ...sharedImages])
  if (oversized.length) {
    showToast(oversizedReferenceMessage(oversized), 'error')
    return []
  }
  if (input.maskDraft) {
    try {
      const target = orderInputImagesForMask(input.inputImages, input.maskDraft.targetImageId)[0]
      if (target.id !== input.inputImages[0]?.id)
        throw new UserFacingError(i18next.t('task.maskImageMissing', { ns: 'store' }))
      const coverage = await validateMaskMatchesImage(input.maskDraft.maskDataUrl, target.dataUrl)
      if (!current()) return []
      if (coverage === 'full') {
        options.onConfirmationPending?.(true)
        const confirmed = await confirmDialogAsync(
          {
            title: i18next.t('mask.fullTitle', { ns: 'store' }),
            message: i18next.t('mask.fullMessage', { ns: 'store' }),
            confirmText: i18next.t('mask.fullConfirm', { ns: 'store' }),
            tone: 'warning',
          },
          options.signal,
        ).finally(() => options.onConfirmationPending?.(false))
        if (!confirmed) return []
      }
      const imageId = await storeImage(input.maskDraft.maskDataUrl, 'mask')
      cacheImage(imageId, input.maskDraft.maskDataUrl)
      input = { ...input, maskDraft: undefined, mask: { imageId, targetImageId: target.id } }
    } catch (error) {
      showToast(describeError(error), 'error')
      return []
    }
  }
  const derivedParams = deriveTaskParams(
    input.params,
    requestSettings,
    input.inputImages.length > 0,
  )
  // 逐张生成一张图只出一张：张数就是图数，数量步进不参与。
  const taskParams = eachImage ? { ...derivedParams, n: 1 } : derivedParams
  const imageCount = getSubmissionImageCount(trimmedPrompt, input.slotValues ?? {}, taskParams.n)
  const batchMax = eachImage ? BATCH_GENERATE_MAX : MAX_BATCH_IMAGES
  if ((eachImage ? imageCount * input.inputImages.length : imageCount) > batchMax) {
    showToast(i18next.t('submit.batchLimit', { ns: 'store', max: batchMax }), 'error')
    return []
  }
  const submitView = clientProfileToApiProfile(profile)
  const prompts = expandPromptSlots(trimmedPrompt, input.slotValues ?? {})
  if (prompts.length === 0) return []

  // Login reloads the workspace after adopting anonymous data. Keep the exact attempted request,
  // including references and parameters, so the original click is sent once in the new scope.
  if (profile.source === 'builtin-edge' && accountRequired()) {
    if (!current()) return []
    const id = await queuePendingSubmission(
      {
        kind: 'image',
        input,
        ...(options.template ? { template: true } : {}),
        ...(options.sourcePath ? { sourcePath: options.sourcePath } : {}),
        ...(options.ownerScope ? { ownerScope: options.ownerScope } : {}),
      },
      options.pendingId,
    )
    if (!current()) {
      await discardPendingSubmission(id)
      return []
    }
    options.onLoginQueued?.()
    requireAccount()
    return []
  }

  // 持久化输入图片到 IndexedDB（此前只在内存缓存中）
  for (const img of input.inputImages) {
    await storeImage(img.dataUrl)
  }
  for (const img of sharedImages) {
    await storeImage(img.dataUrl)
  }
  const maskDataUrl = input.mask ? await ensureImageCached(input.mask.imageId) : undefined
  if (input.mask && !maskDataUrl) {
    showToast(i18next.t('task.maskImageMissing', { ns: 'store' }), 'error')
    return []
  }

  if (!current()) return []
  // 一组参考图对应一条变体：合并参考是整条一组，逐张生成是每张遍历图拼上共用参考各自成组。
  const referenceGroups = eachImage
    ? input.inputImages.map((img) => [img, ...sharedImages])
    : [input.inputImages]
  const jobs = startGeneration<WorkbenchJob, WorkbenchVariant>(
    {
      settings: requestSettings,
      profile,
      params: taskParams,
      ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
      onAcknowledged: options.onAcknowledged,
      variants: referenceGroups.flatMap((group, groupIndex) => {
        const inputImageDataUrls = group.map((img) => img.dataUrl)
        return prompts.map((taskPrompt, promptIndex) => {
          const transparent = taskParams.transparent_output
            ? createTransparentOutputMeta(taskPrompt)
            : null
          return {
            prompt: replaceImageMentionsForApi(
              transparent?.effectivePrompt ?? taskPrompt,
              inputImageDataUrls.length,
            ),
            inputImageDataUrls,
            ...(maskDataUrl ? { maskDataUrl } : {}),
            context: {
              prompt: taskPrompt,
              transparent,
              ...(eachImage
                ? {
                    inputImageIds: group.map((img) => img.id),
                    // 提示词槽展开成几条时，同一张参考图的每条各占一格，不能被当成同一格的重试。
                    shotId:
                      prompts.length > 1
                        ? `${groupIndex + 1}-${promptIndex + 1}`
                        : String(groupIndex + 1),
                  }
                : {}),
            },
          }
        })
      }),
    },
    workbenchSink({
      profile,
      view: submitView,
      requestSettings,
      createdAt: Date.now(),
      inputImageIds: input.inputImages.map((img) => img.id),
      maskImageId: input.mask?.imageId ?? null,
      maskTargetImageId: input.mask?.targetImageId ?? null,
      ...(maskDataUrl ? { maskDataUrl } : {}),
      ...(eachImage
        ? { origin: { setId: genId(), shotId: '', kind: 'batch' as const } }
        : input.origin
          ? { origin: input.origin }
          : {}),
    }),
  )

  return jobs.map((job) => job.taskId)
}

/**
 * 提交新任务：把 composer 状态组装成一次提交，校验与整幅遮罩确认都在 submitPrepared 里。
 * 这里只管 composer 自己的事：孤儿遮罩草稿兜底、归一化参数写回、成功后的收尾。
 */
export async function submitTask(options: { holdClear?: Promise<unknown> } = {}) {
  const {
    settings,
    prompt,
    slotValues,
    inputImages,
    batchSharedImages,
    createTarget,
    maskDraft,
    params,
    batchGenerate,
    showToast,
  } = useStore.getState()

  // 遮罩草稿的目标图已不在参考图条里：草稿留着也提交不了，清掉并提示重新选区。
  if (maskDraft && !inputImages.some((img) => img.id === maskDraft.targetImageId)) {
    useStore.getState().clearMaskDraft()
    showToast(i18next.t('mask.baseImageMissing', { ns: 'lib' }), 'error')
    return
  }

  const activeProfile = getActiveApiProfile(settings)
  const requestSettings = createSettingsForApiProfile(normalizeSettings(settings), activeProfile)
  // 批量生图模式按每张遍历原图发一条（可带共用参考）；旧 batchGenerate 开关仍向后兼容。
  const isBatchMode = createTarget === 'batch'
  const activeAdmission = referenceAdmission(activeProfile)
  if (isBatchMode) {
    if (!activeAdmission.acceptsReferences) {
      showToast(referenceRefusalMessage('noEdit', activeAdmission.limit), 'error')
      return
    }
    if (inputImages.length === 0) {
      showToast(i18next.t('batch.needLoopImages', { ns: 'composer' }), 'error')
      return
    }
  }
  const eachImage =
    !maskDraft &&
    (isBatchMode
      ? inputImages.length > 0
      : batchPerImage(inputImages.length, batchGenerate, activeAdmission.limit))
  const orderedInputImages = maskDraft
    ? orderInputImagesForMask(inputImages, maskDraft.targetImageId)
    : inputImages
  const sharedImages = isBatchMode ? batchSharedImages : []
  const taskParams = deriveTaskParams(
    params,
    requestSettings,
    orderedInputImages.length > 0 || sharedImages.length > 0,
  )
  const normalizedParamPatch = getChangedParams(params, taskParams)
  if (Object.keys(normalizedParamPatch).length) {
    useStore.getState().setParams(normalizedParamPatch)
  }

  // 整幅遮罩要等用户确认：确认期间离开了这个账号或页面，这次提交作废，确认框一并收起。
  const controller = new AbortController()
  const context = watchSubmissionContext(undefined, () => controller.abort())
  let createdTaskIds: string[]
  let acknowledged = Promise.resolve()
  try {
    createdTaskIds = await submitPrepared(
      {
        prompt,
        slotValues,
        inputImages: orderedInputImages,
        params: taskParams,
        maskDraft,
        profileId: activeProfile.id,
        ...(eachImage ? { eachImage: true as const } : {}),
        ...(eachImage && sharedImages.length > 0 ? { sharedImages } : {}),
      },
      {
        signal: controller.signal,
        isCurrent: context.isCurrent,
        onAcknowledged: (ack) => {
          acknowledged = ack
        },
      },
    )
    if (createdTaskIds.length === 0) return
    await acknowledged

    // 新卡在输入框下方。滚不滚、高亮和焦点由作品网格在卡片挂上之后做；这里只标记「这次是用户主动发送」。
    noteUserSubmittedTasks(createdTaskIds)

    // 发送按钮的转圈要先让人看见，输入框再清空。转圈期间用户又改了提示词、参考图或切换了创作模式，就不清，免得吞掉新输入。
    if (options.holdClear) {
      await options.holdClear
    }
    if (!context.isCurrent()) return
    const now = useStore.getState()
    if (now.createTarget !== createTarget) return
    const sameImages =
      now.inputImages.length === inputImages.length &&
      now.inputImages.every((img, i) => img.id === inputImages[i]?.id) &&
      now.batchSharedImages.length === sharedImages.length &&
      now.batchSharedImages.every((img, i) => img.id === sharedImages[i]?.id)
    if (options.holdClear && (now.prompt !== prompt || !sameImages)) return
    if (settings.clearInputAfterSubmit) {
      useStore.getState().setPrompt('')
      useStore.getState().clearInputImages()
      if (isBatchMode) useStore.getState().clearBatchSharedImages()
    }
  } finally {
    context.dispose()
  }
}

/**
 * 工作台这一侧的生成宿主：任务行。发几条、带什么幂等键、什么时候通知 overlay 由
 * `generationJob` 定；这里只管「一条任务在工作台长什么样」——建行落盘、回填恢复句柄、
 * 出片写图、失败分类。提交、重试、刷新后续跑都走这一份。
 */
interface WorkbenchSubmission {
  profile: ClientProfile
  view: ApiProfile
  /** 按这条配置档案改写过的设置：分发与「是不是异步自定义服务商」都按它判。 */
  requestSettings: AppSettings
  createdAt: number
  inputImageIds: string[]
  maskImageId: string | null
  maskTargetImageId: string | null
  maskDataUrl?: string
  origin?: TaskOrigin
}

/** 一次提交里这一份变体独有的：记进任务行的人话提示词，以及透明输出的改写本。 */
interface WorkbenchVariant {
  prompt: string
  transparent: TransparentOutputMeta | null
  /** 逐张生成时这一条只带自己那张参考图；缺席即整次提交的那一组。 */
  inputImageIds?: string[]
  /** 逐张生成时这一条在组里的身份：那张参考图在条上的序号（从 1 起）。 */
  shotId?: string
}

/** 一条任务行在工作台的身份。终局只认它，不必再把 task 对象带一路。 */
interface WorkbenchJob {
  taskId: string
  createdAt: number
  inputImageIds: string[]
  provider: string
  /** 这条任务自挂的超时（秒）：自己 abort 掉的那次要按它写超时文案。 */
  timeoutSeconds: number
  /** 遮罩位图：出片后据它判断草稿还是不是这次用的那张。 */
  maskDataUrl?: string
  /** 任务行落盘。先有行再有请求，中途刷新才恢复得回来。 */
  stored: Promise<unknown>
}

/** 任务行只存图片 id：真要发的时候才把 data URL 读回来（发完即释放）。 */
async function loadTaskInputs(
  task: TaskRecord,
): Promise<{ inputDataUrls: string[]; maskDataUrl?: string }> {
  const inputDataUrls: string[] = []
  for (const imgId of task.inputImageIds) {
    const dataUrl = await ensureImageCached(imgId)
    if (!dataUrl) throw new UserFacingError(i18next.t('task.inputImageMissing', { ns: 'store' }))
    inputDataUrls.push(dataUrl)
  }
  if (!task.maskImageId) return { inputDataUrls }
  const maskDataUrl = await ensureImageCached(task.maskImageId)
  if (!maskDataUrl) throw new UserFacingError(i18next.t('task.maskImageMissing', { ns: 'store' }))
  return { inputDataUrls, maskDataUrl }
}

/** 送给上游的那句：透明输出有自己的改写本，`@图N` 要还原成上游认识的说法。 */
function requestPromptOf(task: TaskRecord, inputCount: number): string {
  const written =
    task.transparentOutput && task.transparentPrompt ? task.transparentPrompt : task.prompt
  return replaceImageMentionsForApi(written, inputCount)
}

function workbenchReport(): GenerationReport<WorkbenchJob> {
  return {
    persisted: (job) => job.stored.then(() => undefined),

    accepted(job, reference) {
      updateTaskInStore(job.taskId, { bffRequestId: reference.requestId })
    },

    progress(job, queuePhase) {
      transitionStoredTask(job.taskId, reportEvent(queuePhase))
    },

    async delivered(job, result) {
      try {
        // 输入图已持久化到 IndexedDB，内存里这份可以放了（后续按需从 DB 加载）。
        for (const imgId of job.inputImageIds) imageCache.delete(imgId)
        const task = useStore.getState().tasks.find((t) => t.id === job.taskId)
        if (!task || task.status !== 'running') return

        const { outputIds, transparentOriginalImageIds } = await storeGeneratedImages(
          result.images,
          task,
        )
        const actualParamsList = result.actualParamsList
        const actualParams = { ...result.actualParams, n: outputIds.length }
        const actualParamsByImage = mapActualParamsByImage(outputIds, actualParamsList)
        const revisedPromptByImage = result.revisedPrompts?.reduce<Record<string, string>>(
          (acc, revisedPrompt, index) => {
            const imgId = outputIds[index]
            if (imgId && revisedPrompt && revisedPrompt.trim()) acc[imgId] = revisedPrompt
            return acc
          },
          {},
        )

        // 写图那段里用户可能已经把这条任务删了 / 中止了：再确认一次才写终局。
        const latest = useStore.getState().tasks.find((t) => t.id === job.taskId)
        if (!latest || !generationActivityMachineAllows(latest, 'succeed')) return
        updateTaskInStore(job.taskId, {
          ...(result.degradeNotice ? { degradeNotice: result.degradeNotice } : {}),
          outputImages: outputIds,
          transparentOriginalImages: transparentOriginalImageIds,
          rawImageUrls: result.rawImageUrls?.length ? result.rawImageUrls : undefined,
          partialFailure: result.partialFailure,
          actualParams,
          actualParamsByImage,
          revisedPromptByImage:
            revisedPromptByImage && Object.keys(revisedPromptByImage).length > 0
              ? revisedPromptByImage
              : undefined,
          ...generationPatch(latest, 'succeed'),
          finishedAt: Date.now(),
          elapsed: Date.now() - job.createdAt,
          customRecoverable: false,
        })

        // 逐张生成整组收尾时才报一次；单条任务照旧报这一条出了几张。
        if (task.origin?.kind === 'batch') announceBatchSettled(task.origin.setId)
        else if (result.partialFailure)
          useStore.getState().showToast(
            i18next.t('toast.generateDonePartial', {
              ns: 'store',
              done: outputIds.length,
              total: result.partialFailure.requested,
            }),
            'info',
          )
        else
          useStore
            .getState()
            .showToast(
              i18next.t('toast.generateDone', { ns: 'store', count: outputIds.length }),
              'success',
            )
        const currentMask = useStore.getState().maskDraft
        if (
          job.maskDataUrl &&
          currentMask &&
          currentMask.targetImageId === task.maskTargetImageId &&
          currentMask.maskDataUrl === job.maskDataUrl
        ) {
          useStore.getState().clearMaskDraft()
        }
      } finally {
        releaseGenerationTask(job.taskId)
      }
    },

    failed(job, failure) {
      try {
        for (const imgId of job.inputImageIds) imageCache.delete(imgId)
        const latestTask = useStore.getState().tasks.find((t) => t.id === job.taskId)
        const event = failure.cancelled ? 'cancel' : 'fail'
        if (!latestTask || !generationActivityMachineAllows(latestTask, event)) return
        // 自己挂的超时 abort 只有这里知道秒数；其余照 module 按错误码映射好的那句。
        let errorMessage = isOwnTimeoutAbortError(failure.error)
          ? createOpenAITimeoutError(job.timeoutSeconds)
          : failure.text
        const networkErrorHint = getApiRequestNetworkErrorHint(failure.error)
        if (networkErrorHint && !errorMessage.includes(IMAGE_FETCH_CORS_HINT)) {
          errorMessage += `\n${networkErrorHint}`
        }
        updateTaskInStore(job.taskId, {
          ...generationPatch(latestTask, event),
          error: errorMessage,
          errorCode: failure.code,
          ...getRawErrorPayload(failure.error),
          customRecoverable: false,
          finishedAt: Date.now(),
          elapsed: Date.now() - job.createdAt,
        })
        // 逐张生成的失败汇总在那一组的卡片上，不一条条弹详情；最后一张失败也要给整组报个数。
        if (latestTask.origin?.kind === 'batch') announceBatchSettled(latestTask.origin.setId)
        // 取消不是失败：卡片已显示「已取消」，不再自动弹出详情去报错。
        else if (!failure.cancelled) useStore.getState().setDetailTaskId(job.taskId)
      } finally {
        releaseGenerationTask(job.taskId)
      }
    },
  }
}

/**
 * 逐张生成的一组全部落定（每张参考图的最新一次尝试都不在跑）时报一次总数，而不是每张各报「已生成 1 张」。
 * 全成：「生成完成，共 N 张图片」；有失败：「已生成 x/N 张」；一张没成就不报，失败看组卡片。
 */
function announceBatchSettled(setId: string) {
  const attempts = batchAttempts(
    useStore.getState().tasks.filter((t) => t.origin?.kind === 'batch' && t.origin.setId === setId),
  )
  if (attempts.length === 0 || attempts.some((t) => t.status === 'running')) return
  const done = attempts.filter((t) => t.status === 'done')
  if (done.length === 0) return
  const { showToast } = useStore.getState()
  if (done.length === attempts.length) {
    const count = done.reduce((sum, t) => sum + t.outputImages.length, 0)
    showToast(i18next.t('toast.generateDone', { ns: 'store', count }), 'success')
    return
  }
  showToast(
    i18next.t('toast.generateDonePartial', {
      ns: 'store',
      done: done.length,
      total: attempts.length,
    }),
    'info',
  )
}

/** 逐张生成（含其重试）共用一个限流：所有批次加起来同时最多发这么多张。 */
const batchLimit = createConcurrencyLimit(BATCH_GENERATE_CONCURRENCY)

function workbenchSink(
  submission: WorkbenchSubmission,
): GenerationSink<WorkbenchJob, WorkbenchVariant> {
  const queued = submission.origin?.kind === 'batch'
  // 一批任务按发起顺序排在列表最前：后开的插在前一条之后，而不是再压到最上面。
  let inserted = 0
  return {
    ...workbenchReport(),
    open(unit) {
      const { prompt, transparent } = unit.context
      const inputImageIds = unit.context.inputImageIds ?? submission.inputImageIds
      const origin =
        submission.origin && unit.context.shotId
          ? { ...submission.origin, shotId: unit.context.shotId }
          : submission.origin
      const task: TaskRecord = {
        id: genId(),
        prompt,
        params: unit.params,
        apiProvider: submission.view.provider,
        apiProfileId: submission.profile.id,
        apiProfileName: submission.view.name,
        apiModel: submission.view.model,
        inputImageIds,
        maskTargetImageId: submission.maskTargetImageId,
        maskImageId: submission.maskImageId,
        transparentOutput: transparent?.transparentOutput,
        transparentPrompt: transparent?.effectivePrompt,
        origin,
        outputImages: [],
        ...projectGenerationActivity(queued ? { phase: 'batch-queued' } : { phase: 'submitting' }),
        activity: queued ? { phase: 'batch-queued' } : { phase: 'submitting' },
        error: null,
        createdAt: submission.createdAt,
        finishedAt: null,
        elapsed: null,
        clientRequestId: unit.clientRequestId,
        platformTask: true,
      }
      const tasks = useStore.getState().tasks
      useStore.getState().setTasks([...tasks.slice(0, inserted), task, ...tasks.slice(inserted)])
      inserted++
      // 这次会话正在提交。清单稍后到达时不能再把它当启动恢复任务重交一次。
      activeGenerationTaskIds.add(task.id)
      // 队列路径由 queueClient 的 POLL_MAX_MS (30 min) 兜底超时，不走前端 watchdog；
      // 否则 BFF 端 retry（Bun socket idle ~300s × 2 + backoff > 600s）会被提前标失败。
      return {
        taskId: task.id,
        createdAt: task.createdAt,
        inputImageIds,
        provider: submission.view.provider,
        timeoutSeconds: submission.view.timeout,
        ...(submission.maskDataUrl ? { maskDataUrl: submission.maskDataUrl } : {}),
        stored: putTask(task),
      }
    },
    ...(queued
      ? {
          schedule(job: WorkbenchJob, send: () => Promise<void>, acknowledge: () => void) {
            // 超过并发的任务先在本地排队：立刻结束受理等待，避免按钮一直锁到前序出图完成。
            if (batchLimit.active + batchLimit.waiting >= BATCH_GENERATE_CONCURRENCY) acknowledge()
            void batchLimit.run(async () => {
              // 排队期间被删掉或中止的那张不再发。
              const latest = useStore.getState().tasks.find((t) => t.id === job.taskId)
              if (!latest || !isGenerationOpen(activityFromRecord(latest))) {
                releaseGenerationTask(job.taskId)
                acknowledge()
                return
              }
              if (activityFromRecord(latest).phase === 'batch-queued') {
                transitionStoredTask(job.taskId, 'release', { batchStartedAt: Date.now() })
              } else if (!latest.batchStartedAt) {
                updateTaskInStore(job.taskId, { batchStartedAt: Date.now() })
              }
              await send()
            })
          },
        }
      : {}),
  }
}

/** initStore 当时还在跑、要等清单再续的任务。清单到达后只动这一集合，随后移除。 */
const pendingCatalogResumeIds = new Set<string>()
/** 正在提交或正在恢复的任务。同一 taskId 不再开第二条提交或第二条轮询。 */
const activeGenerationTaskIds = new Set<string>()

function releaseGenerationTask(taskId: string): void {
  activeGenerationTaskIds.delete(taskId)
  pendingCatalogResumeIds.delete(taskId)
}

function resumePendingCatalogTasks(): void {
  const tasks = useStore.getState().tasks
  for (const id of [...pendingCatalogResumeIds]) {
    const task = tasks.find((item) => item.id === id)
    if (!task || !isResumablePlatformTask(task)) {
      pendingCatalogResumeIds.delete(id)
      continue
    }
    void resumeStoredTask(task)
  }
}

/** 启动恢复：先记下当时的任务，再等清单。失败不把任务标错，清单到达后只续这一批。 */
async function resumePlatformTasksAfterCatalog(): Promise<void> {
  for (const task of useStore.getState().tasks) {
    if (isResumablePlatformTask(task)) pendingCatalogResumeIds.add(task.id)
  }
  if (pendingCatalogResumeIds.size === 0) return
  if (!channelsSettled()) await ensureChannelsLoaded()
  if (!channelsSettled()) return
  resumePendingCatalogTasks()
}

/**
 * 接着跑一条刷新前没跑完的任务：有队列号就跳过 submit 续 poll（不重传输入图），
 * 只有幂等键就照原样重提交，BFF 按键去重、不会双份消耗上游配额。
 * 同一 taskId 已在提交或恢复中就直接跳过；结束（成功、失败或中断）时才从两个集合里拿掉。
 */
async function resumeStoredTask(task: TaskRecord): Promise<void> {
  if (!isResumablePlatformTask(task)) {
    pendingCatalogResumeIds.delete(task.id)
    return
  }
  // 清单还没到时先留在待恢复集合里。Gemini 档案这时会被暂时看成 openai。
  if (!channelsSettled()) return
  if (activeGenerationTaskIds.has(task.id)) return
  activeGenerationTaskIds.add(task.id)
  try {
    const { settings } = useStore.getState()
    const taskProfile = getTaskApiProfile(settings, task)
    if (!taskProfile && task.apiProfileId) {
      updateTaskInStore(task.id, {
        ...generationPatch(task, 'fail'),
        error: i18next.t('task.profileMissing', { ns: 'store' }),
        customRecoverable: false,
        finishedAt: Date.now(),
        elapsed: Date.now() - task.createdAt,
      })
      return
    }
    const savedProfile = taskProfile ?? getActiveApiProfile(settings)
    const profile = task.apiModel
      ? { ...savedProfile, selectedModelId: task.apiModel }
      : savedProfile
    const view = clientProfileToApiProfile(profile)
    const requestSettings = createSettingsForApiProfile(settings, profile)
    const report = workbenchReport()
    const job: WorkbenchJob = {
      taskId: task.id,
      createdAt: task.createdAt,
      inputImageIds: task.inputImageIds,
      provider: task.apiProvider ?? view.provider,
      timeoutSeconds: view.timeout,
      stored: Promise.resolve(),
    }

    if (task.bffRequestId) {
      await resumeGeneration(
        {
          settings: requestSettings,
          prompt: task.prompt,
          params: task.params,
          requestId: task.bffRequestId,
        },
        job,
        report,
      )
      return
    }

    await resumeGeneration(
      {
        settings: requestSettings,
        prompt: task.prompt,
        params: task.params,
        ...(task.clientRequestId ? { clientRequestId: task.clientRequestId } : {}),
        // 输入图只存了 id，位图现从 IndexedDB 读回来。**交给 module 在受监管的范围内读**：
        // 读不回来也是这一次提交失败，要与请求失败一样标错、一样发结算通知。
        resend: async () => {
          const inputs = await loadTaskInputs(task)
          // 遮罩位图记到句柄上：出片后据它判断草稿还是不是这次用的那张。
          if (inputs.maskDataUrl) job.maskDataUrl = inputs.maskDataUrl
          return {
            prompt: requestPromptOf(task, inputs.inputDataUrls.length),
            inputImageDataUrls: inputs.inputDataUrls,
            ...(inputs.maskDataUrl ? { maskDataUrl: inputs.maskDataUrl } : {}),
          }
        },
      },
      job,
      report,
    )
  } finally {
    releaseGenerationTask(task.id)
  }
}

export function updateTaskInStore(taskId: string, patch: Partial<TaskRecord>) {
  const { tasks, setTasks } = useStore.getState()
  const updated = tasks.map((t) => (t.id === taskId ? { ...t, ...patch } : t))
  setTasks(updated)
  const task = updated.find((t) => t.id === taskId)
  if (task) putTask(task)
}

function generationPatch(task: TaskRecord, event: GenerationEvent): Partial<TaskRecord> {
  const activity = applyGenerationActivity(activityFromRecord(task), event)
  return { activity, ...projectGenerationActivity(activity) }
}

function generationActivityMachineAllows(task: TaskRecord, event: GenerationEvent): boolean {
  return generationActivityMachine.allows(activityFromRecord(task).phase, event)
}

function transitionStoredTask(
  taskId: string,
  event: GenerationEvent,
  patch: Partial<TaskRecord> = {},
) {
  const task = useStore.getState().tasks.find((item) => item.id === taskId)
  if (!task) return
  updateTaskInStore(taskId, { ...generationPatch(task, event), ...patch })
}

/** 只读过列表的平台记录只有封面一张；展开详情时才去补齐全部产出。补到的写回缓存，不写进本机任务。 */
const hydratingGenerations = new Set<string>()
async function hydratePlatformGeneration(id: string) {
  const state = useStore.getState()
  const row = state.platformGenerations.find((item) => item.id === id)
  const localRequest = state.tasks.some((task) => task.bffRequestId === id)
  if (
    (!isPlatformGeneration(id) && !localRequest) ||
    (row &&
      'outputs' in row.record &&
      (row.record.status === 'failed' ||
        row.record.status === 'cancelled' ||
        (row.record.status === 'completed' &&
          row.record.archiveStatus === 'ready' &&
          row.record.outputs.length > 0))) ||
    hydratingGenerations.has(id)
  )
    return
  hydratingGenerations.add(id)
  try {
    const detail = await readRemoteGeneration(id)
    if (!detail) return
    await refreshPlatformGeneration(detail)
    // 平台还在跑：这一份补不齐，交给轮询收尾，下次展开也要重读。
    if (detail.status === 'queued' || detail.status === 'in_progress') watchPlatformGeneration(id)
  } finally {
    hydratingGenerations.delete(id)
  }
}
/**
 * 把一条只在平台留有记录的生成搬到本机：产出、参考图、遮罩都下原图存进本机图库，id 换成本机 id，
 * 顺手认出它该用哪个内置 channel 的 profile。复用、编辑、放入画布、重试都要真实像素，所以这些
 * 动作在动手之前先过这里——之后它就是一条普通任务，下游不需要再分情况。
 */
export async function materializeRemoteTask(task: TaskRecord): Promise<TaskRecord> {
  if (!task.remoteOnly) return task
  const detail = await readRemoteGeneration(task.id)
  const outputs = detail
    ? detail.outputs.map((image) => mediaRef(image.mediaId))
    : task.outputImages
  const positions = detail
    ? detail.outputs.map((image) => image.index)
    : (task.outputPositions ?? task.outputImages.map((_, index) => index))
  const inputs = detail ? detail.inputs.map((image) => mediaRef(image.mediaId)) : task.inputImageIds
  const mask = detail?.mask ? mediaRef(detail.mask.mediaId) : (task.maskImageId ?? null)
  const [localizedOutputs, inputImageIds, maskImageId] = await Promise.all([
    Promise.all(outputs.map((ref) => localizeRef(ref, 'generated'))),
    localizeRefs(inputs, 'upload'),
    mask ? localizeRef(mask, 'mask') : Promise.resolve(null),
  ])
  // 取不到的那张丢掉时，位置号跟着丢，剩下的每张仍对得上平台原位置。
  const kept = localizedOutputs.flatMap((id, i) =>
    id === null ? [] : [{ id, position: positions[i] ?? i }],
  )
  const outputImages = kept.map((item) => item.id)
  const localized: TaskRecord = {
    ...task,
    // 平台详情里是发给上游的那一句（防改写前缀、构图指令）；本机卡要的是用户原文，
    // 否则重试时 callImageApi 按 no_rewrite 再钉一遍前缀，卡上也重新露出机器指令。
    prompt: detail ? promptFromGeneration(detail) : task.prompt,
    outputImages,
    outputPositions: kept.map((item) => item.position),
    inputImageIds,
    maskImageId,
    maskTargetImageId: maskImageId ? (inputImageIds[0] ?? null) : null,
    apiProfileId: builtinProfileId(detail?.provider ?? '', task.apiModel ?? ''),
    remoteOnly: undefined,
  }
  await putTask(localized)
  // 平台那条留在缓存里：本机这条 id 相同，合并时压住它，下一次读列表也不会多出一张卡。
  useStore.setState((state) => ({
    tasks: state.tasks.some((item) => item.id === localized.id)
      ? state.tasks.map((item) => (item.id === localized.id ? localized : item))
      : [localized, ...state.tasks],
  }))
  return localized
}

async function localizeRefs(
  refs: readonly string[],
  source: 'generated' | 'upload',
): Promise<string[]> {
  const localized = await Promise.all(refs.map((ref) => localizeRef(ref, source)))
  return localized.filter((id): id is string => id !== null)
}

/** 已经是本机 id 的原样返回；云媒体引用下原图存本机，返回新 id。取不到图返回 null。 */
async function localizeRef(
  ref: string,
  source: 'generated' | 'upload' | 'mask',
): Promise<string | null> {
  if (!ref.startsWith('aip-media:')) return ref
  try {
    // 搬回本机都是点了编辑 / 送画布 / 重试才发生的，插到背景预览之前。
    const dataUrl = await resolveMediaSource(ref, 'original', true)
    const id = await hashDataUrl(dataUrl)
    await putImage({ id, dataUrl, createdAt: Date.now(), source })
    return id
  } catch {
    return null
  }
}

/** 平台记录只给了 provider 与模型；找出承载这个模型的内置 channel，复用时才能切到对的模型。 */
function builtinProfileId(provider: string, model: string): string | undefined {
  const kind = provider === 'gemini' ? 'gemini-queue' : 'openai-queue'
  const channel = getPublicChannels().find(
    (entry) => entry.kind === kind && entry.models.some((item) => item.id === model),
  )
  if (!channel) return undefined
  const settings = normalizeSettings(useStore.getState().settings)
  const existing = settings.profiles.find(
    (item) => item.source === 'builtin-edge' && item.channelId === channel.id,
  )
  if (existing) return existing.id
  const created = createBuiltinEdgeProfile(channel.id, model)
  useStore.getState().setSettings({ profiles: [...settings.profiles, created] })
  return created.id
}

/** 复用一条刚搬回本机的平台记录时连模型一起切过去；不切等于换个模型重跑，不叫复用。 */
function activateTaskProfile(task: TaskRecord) {
  if (!task.apiProfileId || !task.apiModel) return
  const state = useStore.getState()
  const settings = normalizeSettings(state.settings)
  const publicChannels = getPublicChannels()
  state.setSettings({
    profiles: settings.profiles.map((profile) =>
      profile.id === task.apiProfileId
        ? updateSelectedModel(profile, task.apiModel as string, publicChannels)
        : profile,
    ),
    activeProfileId: task.apiProfileId,
  })
}

/**
 * 搬回本机之后输出图换了 id，所以按序号找回调用方点的那一张；本机记录原样返回它给的 id。
 */
function resolveOutputId(
  original: TaskRecord,
  local: TaskRecord,
  imageId?: string,
): string | undefined {
  if (local === original) return imageId ?? original.outputImages?.[0]
  const index = imageId ? original.outputImages.indexOf(imageId) : 0
  return local.outputImages[index >= 0 ? index : 0]
}

/**
 * 重试失败的任务：创建新任务并执行。像素只在平台上的记录先搬回本机，重试和本机记录走同一条路。
 */
export async function retryTask(task: TaskRecord) {
  return retryLocalTask(await materializeRemoteTask(task))
}

/**
 * 重试走的是和首次提交同一条路（门禁、扇出、幂等键都在 `generationJob` 里），所以这里
 * 只把旧任务行翻译成一次新的提交：配置身份取**当前活动**的那份，输入图按 id 读回来。
 */
async function retryLocalTask(task: TaskRecord) {
  const { settings, showToast } = useStore.getState()
  const activeProfile = getActiveApiProfile(settings)
  const activeView = clientProfileToApiProfile(activeProfile)
  const requestSettings = createSettingsForApiProfile(normalizeSettings(settings), activeProfile)
  const taskParams = deriveTaskParams(task.params, settings, task.inputImageIds.length > 0)
  const transparent = taskParams.transparent_output
    ? createTransparentOutputMeta(task.prompt.trim())
    : null
  let inputs: { inputDataUrls: string[]; maskDataUrl?: string }
  try {
    inputs = await loadTaskInputs(task)
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error')
    return
  }

  let acknowledged: Promise<void> = Promise.resolve()
  startGeneration<WorkbenchJob, WorkbenchVariant>(
    {
      settings: requestSettings,
      profile: activeProfile,
      params: taskParams,
      onAcknowledged: (ack) => {
        acknowledged = ack
      },
      // 用户点击重试是新的一单，始终新铸幂等键。
      // 若首次 POST 已落库但回执丢失，随后服务端任务失败，复用旧键会让 replayCommand
      // 一直带回失败的旧单；换渠道时请求哈希也可能对不上。自动重试（queueClient 断网重 POST、
      // 刷新后 resumeGeneration）仍沿用同一键。
      variants: [
        {
          prompt: replaceImageMentionsForApi(
            transparent?.effectivePrompt ?? task.prompt,
            inputs.inputDataUrls.length,
          ),
          inputImageDataUrls: inputs.inputDataUrls,
          ...(inputs.maskDataUrl ? { maskDataUrl: inputs.maskDataUrl } : {}),
          context: { prompt: task.prompt, transparent },
        },
      ],
    },
    workbenchSink({
      profile: activeProfile,
      view: activeView,
      requestSettings,
      createdAt: Date.now(),
      inputImageIds: [...task.inputImageIds],
      maskImageId: task.maskImageId ?? null,
      maskTargetImageId: task.maskTargetImageId ?? null,
      ...(inputs.maskDataUrl ? { maskDataUrl: inputs.maskDataUrl } : {}),
      // 逐张生成的重试留在原来那一组里，顶替失败的那次（见 lib/setHistory）。
      ...(task.origin?.kind === 'batch' ? { origin: task.origin } : {}),
    }),
  )
  await acknowledged
}

/**
 * 复用配置。平台记录走云端复用：它要按 provider+model 认回内置模型、把参考图和遮罩按引用取回来，
 * 而不是照本机 id 读图。
 *
 * 卡片本身就带着提示词、参数、模型和参考图引用（`lib/cloudMirror`），所以不再先读一遍详情——
 * 那一个来回在生产上要一秒，而它取回来的东西用户已经看着了。只有早先版本镜下来、还没被列表刷新过的
 * 卡才回退去读详情。
 *
 * 两条路都在做完之后说一声：云端那条要回源取参考图，两秒往上，输入框又常在视野之外，
 * 不给回执用户看到的就是「点了没反应」。
 */
export async function reuseConfig(task: TaskRecord) {
  if (task.remoteOnly) {
    let source = cloudReuseSourceFromTask(task)
    if (!source) {
      const detail = await readRemoteGeneration(task.id)
      source = detail ? cloudReuseSourceFromGeneration(detail) : null
    }
    if (!source) {
      useStore.getState().showToast(i18next.t('toast.configReuseFailed', { ns: 'store' }), 'error')
      return
    }
    try {
      await reuseCloudGeneration(source, new AbortController().signal)
    } catch {
      useStore.getState().showToast(i18next.t('toast.configReuseFailed', { ns: 'store' }), 'error')
      return
    }
    useStore.getState().showToast(i18next.t('toast.configReused', { ns: 'store' }), 'success')
    return
  }
  return reuseLocalConfig(task)
}

async function reuseLocalConfig(task: TaskRecord) {
  const { settings, setParams, replaceInputImages, setMaskDraft, clearMaskDraft, showToast } =
    useStore.getState()
  const normalizedSettings = normalizeSettings(settings)

  setParams(
    normalizeParamsForSettings(task.params, normalizedSettings, {
      hasInputImages: task.inputImageIds.length > 0,
    }),
  )
  clearMaskDraft()

  // 恢复输入图片
  const imgs: InputImage[] = []
  for (const imgId of task.inputImageIds) {
    const dataUrl = await ensureImageCached(imgId)
    if (dataUrl) {
      imgs.push({ id: imgId, dataUrl })
    }
  }
  // 复用历史配置面向单次生图坐标系：若当前在批量模式先清掉共用参考并回到普通图片生成。
  if (useStore.getState().createTarget === 'batch') {
    useStore.setState({ createTarget: 'generate', batchSharedImages: [], batchZoneNotice: null })
  }
  // 条与提示词一起换：这句话是按这条记录自己的参考图序号写的，分两步写会按旧条重排坏。
  replaceInputImages(imgs, { prompt: task.prompt })
  const maskTargetImageId =
    task.maskTargetImageId ?? (task.maskImageId ? task.inputImageIds[0] : null)
  if (maskTargetImageId && task.maskImageId && imgs.some((img) => img.id === maskTargetImageId)) {
    const maskDataUrl = await ensureImageCached(task.maskImageId)
    if (maskDataUrl) {
      setMaskDraft({
        targetImageId: maskTargetImageId,
        maskDataUrl,
        updatedAt: Date.now(),
      })
    } else {
      clearMaskDraft()
    }
  } else {
    clearMaskDraft()
  }
  // 复用出来的提示词与参数落在生图入口的输入框里，作品入口没有它，不切过去就只剩一句 toast。
  useStore.getState().setAppMode('image')

  showToast(i18next.t('toast.configReused', { ns: 'store' }), 'success')
}

/**
 * 把一张图设成改图目标：先确保它在参考图条里（遮罩编辑器保存时按 inputImages 替换 target，
 * 不在条里遮罩会丢），再打开遮罩编辑器。右键菜单的「编辑」与历史里的「改这张」都走这一条。
 *
 * 这一次的意图是改图，不是附图：哪怕这张图早就在条里、一张都不用加，模型不认参考图也开不了
 * 遮罩——那条规则写在 `lib/referenceDraft` 的准入里，被拒的理由由附图那一步提示。
 */
export function editImageInComposer(image: InputImage): boolean {
  if (useStore.getState().createTarget === 'batch') {
    useStore.getState().setCreateTarget('generate')
  }
  const { settings, attachInputImages, setMaskEditorImageId } = useStore.getState()
  if (!attachInputImages([image], referenceAdmission(getActiveApiProfile(settings), 'edit'))) {
    return false
  }
  setMaskEditorImageId(image.id)
  return true
}

/** 对任务的某张输出图开启遮罩编辑（局部重绘）。不传 imageId 时默认取首张输出图。 */
export async function editOutputImage(task: TaskRecord, imageId?: string) {
  const local = await materializeRemoteTask(task)
  const targetId = resolveOutputId(task, local, imageId)
  if (!targetId) return

  const dataUrl = await ensureImageCached(targetId)
  if (!dataUrl) {
    useStore.getState().showToast(i18next.t('toast.imageMissingForEdit', { ns: 'store' }), 'error')
    return
  }
  editImageInComposer({ id: targetId, dataUrl })
}

/** 画布任务发起时快照的 profile 身份（落历史保真，避免完成时用户已切 profile 而失真）。 */
export type CanvasProfileSnapshot = Pick<
  TaskRecord,
  'apiProvider' | 'apiProfileId' | 'apiProfileName' | 'apiModel'
>

/**
 * 画布生成完成后落一条已完成任务进工作台历史：输出图写 image store，可收藏 / 检索 /
 * 下载 / 复用 prompt，与工作台任务同列展示。画布任务的输入图是选区栅格化的临时合成物，
 * 刻意不落库（inputImageIds 恒空）。历史写入不抛异常；返回 false 时调用方保留结果并提示重试，不能当作持久化成功。
 * profile 身份优先用发起时快照（缺失兜底当前 active profile，如旧占位框恢复）。
 */
export async function addCompletedCanvasTask(args: {
  id?: string
  prompt: string
  params: TaskParams
  images: string[]
  elapsed?: number
  profile?: CanvasProfileSnapshot
}): Promise<boolean> {
  const current = accountScope()
  try {
    const completed = (tasks: TaskRecord[]) =>
      args.id && tasks.some((task) => task.id === args.id && task.status === 'done')
    if (args.id && completed(await getAllTasks())) return true
    if (!current()) return false
    const profile =
      args.profile ??
      (() => {
        const view = clientProfileToApiProfile(getActiveApiProfile(useStore.getState().settings))
        return {
          apiProvider: view.provider,
          apiProfileId: view.id,
          apiProfileName: view.name,
          apiModel: view.model,
        }
      })()
    const { outputIds } = await storeGeneratedImages(args.images, undefined, current)
    if (args.id && completed(await getAllTasks())) return true
    if (!current()) return false
    const finishedAt = Date.now()
    const elapsed = args.elapsed ?? null
    const newTask: TaskRecord = {
      id: args.id ?? genId(),
      prompt: args.prompt,
      params: args.params,
      ...profile,
      inputImageIds: [],
      maskTargetImageId: null,
      maskImageId: null,
      outputImages: outputIds,
      ...projectGenerationActivity({ phase: 'done' }),
      activity: { phase: 'done' },
      error: null,
      createdAt: elapsed != null ? finishedAt - elapsed : finishedAt,
      finishedAt,
      elapsed,
    }
    await putTask(newTask)
    if (!current()) return false
    useStore
      .getState()
      .setTasks([newTask, ...useStore.getState().tasks.filter((task) => task.id !== newTask.id)])
    return true
  } catch (err) {
    console.warn('canvas task history write failed:', err)
    return false
  }
}

/**
 * 把一条任务的输出图送进创作模式画布：取全分辨率原图 → 入 handoff 队列 → 切到 create 模式，
 * 由画布 onMount 消费队列放图。默认送第一张输出图。
 *
 * 平台记录走显式放置（`placeCloudGeneration`）：它带稳定产物身份，重复放只定位已有对象、
 * 不覆盖已经被移动过的那张，也不会和同步送达的产物撞成两个。
 */
export async function sendTaskToCanvas(task: TaskRecord, imageId?: string) {
  if (task.remoteOnly) return placeRemoteOutputOnCanvas(task, imageId)
  const { queueCanvasImages, setAppMode, showToast } = useStore.getState()
  const targetId = imageId ?? task.outputImages?.[0]
  if (!targetId) return

  // Older local records can still contain stable cloud media references.
  // They are not keys in the local images table.
  const cloudMedia = mediaIdentity(targetId)
  const dataUrl = await (cloudMedia
    ? resolveMediaSource(targetId, 'original', true)
    : ensureImageCached(targetId)
  ).catch(() => undefined)
  if (!dataUrl) {
    showToast(
      i18next.t(cloudMedia ? 'toast.canvasPlaceFailed' : 'toast.imageMissingForCanvas', {
        ns: 'store',
      }),
      'error',
    )
    return
  }
  queueCanvasImages([dataUrl])
  setAppMode('canvas')
}

/** 平台记录的输出按序号对回详情里的那一张，再交给显式放置；失败按原因给话说清。 */
async function placeRemoteOutputOnCanvas(task: TaskRecord, imageId?: string) {
  const { showToast } = useStore.getState()
  const detail = await readRemoteGeneration(task.id)
  if (!detail) {
    showToast(i18next.t('toast.canvasPlaceFailed', { ns: 'store' }), 'error')
    return
  }
  // A list card may contain only the cover, which need not be output zero.
  const targetId = imageId ?? task.outputImages[0]
  const mediaId = targetId ? mediaIdentity(targetId) : undefined
  const index = targetId ? task.outputImages.indexOf(targetId) : 0
  const output = mediaId
    ? detail.outputs.find((one) => one.mediaId === mediaId)
    : detail.outputs[index >= 0 ? index : 0]
  if (!output) {
    showToast(i18next.t('toast.imageMissingForCanvas', { ns: 'store' }), 'error')
    return
  }
  try {
    await placeCloudGeneration(detail as GenerationDetail, output, new AbortController().signal)
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : ''
    showToast(
      i18next.t(
        reason === 'project_not_ready' ? 'toast.canvasNotReady' : 'toast.canvasPlaceFailed',
        {
          ns: 'store',
        },
      ),
      'error',
    )
  }
}

/**
 * 本机跑的平台任务在平台上也有一条（`bffRequestId` 指向它，或 id 相同）。作品页对这两条只显示本机卡
 * （`mergeHistory`），本机卡一删，平台那条就露出来——刷新后「删掉的图又回来了」。所以先删平台那条。
 * 平台缓存里有它却删不掉时返回 false，整件事不做；缓存里还没有（没翻到那一页）就尽力删，失败不拦本机删除。
 */
async function deletePlatformCounterpart(task: TaskRecord): Promise<boolean> {
  const id = task.bffRequestId ?? task.id
  const cached = isPlatformGeneration(id)
  if (!cached && !task.bffRequestId) return true
  const ok = await deleteRemoteGeneration(id)
  // 请求期间平台列表可能刚刷新进这一条：按此刻的缓存清，不用请求前的快照。
  if (ok && isPlatformGeneration(id)) await dropPlatformGeneration(id)
  return ok || !cached
}

/** 删除多条记录：平台那些先删平台，本机那些连带清掉孤立图片。 */
export async function removeMultipleTasks(taskIds: string[]) {
  const { tasks, showToast, platformGenerations } = useStore.getState()

  if (!taskIds.length) return

  const owned = new Set(tasks.map((task) => task.id))
  const platformIds = taskIds.filter(
    (id) => !owned.has(id) && platformGenerations.some((row) => row.id === id),
  )
  const deletedPlatformIds = new Set<string>()
  let deleted = 0
  for (const id of platformIds) {
    if (!(await deleteRemoteGeneration(id))) continue
    await dropPlatformGeneration(id)
    deletedPlatformIds.add(id)
    deleted += 1
  }

  const toDelete = new Set<string>()
  for (const task of tasks) {
    if (!taskIds.includes(task.id)) continue
    if (await deletePlatformCounterpart(task)) toDelete.add(task.id)
  }
  deleted += toDelete.size
  // 上面等了网络，期间可能有新任务进来或状态更新：从最新列表里删，别把请求前的快照写回去。
  const { tasks: latest, setTasks } = useStore.getState()
  const remaining = latest.filter((t) => !toDelete.has(t.id))
  // 收集所有被删除任务的关联图片
  const deletedImageIds = new Set<string>()
  for (const t of tasks) {
    if (toDelete.has(t.id)) {
      for (const id of t.inputImageIds || []) deletedImageIds.add(id)
      if (t.maskImageId) deletedImageIds.add(t.maskImageId)
      for (const id of t.outputImages || []) deletedImageIds.add(id)
      for (const id of t.transparentOriginalImages || []) {
        if (id) deletedImageIds.add(id)
      }
    }
  }

  setTasks(remaining)
  for (const id of toDelete) {
    await dbDeleteTask(id)
  }

  // 删库也要等：引用按此刻的最新列表算，期间新进来的任务用到的图不能被当成孤图删掉。
  const stillUsed = await imageIdsInUse(useStore.getState().tasks)

  // 删除孤立图片
  for (const imgId of deletedImageIds) {
    if (!stillUsed.has(imgId) && !referencedNow(imgId)) {
      await deleteImage(imgId)
      imageCache.delete(imgId)
      thumbnailCache.delete(imgId)
    }
  }

  // 仅移除实际删除成功的记录，避免删除失败的平台记录被静默取消选中
  const removed = new Set([...toDelete, ...deletedPlatformIds])
  const { selectedTaskIds } = useStore.getState()
  const newSelection = selectedTaskIds.filter((id) => !removed.has(id))
  if (newSelection.length !== selectedTaskIds.length) {
    useStore.getState().setSelectedTaskIds(newSelection)
  }

  if (deleted < taskIds.length) {
    showToast(i18next.t('toast.taskDeleteFailed', { ns: 'store' }), 'error')
  }
  if (deleted > 0) {
    showToast(i18next.t('toast.tasksDeleted', { ns: 'store', count: deleted }), 'success')
  }
}

/**
 * 收藏是本机对一条记录的标注。本机记录写在记录本身上；平台记录写在它的缓存行上——
 * 平台不知道也不该知道谁收藏了什么，缓存刷新时这个标注留着。
 */
export async function setTaskFavorite(task: TaskRecord, favorite: boolean): Promise<void> {
  if (task.remoteOnly) {
    await setPlatformFavorite(task.id, favorite)
    return
  }
  updateTaskInStore(task.id, { isFavorite: favorite })
}

/**
 * 删除单条记录。平台那条先删平台：本机丢掉不算删，刷新就回来了——删除的权威在平台。
 * 平台删不掉时整件事不做，免得列表和平台各说一套。
 */
export async function removeTask(task: TaskRecord): Promise<boolean> {
  const { showToast } = useStore.getState()
  if (task.remoteOnly) {
    if (!(await deleteRemoteGeneration(task.id))) {
      showToast(i18next.t('toast.taskDeleteFailed', { ns: 'store' }), 'error')
      return false
    }
    await dropPlatformGeneration(task.id)
    showToast(i18next.t('toast.taskDeleted', { ns: 'store' }), 'success')
    return true
  }

  // 本机跑的平台任务在平台上也有一条：只删本机，刷新时平台列表又把它带回来。
  if (!(await deletePlatformCounterpart(task))) {
    showToast(i18next.t('toast.taskDeleteFailed', { ns: 'store' }), 'error')
    return false
  }
  // 等过网络，期间可能有新任务进来：从最新列表里删，别把请求前的快照写回去。
  const { tasks: latest, setTasks: setLatest } = useStore.getState()

  // 收集此任务关联的图片
  const taskImageIds = new Set([
    ...(task.inputImageIds || []),
    ...(task.maskImageId ? [task.maskImageId] : []),
    ...(task.outputImages || []),
    ...(task.transparentOriginalImages || []).filter(Boolean),
  ])

  // 从列表移除
  const remaining = latest.filter((t) => t.id !== task.id)
  setLatest(remaining)
  await dbDeleteTask(task.id)

  // 删库也要等：引用按此刻的最新列表算，期间新进来的任务用到的图不能被当成孤图删掉。
  const stillUsed = await imageIdsInUse(useStore.getState().tasks)

  // 删除孤立图片
  for (const imgId of taskImageIds) {
    if (!stillUsed.has(imgId) && !referencedNow(imgId)) {
      await deleteImage(imgId)
      imageCache.delete(imgId)
      thumbnailCache.delete(imgId)
    }
  }

  showToast(i18next.t('toast.taskDeleted', { ns: 'store' }), 'success')
  return true
}

/**
 * 多图作品只删一张（「我的作品」详情里看着哪张删哪张）。只剩一张时等于删整条记录。
 * 和整条删除一样先删平台那张：本机丢掉不算删，刷新时平台列表会把它带回来。
 * 平台位置号不重排，本机按 `outputPositions` 记住剩下每张对应平台上的哪一张。
 */
// 单张删除一次只跑一个：平台缓存的更新是「读当前 → 整份写回」，两次并发会把先删掉的那张写回来。
let outputDeletes: Promise<unknown> = Promise.resolve()

/**
 * 删掉多图记录里的一张。返回 `kept`：删成了、记录还在；`gone`：整条都没了；`failed`：没删成。
 * 调用方据此决定要不要回到这条记录的详情。
 */
export function removeTaskOutput(
  task: TaskRecord,
  imageIndex: number,
): Promise<'kept' | 'gone' | 'failed'> {
  const run = outputDeletes.then(() => removeTaskOutputNow(task, imageIndex))
  outputDeletes = run.catch(() => undefined)
  return run
}

async function removeTaskOutputNow(
  task: TaskRecord,
  imageIndex: number,
): Promise<'kept' | 'gone' | 'failed'> {
  const { showToast, platformGenerations } = useStore.getState()
  const imageId = task.outputImages[imageIndex]
  if (imageId === undefined) return 'failed'
  if (task.outputImages.length <= 1) return (await removeTask(task)) ? 'gone' : 'failed'

  const remoteId = task.bffRequestId ?? task.id
  const row = platformGenerations.find((item) => item.id === remoteId)
  const positions = task.outputPositions ?? task.outputImages.map((_, index) => index)
  // 平台卡的产出是 `aip-media:` 引用，按媒体认位置；本机卡按记下的对应关系。
  const remoteOutput =
    task.remoteOnly && row && 'outputs' in row.record
      ? row.record.outputs.find((image) => mediaRef(image.mediaId) === imageId)
      : undefined
  // 已记下的位置号优先：两张字节相同的产出共用一个媒体，按媒体只能找到第一张。
  const position = task.remoteOnly
    ? (task.outputPositions?.[imageIndex] ?? remoteOutput?.index)
    : positions[imageIndex]
  const onPlatform = task.remoteOnly || Boolean(row) || Boolean(task.bffRequestId)
  if (onPlatform) {
    const result =
      position === undefined ? null : await deleteRemoteGenerationOutput(remoteId, position)
    if (!result) {
      showToast(i18next.t('toast.imageDeleteFailed', { ns: 'store' }), 'error')
      return 'failed'
    }
    if (result.generationDeleted) {
      if (row) await dropPlatformGeneration(remoteId)
      if (!task.remoteOnly) return (await removeTask(task)) ? 'gone' : 'failed'
      showToast(i18next.t('toast.imageDeleted', { ns: 'store' }), 'success')
      return 'gone'
    }
    if (row && position !== undefined) await dropPlatformGenerationOutput(remoteId, position)
  }
  if (task.remoteOnly) {
    showToast(i18next.t('toast.imageDeleted', { ns: 'store' }), 'success')
    return 'kept'
  }

  // 等过网络，从最新的那条记录上删，别把请求前的快照写回去。按平台位置号找那一张：
  // 本机图片 id 是内容哈希，同一条记录里两张一样的图 id 相同，按 id 找会删错。
  const latest = useStore.getState().tasks.find((item) => item.id === task.id)
  if (!latest) return 'gone'
  const latestPositions = latest.outputPositions ?? latest.outputImages.map((_, i) => i)
  // 平台已经删掉了这个位置，本机就按位置号去掉同一张；本机已经没有这个位置（别处先删了）就不用再动。
  // 只有没记位置号的旧数据才按 id 找，免得删到同 id 的另一张。
  const index =
    position === undefined
      ? latest.outputImages.indexOf(imageId)
      : latestPositions.indexOf(position)
  if (index < 0) return 'kept'
  const without = <T>(list: readonly T[] | undefined) =>
    list ? list.filter((_, i) => i !== index) : undefined
  const transparentOriginal = latest.transparentOriginalImages?.[index]
  const { [imageId]: _params, ...actualParamsByImage } = latest.actualParamsByImage ?? {}
  const { [imageId]: _prompt, ...revisedPromptByImage } = latest.revisedPromptByImage ?? {}
  updateTaskInStore(latest.id, {
    outputImages: without(latest.outputImages) ?? [],
    outputPositions: without(latestPositions),
    ...(latest.transparentOriginalImages
      ? { transparentOriginalImages: without(latest.transparentOriginalImages) }
      : {}),
    ...(latest.actualParamsByImage ? { actualParamsByImage } : {}),
    ...(latest.revisedPromptByImage ? { revisedPromptByImage } : {}),
  })

  const stillUsed = await imageIdsInUse(useStore.getState().tasks)
  for (const id of [imageId, transparentOriginal]) {
    if (!id || stillUsed.has(id) || referencedNow(id)) continue
    await deleteImage(id)
    imageCache.delete(id)
    thumbnailCache.delete(id)
  }
  showToast(i18next.t('toast.imageDeleted', { ns: 'store' }), 'success')
  return 'kept'
}

/** 清空数据选项 */
export interface ClearOptions {
  clearConfig?: boolean
  clearTasks?: boolean
}

/** 清空数据 */
export async function clearData(options: ClearOptions = { clearConfig: true, clearTasks: true }) {
  const {
    setTasks,
    clearInputImages,
    clearBatchSharedImages,
    setBatchZoneNotice,
    clearMaskDraft,
    setSettings,
    setParams,
    showToast,
  } = useStore.getState()

  try {
    if (options.clearTasks) {
      await dbClearTasks()
      await clearImages()
      imageCache.clear()
      thumbnailCache.clear()
      thumbnailBackfillIds.clear()
      setTasks([])
      clearInputImages()
      clearBatchSharedImages()
      setBatchZoneNotice(null)
      clearMaskDraft()
    }

    if (options.clearConfig) {
      setSettings({ ...DEFAULT_SETTINGS })
      setParams({ ...DEFAULT_PARAMS })
    }

    showToast(i18next.t('toast.dataCleared', { ns: 'store' }), 'success')
  } catch {
    showToast(i18next.t('common.fallback', { ns: 'errors' }), 'error')
  }
}

/** 从 dataUrl 解析出 MIME 扩展名和二进制数据 */
function dataUrlToBytes(dataUrl: string): { ext: string; bytes: Uint8Array } {
  const match = dataUrl.match(/^data:image\/(\w+);base64,/)
  const ext = match?.[1] ?? 'png'
  const b64 = dataUrl.replace(/^data:[^;]+;base64,/, '')
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return { ext, bytes }
}

/** 将二进制数据还原为 dataUrl。chunked 编码委托 imageApiShared，防大图 stack overflow。 */
function bytesToDataUrl(bytes: Uint8Array, filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? 'png'
  const mimeMap: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
  }
  return sharedBytesToDataUrl(bytes, mimeMap[ext] ?? 'image/png')
}

function formatExportFileTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
}

/** 导出选项 */
export interface ExportOptions {
  exportConfig?: boolean
  exportTasks?: boolean
}

/** 导出数据为 ZIP */
export async function exportData(
  options: ExportOptions = { exportConfig: true, exportTasks: true },
) {
  try {
    const tasks = options.exportTasks ? await getAllTasks() : []
    const images = options.exportTasks ? await getAllImages() : []
    const { settings } = useStore.getState()
    const exportedAt = Date.now()
    const imageCreatedAtFallback = new Map<string, number>()

    if (options.exportTasks) {
      for (const task of tasks) {
        for (const id of [
          ...(task.inputImageIds || []),
          ...(task.maskImageId ? [task.maskImageId] : []),
          ...(task.outputImages || []),
        ]) {
          const prev = imageCreatedAtFallback.get(id)
          if (prev == null || task.createdAt < prev) {
            imageCreatedAtFallback.set(id, task.createdAt)
          }
        }
      }
    }

    const imageFiles: ExportData['imageFiles'] = {}
    const thumbnailFiles: NonNullable<ExportData['thumbnailFiles']> = {}
    const zipFiles: Record<string, Uint8Array | [Uint8Array, { mtime: Date }]> = {}

    if (options.exportTasks) {
      for (const img of images) {
        const { ext, bytes } = dataUrlToBytes(img.dataUrl)
        const path = `images/${img.id}.${ext}`
        const createdAt = img.createdAt ?? imageCreatedAtFallback.get(img.id) ?? exportedAt
        imageFiles[img.id] = {
          path,
          createdAt,
          source: img.source,
          width: img.width,
          height: img.height,
        }
        zipFiles[path] = [bytes, { mtime: new Date(createdAt) }]

        const thumbnail = await getImageThumbnail(img.id)
        if (thumbnail?.thumbnailDataUrl) {
          const { ext: thumbnailExt, bytes: thumbnailBytes } = dataUrlToBytes(
            thumbnail.thumbnailDataUrl,
          )
          const thumbnailPath = `thumbnails/${img.id}.${thumbnailExt}`
          imageFiles[img.id].width = imageFiles[img.id].width ?? thumbnail.width
          imageFiles[img.id].height = imageFiles[img.id].height ?? thumbnail.height
          thumbnailFiles[img.id] = {
            path: thumbnailPath,
            width: thumbnail.width,
            height: thumbnail.height,
            thumbnailVersion: thumbnail.thumbnailVersion,
          }
          zipFiles[thumbnailPath] = [thumbnailBytes, { mtime: new Date(createdAt) }]
          cacheThumbnail(img.id, {
            dataUrl: thumbnail.thumbnailDataUrl,
            width: thumbnail.width,
            height: thumbnail.height,
            thumbnailVersion: thumbnail.thumbnailVersion,
          })
        }
      }
    }

    const manifest: ExportData = {
      version: 3,
      exportedAt: new Date(exportedAt).toISOString(),
    }

    if (options.exportConfig) {
      // 只导出使用习惯。平台渠道由服务端清单注入，不把模型选择写成可导入的密钥配置。
      const {
        profiles: _profiles,
        activeProfileId: _active,
        ...preferences
      } = normalizeSettings(settings)
      manifest.settings = { ...preferences, profiles: [], activeProfileId: '' }
    }
    if (options.exportTasks) {
      manifest.tasks = tasks
      manifest.imageFiles = imageFiles
      manifest.thumbnailFiles = thumbnailFiles
    }

    zipFiles['manifest.json'] = [
      strToU8(JSON.stringify(manifest, null, 2)),
      { mtime: new Date(exportedAt) },
    ]

    const zipped = zipSync(zipFiles, { level: 6 })
    const blob = new Blob([zipped.buffer as ArrayBuffer], { type: 'application/zip' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `image-playground-${formatExportFileTime(new Date(exportedAt))}.zip`
    a.click()
    URL.revokeObjectURL(url)
    useStore.getState().showToast(i18next.t('toast.exported', { ns: 'store' }), 'success')
  } catch (e) {
    useStore
      .getState()
      .showToast(
        i18next.t('toast.exportFailed', { ns: 'store', reason: describeError(e) }),
        'error',
      )
  }
}

/** 导入选项 */
export interface ImportOptions {
  importConfig?: boolean
  importTasks?: boolean
}

/** 导入 ZIP 数据 */
export async function importData(
  file: File,
  options: ImportOptions = { importConfig: true, importTasks: true },
): Promise<boolean> {
  try {
    const buffer = await file.arrayBuffer()
    const unzipped = unzipSync(new Uint8Array(buffer))

    const manifestBytes = unzipped['manifest.json']
    if (!manifestBytes)
      throw new UserFacingError(i18next.t('error.manifestMissing', { ns: 'store' }))

    const data: ExportData = JSON.parse(strFromU8(manifestBytes))

    const importedImageIds: string[] = []
    if (options.importTasks && data.tasks && data.imageFiles) {
      // 还原图片
      for (const [id, info] of Object.entries(data.imageFiles)) {
        const bytes = unzipped[info.path]
        if (!bytes) continue
        const dataUrl = bytesToDataUrl(bytes, info.path)
        await putImage({
          id,
          dataUrl,
          createdAt: info.createdAt,
          source: info.source,
          width: info.width,
          height: info.height,
        })
        cacheImage(id, dataUrl)
        importedImageIds.push(id)
      }

      for (const [id, info] of Object.entries(data.thumbnailFiles ?? {})) {
        const bytes = unzipped[info.path]
        if (!bytes) continue
        const thumbnailDataUrl = bytesToDataUrl(bytes, info.path)
        await putImageThumbnail({
          id,
          thumbnailDataUrl,
          width: info.width,
          height: info.height,
          thumbnailVersion: info.thumbnailVersion,
        })
        cacheThumbnail(id, {
          dataUrl: thumbnailDataUrl,
          width: info.width,
          height: info.height,
          thumbnailVersion: info.thumbnailVersion,
        })
      }

      for (const task of data.tasks) {
        await putTask(task)
      }

      const tasks = await getAllTasks()
      useStore.getState().setTasks(tasks)
      scheduleThumbnailBackfill(importedImageIds)
    }

    if (options.importConfig && data.settings) {
      const state = useStore.getState()
      state.setSettings(mergeImportedSettings(state.settings, data.settings))
    }

    let msg = i18next.t('toast.imported', { ns: 'store' })
    if (options.importTasks && data.tasks) {
      msg = i18next.t('toast.importedTasks', { ns: 'store', count: data.tasks.length })
    } else if (options.importConfig && data.settings) {
      msg = i18next.t('toast.importedConfig', { ns: 'store' })
    }

    useStore.getState().showToast(msg, 'success')
    return true
  } catch (e) {
    useStore
      .getState()
      .showToast(
        i18next.t('toast.importFailed', { ns: 'store', reason: describeError(e) }),
        'error',
      )
    return false
  }
}

/** `compress` 只给素材开——素材图长期躺在 IndexedDB 里；参考图在提交时由 api.ts 统一压。 */
export async function storeImageFromFile(
  file: File,
  options: { compress?: boolean } = {},
): Promise<{ id: string; dataUrl: string }> {
  const [fitted] = await compressUploadFiles([file])
  const raw = await fileToDataUrl(fitted ?? file)
  const dataUrl = options.compress ? ((await compressInputImageDataUrls([raw]))[0] ?? raw) : raw
  const id = await storeImage(dataUrl, 'upload')
  cacheImage(id, dataUrl)
  return { id, dataUrl }
}

/** 把一张图片存进 image store —— 支持 data/blob/http URL */
export async function storeImageFromUrl(
  src: string,
  fetcher: (input: string) => Promise<Response> = fetch,
): Promise<{ id: string; dataUrl: string }> {
  const res = await fetcher(src)
  const blob = await res.blob()
  if (!blob.type.startsWith('image/'))
    throw new UserFacingError(i18next.t('error.notAnImage', { ns: 'store' }))
  const dataUrl = await blobToDataUrl(blob)
  const id = await storeImage(dataUrl, 'upload')
  cacheImage(id, dataUrl)
  return { id, dataUrl }
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

subscribeChannels(() => {
  if (!channelsSettled()) return
  const current = useStore.getState().settings
  const next = normalizeSettings(current)
  if (next !== current) useStore.setState({ settings: next })
  if (pendingCatalogResumeIds.size === 0) return
  resumePendingCatalogTasks()
})

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}

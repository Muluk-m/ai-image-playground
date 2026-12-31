import { accountRequired, requireAccount } from '../auth/loginPrompt'
import { discardPendingSubmission, queuePendingSubmission } from '../auth/pendingSubmission'
import { describeError, i18next, UserFacingError } from '../i18n'
import {
  type ApiProfile,
  clientProfileToApiProfile,
  getActiveApiProfile,
  normalizeSettings,
  validateClientProfile,
} from '../lib/apiProfiles'
import { accountScope } from '../lib/authScope'
import {
  BATCH_GENERATE_CONCURRENCY,
  BATCH_GENERATE_MAX,
  batchPerImage,
  oversizedReferenceIndexes,
  oversizedReferenceMessage,
} from '../lib/batchGenerate'
import { validateMaskMatchesImage } from '../lib/canvasImage'
import { ensureChannelsLoaded } from '../lib/channels/bootstrapChannels'
import { channelsSettled, subscribeChannels } from '../lib/channels/channelStore'
import type { ClientProfile } from '../lib/channels/types'
import { createConcurrencyLimit } from '../lib/concurrencyLimit'
import {
  deleteImage,
  getAllImageIds,
  getAllTasks,
  getImage,
  hasImage,
  putTask,
  storeImage,
} from '../lib/db'
import {
  activityFromRecord,
  applyGenerationActivity,
  type GenerationEvent,
  generationActivityMachine,
  isGenerationOpen,
  projectGenerationActivity,
  reportEvent,
} from '../lib/generationActivity'
import {
  type GenerationReport,
  type GenerationSink,
  redeliverGeneration,
  resumeGeneration,
  startGeneration,
} from '../lib/generationJob'
import { markHistoryReady } from '../lib/historyReady'
import { IMAGE_FETCH_CORS_HINT } from '../lib/imageApiShared'
import {
  cacheImage,
  deleteCachedImage,
  ensureImageCached,
  mapActualParamsByImage,
  storeGeneratedImages,
} from '../lib/imageCache'
import { orderInputImagesForMask } from '../lib/mask'
import { getChangedParams } from '../lib/paramCompatibility'
import { loadPlatformGenerations } from '../lib/platformGenerations'
import { trackEvent } from '../lib/posthog'
import { remapImageMentions, replaceImageMentionsForApi } from '../lib/promptImageMentions'
import {
  expandPromptSlots,
  getSubmissionImageCount,
  getUnfilledPromptSlots,
  MAX_BATCH_IMAGES,
} from '../lib/promptSlots'
import { referenceAdmission, referenceRefusalMessage } from '../lib/referenceDraft'
import { batchAttempts } from '../lib/setHistory'
import { watchSubmissionContext } from '../lib/submissionContext'
import { noteUserSubmittedTasks } from '../lib/submittedTaskAttention'
import { storedImageDeliveryStatus } from '../lib/taskError'
import { isVideoTask } from '../lib/taskVideo'
import { createTransparentOutputMeta, type TransparentOutputMeta } from '../lib/transparentImage'
import type { AppSettings, InputImage, TaskOrigin, TaskRecord } from '../types'
import {
  clearGenerationPreview,
  retainGenerationPreview,
  startGenerationPreview,
} from './generationPreview'
import { clearPendingPersistedMaskDraft, getPendingPersistedMaskDraft } from './persistence'
import { confirmDialogAsync, imageIdsInUse, updateTaskInStore, useStore } from './state'
import {
  createOpenAITimeoutError,
  createSettingsForApiProfile,
  deriveTaskParams,
  genId,
  getApiRequestNetworkErrorHint,
  getRawErrorPayload,
  getTaskApiProfile,
  isModelAvailableForProfile,
  isOwnTimeoutAbortError,
  isResumablePlatformTask,
  markInterruptedOpenAIRunningTasks,
} from './taskProfile'
import type { PreparedSubmission, PreparedSubmissionOptions } from './types'
import { resumeVideoTask } from './videoGeneration'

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
  // 平台记录的权威在平台，本机只留一份可整体替换的缓存，作品页第一帧靠它有东西可看。
  void loadPlatformGenerations()
  const [failedReads] = await Promise.all([restoreDraftImages(), restoreTaskHistory()])
  // 读盘故障时无法确认图片归属，留到下次启动再清理。
  if (failedReads) return

  // 只枚举 key，保留读盘期间新增的任务、参考图和遮罩。
  const imageIds = await getAllImageIds()
  const referencedIds = await imageIdsInUse(useStore.getState().tasks)
  for (const imgId of imageIds) {
    if (!referencedIds.has(imgId)) await deleteImage(imgId)
  }
}

async function restoreTaskHistory() {
  const initialTasks = useStore.getState().tasks
  let tasks: TaskRecord[]
  let added: TaskRecord[] = []
  try {
    const storedTasks = await getAllTasks()
    const marked = markInterruptedOpenAIRunningTasks(storedTasks)
    tasks = marked.tasks
    await persistTaskMigration(marked.interruptedTasks)
    const current = useStore.getState().tasks
    if (current !== initialTasks) {
      // 草稿可以先恢复，读盘期间刚提交的任务不能被旧快照覆盖。
      const existing = new Set(initialTasks.map((task) => task.id))
      added = current.filter((task) => !existing.has(task.id))
      if (added.length) {
        const addedIds = new Set(added.map((task) => task.id))
        tasks = tasks.filter((task) => !addedIds.has(task.id))
      }
    }
    useStore.getState().setTasks(added.length ? [...added, ...tasks] : tasks)
  } finally {
    // 读盘失败也结束骨架，后面的清理仍不跑。
    markHistoryReady()
  }
  const retiredCustom = tasks.filter((task) => task.customRecoverable)
  if (retiredCustom.length) {
    const cleared = tasks.map((task) =>
      task.customRecoverable ? { ...task, customRecoverable: false } : task,
    )
    tasks = cleared
    useStore.getState().setTasks(added.length ? [...added, ...cleared] : cleared)
    await persistTaskMigration(retiredCustom.map((task) => ({ ...task, customRecoverable: false })))
  }
  // 刷新前没跑完的平台任务要等渠道清单落地再解析档案。清单暂时失败就保持 running，
  // 等后台重试把清单写进来后续跑，不能先写成「找不到配置」。
  void resumePlatformTasksAfterCatalog(tasks)
}

async function restoreDraftImages() {
  const { inputImages, batchSharedImages } = useStore.getState()
  const pending = getPendingPersistedMaskDraft()
  const ids = new Set<string>()
  for (const list of [inputImages, batchSharedImages]) {
    for (const img of list) {
      if (img.dataUrl) cacheImage(img.id, img.dataUrl)
      else ids.add(img.id)
    }
  }
  if (!ids.size && !pending) return
  const started = performance.now()
  const stored = new Map<string, string>()
  const failed = new Set<string>()
  const maskId = pending?.maskImageId
  if (maskId) ids.add(maskId)
  // 批量草稿最多有 50 张遍历图，限制同时读入和转码的原图数。
  const remaining = ids.values()
  const readNext = async () => {
    for (const id of remaining) {
      try {
        const image = await getImage(id)
        if (image?.dataUrl) stored.set(id, image.dataUrl)
      } catch {
        // 临时读盘失败不等于本地记录已删除，不能静默丢掉参考图。
        failed.add(id)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, ids.size) }, readNext))

  // 两区可互移，读盘期间也可能删图、排序或替换内容。只补当前仍为空的原引用。
  function hydrate(list: InputImage[]) {
    if (!list.some((img) => !img.dataUrl && ids.has(img.id))) return list
    const result: InputImage[] = []
    for (const img of list) {
      if (img.dataUrl || !ids.has(img.id)) {
        result.push(img)
        continue
      }
      const dataUrl = stored.get(img.id)
      if (dataUrl) {
        cacheImage(img.id, dataUrl)
        result.push({ id: img.id, dataUrl })
      } else if (failed.has(img.id)) {
        result.push({ ...img, restoreFailed: true })
      }
    }
    return result
  }
  try {
    const current = useStore.getState()
    const images = hydrate(current.inputImages)
    if (images !== current.inputImages) current.replaceInputImages(images)
    const currentShared = useStore.getState().batchSharedImages
    const mergedShared = hydrate(currentShared)
    if (mergedShared !== currentShared) {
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
    const state = useStore.getState()
    const maskDataUrl = maskId && stored.get(maskId)
    if (
      pending &&
      maskId &&
      maskDataUrl &&
      getPendingPersistedMaskDraft() === pending &&
      !state.maskDraft &&
      state.inputImages.some((img) => img.id === pending.targetImageId && img.dataUrl)
    ) {
      cacheImage(maskId, maskDataUrl)
      state.setMaskDraft({ ...pending, maskDataUrl })
    } else if (
      pending &&
      getPendingPersistedMaskDraft() === pending &&
      maskId &&
      (failed.has(maskId) || failed.has(pending.targetImageId))
    ) {
      state.showToast(i18next.t('mask.restoreFailed', { ns: 'store' }), 'error')
    }
  } finally {
    clearPendingPersistedMaskDraft(pending)
  }
  const now = performance.now()
  trackEvent({
    event: 'composer_draft_restored',
    properties: {
      duration_ms: Math.round(now),
      restore_ms: Math.round(now - started),
      input_image_count: inputImages.length + batchSharedImages.length,
      missing_count: ids.size - stored.size - failed.size,
      read_error_count: failed.size,
      has_mask: Boolean(pending),
    },
  })
  return failed.size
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

  // 从已生成结果复用的原图已落盘。不要按 data URL 再算一份不同的 id。
  for (const group of [input.inputImages, sharedImages]) {
    for (const img of group) {
      const stored = await hasImage(img.id)
      if (!current()) return []
      if (!stored) await storeImage(img.dataUrl)
    }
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
      surface: eachImage ? 'batch' : 'workbench',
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
export interface WorkbenchVariant {
  prompt: string
  transparent: TransparentOutputMeta | null
  /** 逐张生成时这一条只带自己那张参考图；缺席即整次提交的那一组。 */
  inputImageIds?: string[]
  /** 逐张生成时这一条在组里的身份：那张参考图在条上的序号（从 1 起）。 */
  shotId?: string
}

/** 一条任务行在工作台的身份。终局只认它，不必再把 task 对象带一路。 */
export interface WorkbenchJob {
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
export async function loadTaskInputs(
  task: TaskRecord,
): Promise<{ inputDataUrls: string[]; maskDataUrl?: string }> {
  const inputDataUrls: string[] = []
  for (const imgId of task.inputImageIds) {
    const dataUrl = await ensureImageCached(imgId)
    if (!dataUrl) throw new UserFacingError(i18next.t('task.inputImageMissing', { ns: 'store' }))
    inputDataUrls.push(dataUrl)
  }
  if (!task.maskImageId && !task.maskTargetImageId) return { inputDataUrls }
  if (
    !task.maskImageId ||
    !task.inputImageIds.length ||
    (task.maskTargetImageId && !task.inputImageIds.includes(task.maskTargetImageId))
  ) {
    throw new UserFacingError(i18next.t('task.maskImageMissing', { ns: 'store' }))
  }
  const maskDataUrl = await ensureImageCached(task.maskImageId)
  if (!maskDataUrl) throw new UserFacingError(i18next.t('task.maskImageMissing', { ns: 'store' }))
  return { inputDataUrls, maskDataUrl }
}

/** 送给上游的那句：透明输出有自己的改写本，`@图N` 要还原成上游认识的说法。 */
export function requestPromptOf(task: TaskRecord, inputCount: number): string {
  const written =
    task.transparentOutput && task.transparentPrompt ? task.transparentPrompt : task.prompt
  return replaceImageMentionsForApi(written, inputCount)
}

export function workbenchReport(): GenerationReport<WorkbenchJob> {
  return {
    persisted: (job) => job.stored.then(() => undefined),

    accepted(job, reference) {
      updateTaskInStore(job.taskId, { bffRequestId: reference.requestId })
    },

    progress(job, queuePhase) {
      transitionStoredTask(job.taskId, reportEvent(queuePhase))
    },

    firstImage(job, image) {
      const task = useStore.getState().tasks.find((t) => t.id === job.taskId)
      if (task?.status === 'running' && !task.transparentOutput) {
        startGenerationPreview(job.taskId, image, task.bffRequestId)
      }
    },

    async delivered(job, result) {
      try {
        // 输入图已持久化到 IndexedDB，内存里这份可以放了（后续按需从 DB 加载）。
        for (const imgId of job.inputImageIds) deleteCachedImage(imgId)
        const task = useStore.getState().tasks.find((t) => t.id === job.taskId)
        if (!task || task.status !== 'running') return

        const { outputIds, transparentOriginalImageIds } = await storeGeneratedImages(
          result.downloadedImages ?? result.images,
          task,
          accountScope(),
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
          deliveryStatus: undefined,
          deliveryPending: undefined,
          error: null,
          errorCode: undefined,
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
        return true
      } finally {
        releaseGenerationTask(job.taskId)
      }
    },

    failed(job, failure) {
      try {
        for (const imgId of job.inputImageIds) deleteCachedImage(imgId)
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
          deliveryStatus: latestTask.bffRequestId ? failure.deliveryStatus : undefined,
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

export function workbenchSink(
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

/** 交付重试复用原任务。过期的点击、连续点击、已经删除的记录都不能落入重新提交。 */
export async function retryImageDelivery(task: TaskRecord): Promise<void> {
  const current = useStore.getState().tasks.find((row) => row.id === task.id)
  if (
    !current ||
    storedImageDeliveryStatus(current) !== 'retryable' ||
    current.status !== 'error' ||
    !current.bffRequestId ||
    current.bffRequestId !== task.bffRequestId ||
    activeGenerationTaskIds.has(task.id)
  )
    return
  const pending = {
    ...current,
    ...generationPatch(current, 'retry'),
    error: null,
    finishedAt: null,
    elapsed: null,
  }
  updateTaskInStore(task.id, pending)
  await resumeStoredTask(pending)
}

function releaseGenerationTask(taskId: string): void {
  const task = useStore.getState().tasks.find((row) => row.id === taskId)
  if (task?.status === 'error' && task.deliveryStatus === 'retryable')
    retainGenerationPreview(taskId)
  else clearGenerationPreview(taskId)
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
async function resumePlatformTasksAfterCatalog(tasks: readonly TaskRecord[]): Promise<void> {
  for (const task of tasks) {
    // 只续刷新前正在取图的任务。历史失败仍由用户点重试，避免每次启动都下载过期结果。
    if (!isResumablePlatformTask(task)) continue
    if (storedImageDeliveryStatus(task) === 'retryable' && task.bffRequestId)
      void resumeStoredTask(task)
    else pendingCatalogResumeIds.add(task.id)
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
  if (!channelsSettled() && storedImageDeliveryStatus(task) !== 'retryable') return
  if (activeGenerationTaskIds.has(task.id)) return
  activeGenerationTaskIds.add(task.id)
  try {
    if (isVideoTask(task)) {
      await resumeVideoTask(task)
      return
    }
    const { settings } = useStore.getState()
    const taskProfile = getTaskApiProfile(settings, task)
    if (!taskProfile && task.apiProfileId && storedImageDeliveryStatus(task) !== 'retryable') {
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

    if (storedImageDeliveryStatus(task) === 'retryable' && task.bffRequestId) {
      await redeliverGeneration(job, report, task.bffRequestId)
      return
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

subscribeChannels(() => {
  if (!channelsSettled()) return
  if (pendingCatalogResumeIds.size === 0) return
  resumePendingCatalogTasks()
})

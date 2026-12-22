import {
  type GenerationDeleteScope,
  type GenerationDetail,
  projectArtifactId,
  type VideoDuration,
} from '@image-playground/shared'
import { describeError, i18next, UserFacingError } from '../i18n'
import {
  clientProfileToApiProfile,
  getActiveApiProfile,
  normalizeSettings,
} from '../lib/apiProfiles'
import { applyVideoDraftToStore, getCanvasWorkspaceProvider } from '../lib/appStorePort'
import { accountScope, isUserStorageScope } from '../lib/authScope'
import { isClientCapabilityEnabled } from '../lib/clientCapabilities'
import { mediaIdentity, resolveMediaSource } from '../lib/cloudMedia'
import {
  deleteTask as dbDeleteTask,
  deleteImage,
  getAllTasks,
  hashDataUrl,
  putTask,
} from '../lib/db'
import { projectGenerationActivity } from '../lib/generationActivity'
import { startGeneration } from '../lib/generationJob'
import { newGenerationConfirmation } from '../lib/generationRetryConfirmation'
import { whenHistoryReady } from '../lib/historyReady'
import {
  deleteCachedImageAndThumbnail,
  ensureImageCached,
  storeGeneratedImages,
} from '../lib/imageCache'
import { normalizeParamsForSettings } from '../lib/paramCompatibility'
import { placeCloudGeneration } from '../lib/placeCloudGeneration'
import {
  cloudReuseSourceFromGeneration,
  dropPlatformGeneration,
  dropPlatformGenerationOutput,
  dropPlatformGenerations,
  isPlatformGeneration,
  promptFromGeneration,
  setPlatformFavorites,
  whenPlatformCacheLoaded,
} from '../lib/platformGenerations'
import { replaceImageMentionsForApi } from '../lib/promptImageMentions'
import { referenceAdmission } from '../lib/referenceDraft'
import {
  deleteRemoteGeneration,
  deleteRemoteGenerationOutput,
  deleteRemoteGenerations,
  deleteRemoteGenerationsMatching,
  isGenerationId,
  mediaRef,
  readRemoteGeneration,
  reportFavoritesSynced,
  setRemoteFavorites,
} from '../lib/remoteGenerations'
import { cloudReuseSourceFromTask, reuseCloudGeneration } from '../lib/reuseCloudGeneration'
import { storedImageDeliveryStatus } from '../lib/taskError'
import {
  captureTaskVideoPoster,
  fallbackVideoPoster,
  hasExplicitVideoRoles,
  isHomeDirectVideoCompatible,
  isVideoTask,
  taskVideoOutputUrl,
  videoGenerationRecordFromTask,
  videoRequestFromMeta,
} from '../lib/taskVideo'
import { createTransparentOutputMeta } from '../lib/transparentImage'
import type { InputImage, TaskParams, TaskRecord } from '../types'
import {
  loadTaskInputs,
  retryImageDelivery,
  type WorkbenchJob,
  type WorkbenchVariant,
  workbenchSink,
} from './generation'
import {
  confirmDialogAsync,
  imageIdsInUse,
  referencedNow,
  updateTaskInStore,
  updateTasksInStore,
  useStore,
} from './state'
import {
  builtinProfileId,
  createSettingsForApiProfile,
  deriveTaskParams,
  genId,
  localizeRef,
} from './taskProfile'
import type { CanvasProfileSnapshot } from './types'
import { retryVideoTask, submitPreparedVideo } from './videoGeneration'

/**
 * 把一条只在平台留有记录的生成搬到本机：产出、参考图、遮罩都下原图存进本机图库，id 换成本机 id，
 * 顺手认出它该用哪个内置 channel 的 profile。重试时参考图和遮罩必须完整，不能悄悄改变图片序号。
 */
export async function materializeRemoteTask(task: TaskRecord): Promise<TaskRecord> {
  if (!task.remoteOnly) return task
  const current = accountScope()
  const detail = await readRemoteGeneration(task.id)
  if (!current()) throw new Error('account_changed')
  const outputs = detail
    ? detail.outputs.map((image) => mediaRef(image.mediaId))
    : task.outputImages
  const positions = detail
    ? detail.outputs.map((image) => image.index)
    : (task.outputPositions ?? task.outputImages.map((_, index) => index))
  const inputs = detail ? detail.inputs.map((image) => mediaRef(image.mediaId)) : task.inputImageIds
  const mask = detail?.mask ? mediaRef(detail.mask.mediaId) : (task.maskImageId ?? null)
  if (
    inputs.length < task.inputImageIds.length ||
    inputs.some(
      (ref, i) => task.inputImageIds[i]?.startsWith('aip-media:') && task.inputImageIds[i] !== ref,
    )
  )
    throw new UserFacingError(i18next.t('task.inputImageMissing', { ns: 'store' }))
  if (mask && !inputs.length)
    throw new UserFacingError(i18next.t('task.maskImageMissing', { ns: 'store' }))
  const [localizedOutputs, inputImageIds, maskImageId] = await Promise.all([
    Promise.all(outputs.map((ref) => localizeRef(ref, 'generated'))),
    Promise.all(
      inputs.map(async (ref) => {
        const id = await localizeRef(ref, 'upload')
        if (!id) throw new UserFacingError(i18next.t('task.inputImageMissing', { ns: 'store' }))
        return id
      }),
    ),
    mask ? localizeRef(mask, 'mask') : Promise.resolve(null),
  ])
  if (!current()) throw new Error('account_changed')
  if (mask && !maskImageId)
    throw new UserFacingError(i18next.t('task.maskImageMissing', { ns: 'store' }))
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
  if (!current()) throw new Error('account_changed')
  // 平台那条留在缓存里：本机这条 id 相同，合并时压住它，下一次读列表也不会多出一张卡。
  useStore.setState((state) => ({
    tasks: state.tasks.some((item) => item.id === localized.id)
      ? state.tasks.map((item) => (item.id === localized.id ? localized : item))
      : [localized, ...state.tasks],
  }))
  return localized
}

/**
 * 重试失败的任务：创建新任务并执行。像素只在平台上的记录先搬回本机，重试和本机记录走同一条路。
 */
export async function retryTask(task: TaskRecord) {
  const state = useStore.getState()
  task = state.tasks.find((row) => row.id === task.id) ?? task
  if (task.status !== 'done') {
    const delivery = storedImageDeliveryStatus(task)
    if (delivery === 'retryable') return retryImageDelivery(task)
    if (delivery === 'unavailable') return retryUnavailableDelivery(task)
  }
  if (isVideoTask(task)) {
    if (!task.remoteOnly) return retryVideoTask(task)
    const { showToast } = useStore.getState()
    const sameAccount = accountScope()
    if (!task.apiModel || !task.video) {
      showToast(i18next.t('reject.modelUnsupported', { ns: 'video' }), 'error')
      return
    }
    if (task.inputImageIds.length > 2 && !hasExplicitVideoRoles(task.video)) {
      showToast(i18next.t('reject.modeUnsupported', { ns: 'video' }), 'error')
      return
    }
    try {
      const inputImages = await Promise.all(
        task.inputImageIds.map(async (ref): Promise<InputImage> => {
          const dataUrl = await resolveMediaSource(ref, 'original', true)
          return { id: await hashDataUrl(dataUrl), dataUrl }
        }),
      )
      if (!sameAccount()) return
      const videoRequest = videoRequestFromMeta(task.video, inputImages.length)
      let acknowledged: Promise<void> = Promise.resolve()
      await submitPreparedVideo(
        {
          prompt: task.prompt,
          video: {
            model: task.apiModel,
            duration: task.video.durationSeconds as VideoDuration,
            aspectRatio: task.video.aspectRatio,
            resolution: task.video.resolution,
            ...(task.video.voices?.length ? { voices: [...task.video.voices] } : {}),
          },
          videoRequest,
          inputImages,
        },
        {
          isCurrent: sameAccount,
          onAcknowledged: (ack) => {
            acknowledged = ack
          },
        },
      )
      await acknowledged
    } catch {
      if (sameAccount()) {
        showToast(i18next.t('task.inputImageMissing', { ns: 'store' }), 'error')
      }
    }
    return
  }
  const current = accountScope()
  let local: TaskRecord
  try {
    local = await materializeRemoteTask(task)
  } catch (error) {
    if (current()) useStore.getState().showToast(describeError(error), 'error')
    return
  }
  if (current()) return retryLocalTask(local)
}

const replacingUnavailableTasks = new Set<string>()

/** Keep the original row locked across the dialog, input reads and the new submission receipt. */
async function retryUnavailableDelivery(task: TaskRecord): Promise<void> {
  if (replacingUnavailableTasks.has(task.id) || useStore.getState().confirmDialog) return
  const current = accountScope()
  replacingUnavailableTasks.add(task.id)
  try {
    if (!(await confirmDialogAsync(newGenerationConfirmation())) || !current()) return
    const latest = useStore.getState().tasks.find((row) => row.id === task.id)
    if (latest?.status === 'error' && storedImageDeliveryStatus(latest) === 'unavailable') {
      await retryLocalTask(latest)
    }
  } catch (error) {
    if (current()) useStore.getState().showToast(describeError(error), 'error')
  } finally {
    replacingUnavailableTasks.delete(task.id)
  }
}

async function readHistoryInputs(task: TaskRecord) {
  const current = accountScope()
  try {
    const inputs = await loadTaskInputs(task)
    return current() ? inputs : null
  } catch (error) {
    if (current()) useStore.getState().showToast(describeError(error), 'error')
    return null
  }
}

/**
 * 重试走的是和首次提交同一条路（门禁、扇出、幂等键都在 `generationJob` 里），所以这里
 * 只把旧任务行翻译成一次新的提交：配置身份取**当前活动**的那份，输入图按 id 读回来。
 */
async function retryLocalTask(task: TaskRecord) {
  const { settings } = useStore.getState()
  const activeProfile = getActiveApiProfile(settings)
  const activeView = clientProfileToApiProfile(activeProfile)
  const requestSettings = createSettingsForApiProfile(normalizeSettings(settings), activeProfile)
  const taskParams = deriveTaskParams(task.params, settings, task.inputImageIds.length > 0)
  const transparent = taskParams.transparent_output
    ? createTransparentOutputMeta(task.prompt.trim())
    : null
  const inputs = await readHistoryInputs(task)
  if (!inputs) return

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
    const current = accountScope()
    try {
      let source = cloudReuseSourceFromTask(task)
      if (!source) {
        const detail = await readRemoteGeneration(task.id)
        if (!current()) return
        if (!detail) throw new Error('generation_unavailable')
        source = cloudReuseSourceFromGeneration(detail)
        if (
          source.inputs.length < task.inputImageIds.length ||
          (task.maskImageId && !source.mask)
        ) {
          throw new Error('input_unavailable')
        }
      }
      await reuseCloudGeneration(source, new AbortController().signal)
      if (!current()) return
    } catch (err) {
      if (!current()) return
      const msg =
        err instanceof Error && err.message === 'mode_unsupported'
          ? i18next.t('reject.modeUnsupported', { ns: 'video' })
          : i18next.t('toast.configReuseFailed', { ns: 'store' })
      useStore.getState().showToast(msg, 'error')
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
  // 参考图与遮罩全部就绪再替换草稿，读取中途失败不能覆盖用户正写的内容。
  const inputs = await readHistoryInputs(task)
  if (!inputs) return
  const imgs = task.inputImageIds.map((id, index) => ({
    id,
    dataUrl: inputs.inputDataUrls[index]!,
  }))
  if (isVideoTask(task) && task.video && task.apiModel) {
    if (!isHomeDirectVideoCompatible(task.video, task.inputImageIds.length)) {
      showToast(i18next.t('reject.modeUnsupported', { ns: 'video' }), 'error')
      return
    }
    applyVideoDraftToStore({
      model: task.apiModel,
      duration: task.video.durationSeconds as VideoDuration,
      aspectRatio: task.video.aspectRatio,
      resolution: task.video.resolution,
      ...(task.video.voices?.length ? { voices: task.video.voices } : {}),
    })
    useStore.setState({ createTarget: 'video', batchSharedImages: [], batchZoneNotice: null })
    // 先清遮罩再替换视频首尾帧，避免旧遮罩的 targetImageId 把尾帧强行排到第一位导致首尾颠倒。
    clearMaskDraft()
    replaceInputImages(imgs, { prompt: task.prompt })
    useStore.getState().setAppMode('image')
    showToast(i18next.t('toast.configReused', { ns: 'store' }), 'success')
    return
  }

  const normalizedSettings = normalizeSettings(settings)

  setParams(
    normalizeParamsForSettings(task.params, normalizedSettings, {
      hasInputImages: task.inputImageIds.length > 0,
    }),
  )
  clearMaskDraft()

  // 复用历史配置面向单次生图坐标系：若当前在批量或视频模式先切回普通图片生成。
  if (
    useStore.getState().createTarget === 'batch' ||
    useStore.getState().createTarget === 'video'
  ) {
    useStore.setState({ createTarget: 'generate', batchSharedImages: [], batchZoneNotice: null })
  }
  // 条与提示词一起换：这句话是按这条记录自己的参考图序号写的，分两步写会按旧条重排坏。
  replaceInputImages(imgs, { prompt: task.prompt })
  const maskTargetImageId =
    task.maskTargetImageId ?? (task.maskImageId ? task.inputImageIds[0] : null)
  if (maskTargetImageId && inputs.maskDataUrl) {
    setMaskDraft({
      targetImageId: maskTargetImageId,
      maskDataUrl: inputs.maskDataUrl,
      updatedAt: Date.now(),
    })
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
  if (isVideoTask(task)) return
  // 只取用户选中的产出，其他图或旧输入已失效也不影响这次编辑。
  const ref = imageId ?? task.outputImages[0]
  if (!ref) return
  const current = accountScope()
  const targetId = await localizeRef(ref, 'generated')
  if (!current()) return
  const dataUrl = targetId ? await ensureImageCached(targetId) : undefined
  if (!current()) return
  if (!targetId || !dataUrl) {
    useStore.getState().showToast(i18next.t('toast.imageMissingForEdit', { ns: 'store' }), 'error')
    return
  }
  editImageInComposer({ id: targetId, dataUrl })
}

/** 画布任务发起时快照的 profile 身份（落历史保真，避免完成时用户已切 profile 而失真）。 */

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
  if (isVideoTask(task)) return placeLocalVideoOnCanvas(task)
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

async function placeLocalVideoOnCanvas(task: TaskRecord) {
  const { showToast, setAppMode } = useStore.getState()
  const taskId = task.bffRequestId ?? task.id
  const outputIndex = task.outputPositions?.[0] ?? 0
  const videoUrl = taskVideoOutputUrl(task)
  if (!videoUrl) {
    showToast(i18next.t('toast.canvasPlaceFailed', { ns: 'store' }), 'error')
    return
  }
  const sameAccount = accountScope()
  try {
    const canvasProvider = getCanvasWorkspaceProvider()
    const workspace = canvasProvider.currentWorkspace()
    const projectId = canvasProvider.currentProjectId()
    const isCurrent = () =>
      sameAccount() &&
      canvasProvider.currentWorkspace() === workspace &&
      canvasProvider.currentProjectId() === projectId
    const artifactId = projectArtifactId(taskId, outputIndex)
    const mediaId = task.outputImages?.[0] ? mediaIdentity(task.outputImages[0]) : undefined
    const poster =
      (await captureTaskVideoPoster(videoUrl)) ?? fallbackVideoPoster(task.video?.aspectRatio)
    const generation = videoGenerationRecordFromTask(task)
    await workspace.ready
    if (!isCurrent()) return
    if (workspace.getSnapshot().loadFailed) throw new Error('project_unavailable')
    const result = await workspace.sink.place(
      [
        {
          artifactId,
          taskId,
          name: task.prompt,
          prompt: task.prompt,
          dataUrl: poster,
          video: {
            ...(mediaId ? { mediaId } : {}),
            taskId,
            outputIndex,
            ...(generation ? { generation } : {}),
          },
        },
      ],
      { isCurrent },
    )
    if (!isCurrent()) return
    if (result !== 'placed') throw new Error('project_not_ready')
    if (!(await workspace.flush())) throw new Error('save_failed')
    if (!isCurrent()) return
    workspace.sink.focus([artifactId])
    setAppMode('canvas')
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : ''
    showToast(
      i18next.t(
        reason === 'project_not_ready' ? 'toast.canvasNotReady' : 'toast.canvasPlaceFailed',
        { ns: 'store' },
      ),
      'error',
    )
  }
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

/**
 * 删除多条记录：平台那些先删平台，本机那些连带清掉孤立图片。返回是否全部删成；
 * `silent` 时不弹提示，由调用方说结果。
 */
export async function removeMultipleTasks(
  taskIds: string[],
  { silent = false } = {},
): Promise<boolean> {
  const { tasks, showToast, platformGenerations } = useStore.getState()

  if (!taskIds.length) return true

  const requested = new Set(taskIds)
  const cached = new Set(platformGenerations.map((row) => row.id))
  const owned = new Set(tasks.map((task) => task.id))
  const platformIds = taskIds.filter((id) => !owned.has(id) && cached.has(id))
  // 本机卡在平台上的那一条要一起删，规则同 `deletePlatformCounterpart`。
  const local = tasks
    .filter((task) => requested.has(task.id))
    .map((task) => ({ task, remoteId: task.bffRequestId ?? task.id }))
  const counterparts = local
    .filter(({ task, remoteId }) => task.bffRequestId || cached.has(remoteId))
    .map(({ remoteId }) => remoteId)
  const remoteIds = [...new Set([...platformIds, ...counterparts])]
  const gone = remoteIds.length ? await deleteRemoteGenerations(remoteIds) : new Set<string>()
  if (gone.size) await dropPlatformGenerations(gone)

  const deletedPlatformIds = new Set(platformIds.filter((id) => gone.has(id)))
  const toDelete = new Set(
    local
      .filter(({ remoteId }) => gone.has(remoteId) || !isPlatformGeneration(remoteId))
      .map(({ task }) => task.id),
  )
  const deleted = deletedPlatformIds.size + toDelete.size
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
      deleteCachedImageAndThumbnail(imgId)
    }
  }

  // 仅移除实际删除成功的记录，避免删除失败的平台记录被静默取消选中
  const removed = new Set([...toDelete, ...deletedPlatformIds])
  const { selectedTaskIds } = useStore.getState()
  const newSelection = selectedTaskIds.filter((id) => !removed.has(id))
  if (newSelection.length !== selectedTaskIds.length) {
    useStore.getState().setSelectedTaskIds(newSelection)
  }

  const complete = deleted >= taskIds.length
  if (silent) return complete
  if (!complete) {
    showToast(i18next.t('toast.taskDeleteFailed', { ns: 'store' }), 'error')
  }
  if (deleted > 0) {
    showToast(i18next.t('toast.tasksDeleted', { ns: 'store', count: deleted }), 'success')
  }
  return complete
}

/** 删掉当前筛选下的全部作品：平台按范围一次删完（含没翻到的），`loadedIds` 是已经在页面上的那些。 */
export async function removeMatchingWorks(
  scope: GenerationDeleteScope,
  loadedIds: string[],
): Promise<void> {
  const sameAccount = accountScope()
  const remoteDeleted = await deleteRemoteGenerationsMatching(scope)
  if (!sameAccount()) return
  const complete = remoteDeleted && (await removeMultipleTasks(loadedIds, { silent: true }))
  useStore
    .getState()
    .showToast(
      i18next.t(complete ? 'toast.worksDeleted' : 'toast.taskDeleteFailed', { ns: 'store' }),
      complete ? 'success' : 'error',
    )
}

const platformIdOf = (task: TaskRecord) => task.bffRequestId ?? task.id

/** 平台上可能有对应记录的那些 id；没登录或没开云同步时收藏只存在本机。 */
function favoritePlatformIds(tasks: readonly TaskRecord[]): string[] {
  if (!isUserStorageScope() || !isClientCapabilityEnabled('accounts:sync')) return []
  return tasks.map(platformIdOf).filter(isGenerationId)
}

/** 收藏请求排队发，连点时平台按点击顺序收到；序号认出哪一次是最后一次。 */
let favoriteQueue: Promise<unknown> = Promise.resolve()
const favoriteTurns = new Map<string, number>()
let favoriteTurn = 0

function sendFavorites(ids: readonly string[], favorite: boolean) {
  const sameAccount = accountScope()
  const sent = favoriteQueue.then(() => (sameAccount() ? setRemoteFavorites(ids, favorite) : null))
  favoriteQueue = sent.catch(() => undefined)
  return sent
}

/**
 * 收藏 / 取消收藏。收藏着的作品平台不会到期删除，所以要平台收下才算数：
 * 界面先变、标成待确认，平台没收下就退回原样并提示，不让用户以为已经留住了。
 */
export async function setTasksFavorite(
  tasks: readonly TaskRecord[],
  favorite: boolean,
): Promise<boolean> {
  const changed = tasks.filter((task) => Boolean(task.isFavorite) !== favorite)
  const remote = new Set(favoritePlatformIds(changed))
  const sameAccount = accountScope()
  const { tasks: stored, platformGenerations } = useStore.getState()
  const tasksBefore = new Map(stored.map((task) => [task.id, task]))
  const rowsBefore = new Map(platformGenerations.map((row) => [row.id, row]))
  const turn = ++favoriteTurn
  for (const id of remote) favoriteTurns.set(id, turn)

  const local = changed.filter((task) => !task.remoteOnly)
  updateTasksInStore(
    new Map(local.map((task) => [task.id, { isFavorite: favorite, favoriteSynced: false }])),
  )
  await setPlatformFavorites(new Map([...remote].map((id) => [id, { pending: favorite }])))
  if (!remote.size) return true

  const result = await sendFavorites([...remote], favorite)
  if (!result || !sameAccount()) return false
  const latest = (id: string) => favoriteTurns.get(id) === turn
  // 只在平台上的作品，平台说没有就是没留住；本机作品平台上没有对应记录时，收藏留在本机即可。
  const lost = (task: TaskRecord) =>
    result.failed.has(platformIdOf(task)) ||
    (task.remoteOnly === true && !result.saved.has(platformIdOf(task)))
  const settled = changed.filter((task) => remote.has(platformIdOf(task)))
  updateTasksInStore(
    new Map(
      settled
        .filter((task) => !task.remoteOnly && latest(platformIdOf(task)))
        .map((task) => {
          const before = tasksBefore.get(task.id)
          return [
            task.id,
            lost(task)
              ? { isFavorite: before?.isFavorite, favoriteSynced: before?.favoriteSynced }
              : { favoriteSynced: true },
          ]
        }),
    ),
  )
  const rows = useStore.getState().platformGenerations
  const pendingNow = new Map(rows.map((row) => [row.id, row.favorite]))
  await setPlatformFavorites(
    new Map(
      settled.map((task) => {
        const id = platformIdOf(task)
        const pending = latest(id)
          ? lost(task)
            ? rowsBefore.get(id)?.favorite
            : undefined
          : pendingNow.get(id)
        return [id, { pending, ...(result.saved.has(id) ? { confirmed: favorite } : {}) }]
      }),
    ),
  )
  const failed = settled.some((task) => latest(platformIdOf(task)) && lost(task))
  if (failed)
    useStore.getState().showToast(i18next.t('toast.favoriteFailed', { ns: 'store' }), 'error')
  return !failed
}

let favoritesReported: (() => boolean) | null = null

/**
 * 补传平台还没确认的收藏：旧版只存在本机的，和上次关页面、断网没发出去的。没传成的下次读作品列表
 * 时再来。全部传完才告诉平台「补传完了」，在此之前这个账号的作品不会到期。
 */
export async function syncLocalFavorites(): Promise<void> {
  const sameAccount = accountScope()
  await whenHistoryReady()
  await whenPlatformCacheLoaded()
  if (!sameAccount()) return
  const { tasks, platformGenerations } = useStore.getState()
  const local = tasks.filter((task) => task.isFavorite && !task.favoriteSynced)
  for (const favorite of [true, false]) {
    const rows = platformGenerations.filter((row) => row.favorite === favorite)
    const ids = [
      ...new Set([...(favorite ? favoritePlatformIds(local) : []), ...rows.map((row) => row.id)]),
    ].filter(isGenerationId)
    if (!ids.length) continue
    const turns = new Map(ids.map((id) => [id, favoriteTurns.get(id)]))
    const result = await sendFavorites(ids, favorite)
    if (!result || !sameAccount()) return
    // 补传途中用户又点过的，由那一次点击收尾。
    const done = new Set(
      ids.filter((id) => !result.failed.has(id) && favoriteTurns.get(id) === turns.get(id)),
    )
    if (favorite)
      updateTasksInStore(
        new Map(
          local
            .filter((task) => done.has(platformIdOf(task)))
            .map((task) => [task.id, { favoriteSynced: true }]),
        ),
      )
    await setPlatformFavorites(
      new Map([...done].map((id) => [id, result.saved.has(id) ? { confirmed: favorite } : {}])),
    )
    if (result.failed.size) return
  }
  if (favoritesReported?.()) return
  if ((await reportFavoritesSynced()) && sameAccount()) favoritesReported = sameAccount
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
      deleteCachedImageAndThumbnail(imgId)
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
    deleteCachedImageAndThumbnail(id)
  }
  showToast(i18next.t('toast.imageDeleted', { ns: 'store' }), 'success')
  return 'kept'
}

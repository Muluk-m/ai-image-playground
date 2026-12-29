import {
  type ResultImageMeta,
  type VideoDuration,
  type VideoRequest,
  videoPromptRejection,
  videoRateMultiplier,
  videoRequestRejection,
} from '@image-playground/shared'
import { accountRequired, requireAccount } from '../auth/loginPrompt'
import { discardPendingSubmission, queuePendingSubmission } from '../auth/pendingSubmission'
import { videoRejectionText } from '../features/video/lib/labels'
import { useVideoStore } from '../features/video/store'
import type { VideoDraft } from '../features/video/types'
import { i18next, UserFacingError } from '../i18n'
import { accountScope } from '../lib/authScope'
import { getStoredChannels } from '../lib/channels/channelStore'
import { awaitQueueOutputs, submitVideoRequest } from '../lib/channels/queueClient'
import type { PublicChannel } from '../lib/channels/types'
import { videoModelOptions } from '../lib/channels/videoChannels'
import { isClientCapabilityEnabled } from '../lib/clientCapabilities'
import { putTask, storeImage } from '../lib/db'
import {
  activityFromRecord,
  applyGenerationActivity,
  projectGenerationActivity,
  reportEvent,
} from '../lib/generationActivity'
import { generationIntent, generationRequest } from '../lib/generationAnalytics'
import { admitGeneration, superviseGeneration } from '../lib/generationJob'
import { ensureImageCached } from '../lib/imageCache'
import { refreshPlatformGeneration } from '../lib/platformGenerations'
import { notifyPrivateSubmissionAccepted } from '../lib/privateOverlay'
import { readRemoteGeneration } from '../lib/remoteGenerations'
import { watchSubmissionContext } from '../lib/submissionContext'
import { noteUserSubmittedTasks } from '../lib/submittedTaskAttention'
import {
  hasExplicitVideoRoles,
  isVideoTask,
  taskVideoMetaFromRequest,
  videoRequestFromMeta,
} from '../lib/taskVideo'
import { DEFAULT_PARAMS, type InputImage, type TaskRecord } from '../types'
import { updateTaskInStore, useStore } from './state'
import { genId } from './taskProfile'

export interface PreparedVideoSubmission {
  prompt: string
  video: VideoDraft
  inputImages: InputImage[]
  /** 重试既有（含画布/云端）视频任务时保留原始角色与派生模式，不按首页默认首尾帧规则改写。 */
  videoRequest?: VideoRequest
  clientRequestId?: string
}

class ScopeChangedError extends Error {
  constructor() {
    super('scope_changed')
  }
}

export interface PreparedVideoOptions {
  isCurrent?: () => boolean
  sourcePath?: string
  ownerScope?: string
  onAcknowledged?: (acknowledged: Promise<void>) => void
}

const activeVideoTaskIds = new Set<string>()

function transitionVideoTask(
  taskId: string,
  event: Parameters<typeof applyGenerationActivity>[1],
  patch: Partial<TaskRecord> = {},
): void {
  const current = useStore.getState().tasks.find((item) => item.id === taskId)
  if (!current) return
  const activity = applyGenerationActivity(activityFromRecord(current), event)
  updateTaskInStore(taskId, {
    activity,
    ...projectGenerationActivity(activity),
    ...patch,
  })
}

async function runSupervisedVideoJob(args: {
  taskId: string
  createdAt: number
  stored: Promise<unknown>
  submit: () => Promise<string>
  acknowledge?: () => void
  sameAccount?: () => boolean
}): Promise<void> {
  const { taskId, createdAt, stored, submit, acknowledge } = args
  const sameAccount = args.sameAccount ?? accountScope()
  activeVideoTaskIds.add(taskId)
  let acceptedTask: string | undefined
  try {
    await superviseGeneration<string, { requestId: string; outputs: ResultImageMeta[] }>(
      taskId,
      {
        async delivered(id, { requestId, outputs }) {
          if (!sameAccount()) return
          const current = useStore.getState().tasks.find((item) => item.id === id)
          if (!current || current.status !== 'running') return
          const finishedAt = Date.now()
          const measuredDuration = outputs[0]?.duration_seconds
          const nextVideo =
            current.video && typeof measuredDuration === 'number' && measuredDuration > 0
              ? { ...current.video, actualDurationSeconds: measuredDuration }
              : current.video
          transitionVideoTask(id, 'succeed', {
            ...(nextVideo ? { video: nextVideo } : {}),
            error: null,
            errorCode: undefined,
            finishedAt,
            elapsed: finishedAt - createdAt,
          })
          // 账号同步开启时顺手拉回云端归档记录，拿到持久化 `aip-media:<id>` 供队列过期后继续播放。
          if (isClientCapabilityEnabled('accounts:sync')) {
            void readRemoteGeneration(requestId)
              .then((detail) => {
                if (detail && sameAccount()) return refreshPlatformGeneration(detail)
              })
              .catch(() => {})
          }
          return true
        },
        failed(id, failure) {
          if (!sameAccount()) return
          const current = useStore.getState().tasks.find((item) => item.id === id)
          if (!current || current.status !== 'running') return
          const finishedAt = Date.now()
          transitionVideoTask(id, failure.cancelled ? 'cancel' : 'fail', {
            error: failure.text,
            errorCode: failure.code,
            finishedAt,
            elapsed: finishedAt - createdAt,
          })
        },
      },
      async () => {
        try {
          await stored
          if (!sameAccount()) throw new ScopeChangedError()
          const requestId = await submit()
          acceptedTask = requestId
          if (!sameAccount()) throw new ScopeChangedError()
          const outputs = await awaitQueueOutputs(requestId, (phase) => {
            if (sameAccount()) transitionVideoTask(taskId, reportEvent(phase))
          })
          return { requestId, outputs }
        } finally {
          acknowledge?.()
        }
      },
      () => acceptedTask,
    )
  } finally {
    activeVideoTaskIds.delete(taskId)
  }
}

function buildHomeVideoRequest(draft: VideoDraft, inputCount: number): VideoRequest {
  return videoRequestFromMeta(
    {
      durationSeconds: draft.duration,
      aspectRatio: draft.aspectRatio,
      resolution: draft.resolution,
      ...(draft.voices?.length ? { voices: [...draft.voices] } : {}),
    },
    inputCount,
  )
}

function findVideoOption(modelId: string): { channel: PublicChannel; modelId: string } | null {
  const found = videoModelOptions().find((item) => item.modelId === modelId)
  if (!found) return null
  const channel = getStoredChannels().find((entry) => entry.id === found.channelId)
  return channel ? { channel, modelId: found.modelId } : null
}

/** 首页视频直出提交：校验模型与首尾帧、过登录/计费门禁、建本机视频任务并走队列轮询。 */
export async function submitPreparedVideo(
  input: PreparedVideoSubmission,
  options: PreparedVideoOptions = {},
): Promise<string | null> {
  const { showToast } = useStore.getState()
  const sameAccount = accountScope()
  const isCurrent = () => (options.isCurrent ? options.isCurrent() : true) && sameAccount()
  const trimmed = input.prompt.trim()
  if (!trimmed) return null

  const option = findVideoOption(input.video.model)
  if (!option) {
    showToast(i18next.t('reject.modelUnsupported', { ns: 'video' }), 'error')
    return null
  }
  if (!input.videoRequest && input.inputImages.length > 2) {
    showToast(i18next.t('home.maxTwoFrames', { ns: 'video' }), 'error')
    return null
  }

  const videoRequest =
    input.videoRequest ?? buildHomeVideoRequest(input.video, input.inputImages.length)
  const rejection =
    videoRequestRejection(option.modelId, videoRequest, input.inputImages.length) ??
    videoPromptRejection(option.modelId, trimmed)
  if (rejection) {
    showToast(videoRejectionText(rejection), 'error')
    return null
  }

  // 未登录时把完整视频草稿（含首尾帧与参数）暂存，登录后自动继续直出，不再跳画布。
  if (accountRequired()) {
    if (!isCurrent()) return null
    const id = await queuePendingSubmission({
      kind: 'video',
      input,
      ...(options.sourcePath ? { sourcePath: options.sourcePath } : {}),
      ...(options.ownerScope ? { ownerScope: options.ownerScope } : {}),
    })
    if (!isCurrent()) {
      await discardPendingSubmission(id)
      return null
    }
    requireAccount()
    return null
  }

  const intent = generationIntent('video', option.modelId, 1, 1, input.inputImages.length, false)
  if (
    !admitGeneration(
      'builtin-edge',
      {
        model: option.modelId,
        quantity: videoRequest.duration_seconds,
        unitMultiplier: videoRateMultiplier(option.modelId, videoRequest.resolution),
      },
      'video',
    )
  ) {
    return null
  }

  for (const img of input.inputImages) {
    await storeImage(img.dataUrl)
  }
  if (!isCurrent()) return null

  const taskId = genId()
  const clientRequestId = input.clientRequestId ?? crypto.randomUUID()
  const createdAt = Date.now()
  const task: TaskRecord = {
    id: taskId,
    mediaKind: 'video',
    video: taskVideoMetaFromRequest(videoRequest),
    prompt: trimmed,
    params: { ...DEFAULT_PARAMS },
    apiProvider: option.channel.kind === 'gemini-queue' ? 'gemini' : 'openai',
    apiProfileId: `builtin:${option.channel.id}`,
    apiProfileName: option.channel.label,
    apiModel: option.modelId,
    inputImageIds: input.inputImages.map((img) => img.id),
    outputImages: [],
    ...projectGenerationActivity({ phase: 'submitting' }),
    activity: { phase: 'submitting' },
    error: null,
    createdAt,
    finishedAt: null,
    elapsed: null,
    clientRequestId,
    platformTask: true,
  }

  useStore.getState().setTasks([task, ...useStore.getState().tasks])
  noteUserSubmittedTasks([taskId])
  const stored = putTask(task)

  let settleAck: () => void = () => {}
  const acknowledged = new Promise<void>((resolve) => {
    settleAck = resolve
  })
  options.onAcknowledged?.(acknowledged)

  const inputImageDataUrls = input.inputImages.map((img) => img.dataUrl)
  void runSupervisedVideoJob({
    taskId,
    createdAt,
    stored,
    sameAccount,
    acknowledge: settleAck,
    submit: async () => {
      if (!sameAccount()) throw new ScopeChangedError()
      const finish = generationRequest(intent, clientRequestId)
      let requestId: string | undefined
      try {
        requestId = await submitVideoRequest({
          channel: option.channel,
          model: option.modelId,
          prompt: trimmed,
          video: videoRequest,
          inputImageDataUrls,
          clientRequestId,
        })
      } catch (error) {
        finish?.(undefined, undefined, error)
        throw error
      }
      finish?.(requestId)
      if (!sameAccount()) return requestId
      updateTaskInStore(taskId, { bffRequestId: requestId })
      notifyPrivateSubmissionAccepted()
      settleAck()
      return requestId
    },
  })

  return taskId
}

/** 首页「视频生成」档点击发送：留在首页直接提交视频任务，受理后按设置清空输入框。 */
export async function submitVideoTask(options: { holdClear?: Promise<unknown> } = {}) {
  const { settings, prompt, inputImages, createTarget } = useStore.getState()
  // 与界面一致：若草稿模型尚未对齐到当前可用渠道清单，先同步再快照。
  useVideoStore.getState().syncModelOptions()
  const videoDraft = structuredClone(useVideoStore.getState().draft)
  const sourcePath = typeof window !== 'undefined' ? window.location.pathname : undefined
  const context = watchSubmissionContext(sourcePath)
  try {
    let acknowledged: Promise<void> = Promise.resolve()
    const taskId = await submitPreparedVideo(
      {
        prompt,
        video: videoDraft,
        inputImages: [...inputImages],
      },
      {
        isCurrent: context.isCurrent,
        sourcePath,
        onAcknowledged: (ack) => {
          acknowledged = ack
        },
      },
    )
    if (!taskId) return
    if (options.holdClear) {
      await Promise.all([acknowledged, options.holdClear])
    } else {
      await acknowledged
    }
    if (!context.isCurrent()) return
    const now = useStore.getState()
    if (now.createTarget !== createTarget) return
    const sameImages =
      now.inputImages.length === inputImages.length &&
      now.inputImages.every((img, i) => img.id === inputImages[i]?.id)
    if (options.holdClear && (now.prompt !== prompt || !sameImages)) return
    if (settings.clearInputAfterSubmit) {
      useStore.getState().setPrompt('')
      useStore.getState().clearInputImages()
    }
  } finally {
    context.dispose()
  }
}

/** 刷新后恢复仍在运行中的本机视频任务（有 bffRequestId 直接续 poll，否则按幂等键重提）。 */
export async function resumeVideoTask(task: TaskRecord): Promise<void> {
  if (!isVideoTask(task) || activeVideoTaskIds.has(task.id)) return
  const sameAccount = accountScope()
  if (task.bffRequestId) {
    const requestId = task.bffRequestId
    await runSupervisedVideoJob({
      taskId: task.id,
      createdAt: task.createdAt,
      stored: Promise.resolve(),
      sameAccount,
      submit: async () => requestId,
    })
    return
  }

  const option = task.apiModel ? findVideoOption(task.apiModel) : null
  if (!option || !task.video) {
    const finishedAt = Date.now()
    transitionVideoTask(task.id, 'fail', {
      error: i18next.t('reject.modelUnsupported', { ns: 'video' }),
      finishedAt,
      elapsed: finishedAt - task.createdAt,
    })
    return
  }

  const videoRequest = videoRequestFromMeta(task.video, task.inputImageIds.length)
  await runSupervisedVideoJob({
    taskId: task.id,
    createdAt: task.createdAt,
    stored: Promise.resolve(),
    sameAccount,
    submit: async () => {
      const inputImageDataUrls: string[] = []
      for (const imgId of task.inputImageIds) {
        const dataUrl = await ensureImageCached(imgId)
        if (!sameAccount()) throw new ScopeChangedError()
        if (!dataUrl)
          throw new UserFacingError(i18next.t('task.inputImageMissing', { ns: 'store' }))
        inputImageDataUrls.push(dataUrl)
      }
      if (!sameAccount()) throw new ScopeChangedError()
      const requestId = await submitVideoRequest({
        channel: option.channel,
        model: option.modelId,
        prompt: task.prompt,
        video: videoRequest,
        inputImageDataUrls,
        clientRequestId: task.clientRequestId ?? crypto.randomUUID(),
      })
      if (!sameAccount()) return requestId
      updateTaskInStore(task.id, { bffRequestId: requestId })
      notifyPrivateSubmissionAccepted()
      return requestId
    },
  })
}

/** 重试失败或已完成的视频任务：保留原视频请求参数与输入图角色（含仅尾帧/参考图/关键帧等）重开一单。 */
export async function retryVideoTask(task: TaskRecord): Promise<void> {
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
  const inputImages: InputImage[] = []
  for (const imgId of task.inputImageIds) {
    const dataUrl = await ensureImageCached(imgId)
    if (!sameAccount()) return
    if (!dataUrl) {
      showToast(i18next.t('task.inputImageMissing', { ns: 'store' }), 'error')
      return
    }
    inputImages.push({ id: imgId, dataUrl })
  }
  if (!sameAccount()) return
  const videoRequest = videoRequestFromMeta(task.video, inputImages.length)
  const rawDraft: VideoDraft = {
    model: task.apiModel,
    duration: task.video.durationSeconds as VideoDuration,
    aspectRatio: task.video.aspectRatio,
    resolution: task.video.resolution,
    ...(task.video.voices?.length ? { voices: [...task.video.voices] } : {}),
  }
  let acknowledged: Promise<void> = Promise.resolve()
  await submitPreparedVideo(
    {
      prompt: task.prompt,
      video: rawDraft,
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
}

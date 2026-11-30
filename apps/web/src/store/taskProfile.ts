import { i18next } from '../i18n'
import {
  clientProfileToApiProfile,
  createBuiltinEdgeProfile,
  normalizeSettings,
} from '../lib/apiProfiles'
import { getProfileModels } from '../lib/channels/profileSelectors'
import { getPublicChannels } from '../lib/channels/publicChannels'
import type { ClientProfile } from '../lib/channels/types'
import { resolveMediaSource } from '../lib/cloudMedia'
import { hashDataUrl, putImage } from '../lib/db'
import {
  activityFromRecord,
  applyGenerationActivity,
  isGenerationOpen,
  projectGenerationActivity,
} from '../lib/generationActivity'
import { normalizeParamsForSettings } from '../lib/paramCompatibility'
import { getTransparentRequestParams } from '../lib/transparentImage'
import type { AppSettings, TaskParams, TaskRecord } from '../types'
import { useStore } from './state'

/** 任务文案在写进任务那一刻才求值：模块级常量会被之后的语言切换甩在身后。 */
export function createOpenAIInterruptedError() {
  return i18next.t('task.interrupted', { ns: 'store' })
}

export function createOpenAITimeoutError(timeoutSeconds: number) {
  return i18next.t('task.timeout', { ns: 'store', timeoutSeconds })
}

let uid = 0
export function genId(): string {
  return Date.now().toString(36) + (++uid).toString(36) + Math.random().toString(36).slice(2, 6)
}

/**
 * 能接着跑的只有平台队列任务：已经有队列号，或是这次版本写下的平台任务
 * （带幂等键）。旧的自带密钥任务只有 clientRequestId / customTaskId，没有这两样。
 */
export function isResumablePlatformTask(task: TaskRecord): boolean {
  const activity = activityFromRecord(task)
  if (!isGenerationOpen(activity) || activity.phase === 'batch-queued') return false
  // 还在本机排队的那张从没发出去，刷新后无从续跑，按中断处理、留给重试。
  if (task.bffRequestId || task.queuePhase || activity.phase !== 'submitting') return true
  return task.platformTask === true && Boolean(task.clientRequestId) && !task.customTaskId
}

export function isRetiredByokTask(task: TaskRecord): boolean {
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

export function createSettingsForApiProfile(
  settings: AppSettings,
  profile: ClientProfile,
): AppSettings {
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
export function isOwnTimeoutAbortError(err: unknown) {
  return (
    typeof DOMException !== 'undefined' &&
    err instanceof DOMException &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  )
}

export function isApiRequestNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) {
    const message = err.message.toLowerCase()
    return /failed to fetch|fetch failed|load failed|networkerror|network request failed/i.test(
      message,
    )
  }
  return false
}

export function getApiRequestNetworkErrorHint(err: unknown): string | null {
  if (!isApiRequestNetworkError(err)) return null
  return i18next.t('networkHint.generic', { ns: 'store' })
}

export function getRawErrorPayload(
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

/** 归一化 + 透明输出改写。幂等：composer 的参数回写与提交接缝各推导一次，结果相同。 */
export function deriveTaskParams(
  params: TaskParams,
  requestSettings: AppSettings,
  hasInputImages: boolean,
): TaskParams {
  const normalized = normalizeParamsForSettings(params, requestSettings, { hasInputImages })
  return normalized.output_format === 'png' && normalized.transparent_output
    ? getTransparentRequestParams(normalized)
    : { ...normalized, transparent_output: false }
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

export async function localizeRefs(
  refs: readonly string[],
  source: 'generated' | 'upload',
): Promise<string[]> {
  const localized = await Promise.all(refs.map((ref) => localizeRef(ref, source)))
  return localized.filter((id): id is string => id !== null)
}

/** 已经是本机 id 的原样返回；云媒体引用下原图存本机，返回新 id。取不到图返回 null。 */
export async function localizeRef(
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
export function builtinProfileId(provider: string, model: string): string | undefined {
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

/**
 * 搬回本机之后输出图换了 id，所以按序号找回调用方点的那一张；本机记录原样返回它给的 id。
 */
export function resolveOutputId(
  original: TaskRecord,
  local: TaskRecord,
  imageId?: string,
): string | undefined {
  if (local === original) return imageId ?? original.outputImages?.[0]
  const index = imageId ? original.outputImages.indexOf(imageId) : 0
  return local.outputImages[index >= 0 ? index : 0]
}

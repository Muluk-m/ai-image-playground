import { PROMPT_REWRITE_GUARD_PREFIX, type VideoDuration } from '@image-playground/shared'
import type { InputImage, TaskParams, TaskRecord, TaskVideoMeta } from '../types'
import { createBuiltinEdgeProfile, normalizeSettings } from './apiProfiles'
import { applyVideoDraftToStore, getAppStorePort } from './appStorePort'
import { scopedStorageName } from './authScope'
import { getStoredChannels } from './channels/channelStore'
import { getPublicChannels } from './channels/publicChannels'
import { resolveMediaSource } from './cloudMedia'
import { BASE_DB_NAME, hashDataUrl, openNamedDb } from './db'
import { isHomeDirectVideoCompatible } from './taskVideo'

/**
 * 复用一条平台记录所需的全部东西。作品页的卡片已经带着它们（见 `lib/cloudMirror`），
 * 所以复用不再先读一次详情——提示词、参数和模型都已经画在用户眼前了，为它们多等一个来回说不过去。
 */
export interface CloudReuseSource {
  provider: string
  model: string
  prompt: string
  params: TaskParams
  video?: TaskVideoMeta
  /** `aip-media:` 引用，像素仍在平台上。 */
  inputs: readonly string[]
  mask: string | null
}

/** 镜像卡自己就是投影，够不够复用只看 provider 在不在：早先版本镜下来的卡没有它。 */
export function cloudReuseSourceFromTask(task: TaskRecord): CloudReuseSource | null {
  if (!task.cloudProvider || !task.apiModel) return null
  return {
    provider: task.cloudProvider,
    model: task.apiModel,
    prompt: task.prompt,
    params: task.params,
    ...(task.video ? { video: task.video } : {}),
    inputs: task.inputImageIds,
    mask: task.maskImageId ?? null,
  }
}

/** Prepare everything before replacing the draft; never submit a generation from history reuse. */
export async function reuseCloudGeneration(source: CloudReuseSource, signal: AbortSignal) {
  const scope = scopedStorageName(BASE_DB_NAME)
  const current = () => {
    signal.throwIfAborted()
    if (scope !== scopedStorageName(BASE_DB_NAME)) throw new Error('scope_changed')
  }
  const expectedKind = source.provider === 'gemini' ? 'gemini-queue' : 'openai-queue'
  // 视频模型在 `publicChannels` 里会被显式过滤掉，复用云端视频记录时必须查全量 `channelStore`。
  const channel = source.video
    ? getStoredChannels().find(
        (entry) =>
          entry.kind === expectedKind &&
          entry.models.some((model) => model.id === source.model && model.media === 'video'),
      )
    : getPublicChannels().find(
        (entry) =>
          entry.kind === expectedKind && entry.models.some((model) => model.id === source.model),
      )
  if (!channel) throw new Error('model_unavailable')
  if (source.video && !isHomeDirectVideoCompatible(source.video, source.inputs.length)) {
    throw new Error('mode_unsupported')
  }
  const guard = `${PROMPT_REWRITE_GUARD_PREFIX}\n`
  // 平台投影已剥掉 guard、改由 `no_rewrite` 带着；早先镜像下来的卡提示词里可能还带着前缀。
  const guarded = source.prompt.startsWith(guard)
  const params: TaskParams = { ...source.params, no_rewrite: guarded || !!source.params.no_rewrite }
  // Each reference has its own signed URL and download. Restore them concurrently;
  // preserve the recorded order, and only replace the draft once every image is ready.
  // 用户站在那儿等，所以这几张插队到作品页正在铺的预览之前。
  const [inputs, maskDataUrl] = await Promise.all([
    Promise.all(
      source.inputs.map(async (reference): Promise<InputImage> => {
        const dataUrl = await resolveMediaSource(reference, 'original', true)
        current()
        return { id: await hashDataUrl(dataUrl), dataUrl }
      }),
    ),
    source.mask ? resolveMediaSource(source.mask, 'original', true) : null,
  ])
  current()
  if (maskDataUrl && !inputs.length) throw new Error('input_unavailable')
  if (inputs.length) {
    const database = await openNamedDb(scope)
    try {
      current()
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction('images', 'readwrite')
        const images = tx.objectStore('images')
        for (const image of inputs) {
          const existing = images.get(image.id)
          existing.onsuccess = () => {
            if (!existing.result) images.put({ ...image, source: 'upload', createdAt: Date.now() })
          }
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      })
    } finally {
      database.close()
    }
  }
  current()
  const storePort = getAppStorePort()
  const state = storePort.getState()
  if (source.video) {
    applyVideoDraftToStore({
      model: source.model,
      duration: source.video.durationSeconds as VideoDuration,
      aspectRatio: source.video.aspectRatio,
      resolution: source.video.resolution,
      ...(source.video.voices?.length ? { voices: source.video.voices } : {}),
    })
    storePort.setState({ createTarget: 'video', batchSharedImages: [], batchZoneNotice: null })
    // 先清遮罩再替换视频首尾帧，避免旧遮罩的 targetImageId 把尾帧强行排到第一位导致首尾颠倒。
    state.setMaskDraft(null)
    state.replaceInputImages(inputs, { prompt: source.prompt })
    state.setAppMode('image')
    return
  }
  const settings = normalizeSettings(state.settings)
  const profile =
    settings.profiles.find(
      (item) => item.source === 'builtin-edge' && item.channelId === channel.id,
    ) ?? createBuiltinEdgeProfile(channel.id, source.model)
  state.setSettings({
    profiles: settings.profiles.map((item) =>
      item.id === profile.id ? { ...profile, selectedModelId: source.model } : item,
    ),
    activeProfileId: profile.id,
  })
  state.setParams(params)
  if (state.createTarget === 'batch' || state.createTarget === 'video') {
    storePort.setState({ createTarget: 'generate', batchSharedImages: [], batchZoneNotice: null })
  }
  // 条与提示词一起换：这句话按这条记录自己的参考图序号写成，分两步写会按旧条把它重排坏。
  state.replaceInputImages(inputs, {
    prompt: guarded ? source.prompt.slice(guard.length) : source.prompt,
  })
  state.setMaskDraft(
    maskDataUrl ? { targetImageId: inputs[0]!.id, maskDataUrl, updatedAt: Date.now() } : null,
  )
  // 复用参数是生图入口的输入框在接：切到生图，画布的草稿另算。
  state.setAppMode('image')
}

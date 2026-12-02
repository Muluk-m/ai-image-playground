import {
  VIDEO_DEFAULT_ASPECT_RATIO,
  VIDEO_DEFAULT_DURATION,
  VIDEO_DEFAULT_RESOLUTION,
  VIDEO_MODEL_SUPPORT,
  type VideoAspectRatio,
  type VideoDuration,
  type VideoResolution,
  videoDurationsForResolution,
} from '@image-playground/shared'
import { create } from 'zustand'
import { registerVideoDraftApplier } from '../../lib/appStorePort'
import { channelsSettled, subscribeChannels } from '../../lib/channels/channelStore'
import { videoModelOptions } from '../../lib/channels/videoChannels'
import { clampDraftToSupport } from './lib/draft'
import type { VideoDraft } from './types'

function supportFor(model: string) {
  return (
    videoModelOptions().find((item) => item.modelId === model)?.support ??
    VIDEO_MODEL_SUPPORT[model]
  )
}

export const INITIAL_VIDEO_DRAFT: VideoDraft = {
  model: '',
  duration: VIDEO_DEFAULT_DURATION,
  aspectRatio: VIDEO_DEFAULT_ASPECT_RATIO,
  resolution: VIDEO_DEFAULT_RESOLUTION,
}

/** 画布上生成视频的参数草稿：生成栏、重新生成弹窗与智能体共读这一份。 */
export interface VideoState {
  draft: VideoDraft
  /** 把 draft.model 对齐到当前可用模型，并把档位夹回该模型的合法值。 */
  syncModelOptions(): void
  setModel(model: string): void
  setDuration(duration: VideoDuration): void
  setAspectRatio(aspectRatio: VideoAspectRatio): void
  setResolution(resolution: VideoResolution): void
  setVoices(voices: readonly string[]): void
}

export const useVideoStore = create<VideoState>((set, get) => ({
  draft: INITIAL_VIDEO_DRAFT,

  syncModelOptions() {
    const options = videoModelOptions()
    if (options.length === 0) return
    const draft = get().draft
    const option = options.find((item) => item.modelId === draft.model) ?? options[0]!
    const next = clampDraftToSupport({ ...draft, model: option.modelId }, option.support)
    if (
      next.model === draft.model &&
      next.duration === draft.duration &&
      next.aspectRatio === draft.aspectRatio &&
      next.resolution === draft.resolution &&
      (next.voices?.length ?? 0) === (draft.voices?.length ?? 0) &&
      (next.voices ?? []).every((voice, index) => voice === draft.voices?.[index])
    )
      return
    set({ draft: next })
  },
  setModel(model) {
    const support = supportFor(model)
    if (!support) return
    set((state) => ({ draft: clampDraftToSupport({ ...state.draft, model }, support) }))
  },
  setDuration(duration) {
    set((state) => {
      const support = supportFor(state.draft.model)
      if (!support) return { draft: { ...state.draft, duration } }
      const allowed = videoDurationsForResolution(support, state.draft.resolution)
      if (allowed.includes(duration)) {
        return { draft: { ...state.draft, duration } }
      }
      const compatibleResolution = support.resolutions.find((res) =>
        videoDurationsForResolution(support, res).includes(duration),
      )
      return {
        draft: clampDraftToSupport(
          {
            ...state.draft,
            duration,
            ...(compatibleResolution ? { resolution: compatibleResolution } : {}),
          },
          support,
        ),
      }
    })
  },
  setAspectRatio(aspectRatio) {
    set((state) => ({ draft: { ...state.draft, aspectRatio } }))
  },
  setResolution(resolution) {
    set((state) => {
      const support = supportFor(state.draft.model)
      const draft = { ...state.draft, resolution }
      return { draft: support ? clampDraftToSupport(draft, support) : draft }
    })
  },
  setVoices(voices) {
    set((state) => {
      const support = supportFor(state.draft.model)
      const draft = { ...state.draft, voices: [...voices] }
      return { draft: support ? clampDraftToSupport(draft, support) : draft }
    })
  },
}))

registerVideoDraftApplier((incoming) => {
  const support = supportFor(incoming.model)
  const draft: VideoDraft = {
    model: incoming.model,
    duration: incoming.duration,
    aspectRatio: incoming.aspectRatio,
    resolution: incoming.resolution,
    ...(incoming.voices?.length ? { voices: [...incoming.voices] } : {}),
  }
  useVideoStore.setState({ draft: support ? clampDraftToSupport(draft, support) : draft })
})

subscribeChannels(() => {
  if (!channelsSettled()) return
  useVideoStore.getState().syncModelOptions()
})
if (channelsSettled()) useVideoStore.getState().syncModelOptions()

import { VIDEO_RESOLUTION_LABELS, type VideoModelSupport } from '@image-playground/shared'
import { type ReactNode, useEffect, useSyncExternalStore } from 'react'
import { Hint } from '../../../components/assistant-ui/elements/tooltip-icon-button'
import {
  type ComposerControlSize,
  composerModelChipClass,
  RatioShape,
  SettingsPopover,
} from '../../../components/composer/SettingsPanel'
import { ModelLogo } from '../../../components/ModelIdentity'
import { useOverflowTitle } from '../../../components/ui/overflowTitle'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../components/ui/select'
import { useTranslation } from '../../../i18n'
import { getStoredChannels, subscribeChannels } from '../../../lib/channels/channelStore'
import { videoModelOptions } from '../../../lib/channels/videoChannels'
import VideoPresetRows from '../../video/components/VideoPresetRows'
import { clampDraftToSupport } from '../../video/lib/draft'
import { INITIAL_VIDEO_DRAFT, useVideoStore } from '../../video/store'
import type { VideoDraft } from '../../video/types'

/**
 * 生成栏视频档的参数：和图片档同一套长相——模型单独一个 chip，时长 / 画幅 / 清晰度收进「视频设置」卡片。
 * 默认使用画布共用草稿；节点传 controlled 时保留各自参数。
 */
export default function CanvasVideoParams({
  hasFirstFrame,
  size = 'md',
  children,
  controlled,
}: {
  hasFirstFrame: boolean
  size?: ComposerControlSize
  children?: ReactNode
  controlled?: {
    draft: VideoDraft
    onChange: (patch: Partial<VideoDraft>) => void
    support?: VideoModelSupport
  }
}) {
  const { t } = useTranslation('video')
  useSyncExternalStore(subscribeChannels, getStoredChannels, getStoredChannels)
  const globalDraft = useVideoStore((state) => state.draft)
  const draft = controlled?.draft ?? globalDraft
  const options = videoModelOptions()
  const option = options.find((one) => one.modelId === draft.model)

  const isControlled = Boolean(controlled)
  useEffect(() => {
    if (!isControlled) useVideoStore.getState().syncModelOptions()
  }, [isControlled, options.length])

  const modelLabel = option?.label ?? ''
  const modelName = useOverflowTitle<HTMLSpanElement>(modelLabel, { whenHidden: true })
  if (!option) return null
  const support = controlled?.support ?? option.support
  const defaultDraft = clampDraftToSupport(
    { ...INITIAL_VIDEO_DRAFT, model: option.modelId },
    support,
  )
  const dirty =
    draft.duration !== defaultDraft.duration ||
    draft.resolution !== defaultDraft.resolution ||
    (!hasFirstFrame && draft.aspectRatio !== defaultDraft.aspectRatio) ||
    Boolean(draft.voices?.length)
  const reset = () => {
    const patch: Partial<VideoDraft> = {
      duration: defaultDraft.duration,
      aspectRatio: defaultDraft.aspectRatio,
      resolution: defaultDraft.resolution,
      voices: [],
    }
    if (controlled) {
      controlled.onChange(patch)
      return
    }
    const video = useVideoStore.getState()
    video.setDuration(defaultDraft.duration)
    video.setAspectRatio(defaultDraft.aspectRatio)
    video.setResolution(defaultDraft.resolution)
    if (draft.voices?.length) video.setVoices([])
  }
  const summary = [
    t('shared.seconds', { seconds: draft.duration }),
    hasFirstFrame ? undefined : draft.aspectRatio,
    VIDEO_RESOLUTION_LABELS[draft.resolution],
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <>
      <Select
        value={draft.model}
        onValueChange={(model) =>
          controlled ? controlled.onChange({ model }) : useVideoStore.getState().setModel(model)
        }
      >
        <Hint tooltip={modelName.title}>
          <SelectTrigger aria-label={t('field.model')} className={composerModelChipClass(size)}>
            <SelectValue>
              <span className="creation-model-value">
                <ModelLogo model={option.modelId} />
                <span ref={modelName.ref} className="creation-model-name">
                  {option.label}
                </span>
              </span>
            </SelectValue>
          </SelectTrigger>
        </Hint>
        <SelectContent className="max-w-[calc(100vw-24px)]">
          {options.map((one) => (
            <SelectItem key={one.modelId} value={one.modelId}>
              <span className="flex items-center gap-2 whitespace-normal break-words">
                <ModelLogo model={one.modelId} />
                {one.label}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <SettingsPopover
        title={t('settings.title')}
        summary={summary}
        size={size}
        dirty={dirty}
        onReset={dirty ? reset : undefined}
        icon={
          <RatioShape ratio={hasFirstFrame ? 'auto' : draft.aspectRatio} className="h-3.5 w-3.5" />
        }
      >
        {() => (
          <>
            <VideoPresetRows
              support={support}
              draft={draft}
              onChange={controlled?.onChange}
              aspectFollowsFirstFrame={hasFirstFrame}
            />
            {children}
          </>
        )}
      </SettingsPopover>
    </>
  )
}

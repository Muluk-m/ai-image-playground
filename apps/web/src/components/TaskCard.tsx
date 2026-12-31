import { formatImageRatio } from '@image-playground/shared'
import { useEffect, useRef, useState } from 'react'
import { taskExportSources } from '../features/image-export/sources'
import { openImageExport } from '../features/image-export/store'
import { useImagePreview } from '../hooks/useImagePreview'
import { useTranslation } from '../i18n'
import { modelLabel } from '../lib/channels/publicChannels'
import { activityFromRecord, showsGenerationTimer } from '../lib/generationActivity'
import { generationResultRef } from '../lib/generationAnalytics'
import {
  awaitingQueuePhase,
  estimatedProgressPercent,
  forgetGenerating,
  inGeneratingPhase,
  markGenerating,
  progressStartedAt,
  typicalDurationMs,
} from '../lib/generationProgress'
import { image26DegradeNoticeKey } from '../lib/gptQuote'
import { loadImageOriginal } from '../lib/imageSource'
import { ActualValueBadge, getParamDisplay, measuredSizeOf } from '../lib/paramDisplay'
import { generationIndex } from '../lib/platformGenerations'
import {
  downloadTaskVideo,
  formatVideoDuration,
  hasTaskOutput,
  isVideoTask,
  taskVideoOutputUrl,
} from '../lib/taskVideo'
import { workSource } from '../lib/works'
import { retryTask, setTasksFavorite, useStore } from '../store'
import type { TaskRecord } from '../types'
import { JobProgress } from './assistant-ui/elements/job-progress'
import { Hint } from './assistant-ui/elements/tooltip-icon-button'
import { GenerationPreview } from './GenerationPreview'
import { GenerationTerminalFace, generationTerminalPhase } from './generationTerminal'
import { compactModelName, ModelLogo } from './ModelIdentity'
import { Button } from './ui/button'
import { Icon } from './ui/icon'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'

/** task-pop-in 入场动画窗口；超过这个秒数后 mount 的 task 视作历史回放，不再播。 */
const FRESH_POP_IN_WINDOW_MS = 600

interface Props {
  task: TaskRecord
  onReuse: () => void
  onEditOutputs: () => void
  onSendToCanvas: () => void
  onDelete: () => void
  onClick: (e: React.MouseEvent | React.TouchEvent) => void
  isSelected?: boolean
}

export default function TaskCard({
  task,
  onReuse,
  onEditOutputs,
  onSendToCanvas,
  onDelete,
  onClick,
  isSelected,
}: Props) {
  const { t } = useTranslation(['task', 'common', 'errors', 'video'])
  const showToast = useStore((s) => s.showToast)
  const [retrying, setRetrying] = useState(false)
  const retryingRef = useRef(false)
  const handleRetry = async () => {
    if (retryingRef.current) return
    retryingRef.current = true
    setRetrying(true)
    try {
      await retryTask(task)
    } catch {
      showToast(t('errors:common.fallback'), 'error')
    } finally {
      retryingRef.current = false
      setRetrying(false)
    }
  }
  const canvasWork = useStore(
    (s) => workSource(task, generationIndex(s.platformGenerations)) === 'canvas',
  )
  const videoTask = isVideoTask(task)
  const videoUrl = videoTask && task.status === 'done' ? taskVideoOutputUrl(task) : null
  const hasOutput = hasTaskOutput(task)
  const videoRef = useRef<HTMLVideoElement>(null)
  const preview = useImagePreview(videoTask ? undefined : task.outputImages?.[0])
  const thumbSrc = preview?.url ?? ''
  const motionFormat = task.params.output_format
  const [playingGif, setPlayingGif] = useState<string | null>(null)
  useEffect(() => {
    setPlayingGif(null)
  }, [task.outputImages])
  // 平台图只有 URL、没有宽高，此时不渲染角标，别给用户一个空壳子。
  const coverBadges = videoTask
    ? task.video
      ? {
          ratio: task.video.aspectRatio,
          size: task.video.resolution,
        }
      : null
    : preview?.width && preview.height
      ? {
          ratio: formatImageRatio(preview.width, preview.height),
          size: `${preview.width}×${preview.height}`,
        }
      : null
  const [now, setNow] = useState(Date.now())
  const [moreOpen, setMoreOpen] = useState(false)
  const [favoritePopSeq, setFavoritePopSeq] = useState(0)
  // 仅给「页面运行期间刚提交的卡片」播放一次入场动画。CSS keyframes 本身只在
  // mount 时播放一次，所以 useRef 锁定 mount 时刻的判定即可——不需要 state +
  // timer 去摘除 className（即便保留也只是 DOM 节点上一个无副作用的 class）。
  // 历史任务从 IndexedDB rehydrate 时 createdAt 通常远超窗口，不会触发动画。
  const isFreshRef = useRef(Date.now() - task.createdAt < FRESH_POP_IN_WINDOW_MS)
  const [swipeOffset, setSwipeOffset] = useState(0)
  const [isSwiping, setIsSwiping] = useState(false)
  const [swipeStartedSelected, setSwipeStartedSelected] = useState(false)
  const [swipeActionActive, setSwipeActionActive] = useState(false)
  const toggleTaskSelection = useStore((s) => s.toggleTaskSelection)
  const alwaysShowRetryButton = useStore((s) => s.settings.alwaysShowRetryButton)
  const activity = activityFromRecord(task)
  const terminal = generationTerminalPhase(activity.phase)
  const typicalMs = useStore((s) =>
    showsGenerationTimer(activity) ? typicalDurationMs(s.tasks, task.apiModel) : 0,
  )
  const exportLabel = videoTask ? t('download.video') : t('download.export')
  const handleExport = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (videoTask) {
      void downloadTaskVideo(task).then((ok) => {
        if (!ok) showToast(t('download.failed'), 'error')
      })
      return
    }
    if (task.outputImages?.length) openImageExport(taskExportSources([task]))
  }
  const touchStartRef = useRef<{ x: number; y: number } | null>(null)
  const swipeResetTimerRef = useRef<number | null>(null)
  const suppressClickUntilRef = useRef(0)
  const horizontalSwipeRef = useRef(false)

  const isTagScrollTarget = (target: EventTarget | null) => {
    return target instanceof Element && Boolean(target.closest('[data-tag-scroll-area]'))
  }

  const handleTouchStart = (e: React.TouchEvent) => {
    if (isTagScrollTarget(e.target)) {
      touchStartRef.current = null
      horizontalSwipeRef.current = false
      setIsSwiping(false)
      setSwipeOffset(0)
      setSwipeActionActive(false)
      return
    }

    if (swipeResetTimerRef.current != null) {
      window.clearTimeout(swipeResetTimerRef.current)
      swipeResetTimerRef.current = null
    }
    touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY }
    horizontalSwipeRef.current = false
    setSwipeStartedSelected(Boolean(isSelected))
    setSwipeActionActive(false)
    setIsSwiping(true)
  }

  const handleTouchMove = (e: React.TouchEvent) => {
    if (isTagScrollTarget(e.target)) return
    if (!touchStartRef.current) return
    const deltaX = e.touches[0].clientX - touchStartRef.current.x
    const deltaY = e.touches[0].clientY - touchStartRef.current.y

    // 如果主要是水平滑动
    if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 10) {
      horizontalSwipeRef.current = true
      e.preventDefault()
      // 过阈值后施加阻尼，给手指“已到位”的物理阻力感
      const abs = Math.abs(deltaX)
      const damped = abs <= 40 ? abs : 40 + (abs - 40) * 0.35
      const boundedOffset = Math.sign(deltaX) * Math.min(64, damped)
      setSwipeOffset(boundedOffset)
      setSwipeActionActive(abs >= 40)
    }
  }

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (isTagScrollTarget(e.target)) {
      touchStartRef.current = null
      horizontalSwipeRef.current = false
      setIsSwiping(false)
      setSwipeOffset(0)
      setSwipeActionActive(false)
      return
    }

    setIsSwiping(false)
    setSwipeOffset(0)

    if (!touchStartRef.current) return
    const deltaX = e.changedTouches[0].clientX - touchStartRef.current.x
    touchStartRef.current = null
    const isSwipeAction = horizontalSwipeRef.current && Math.abs(deltaX) > 40
    horizontalSwipeRef.current = false
    setSwipeActionActive(isSwipeAction)
    swipeResetTimerRef.current = window.setTimeout(() => {
      setSwipeActionActive(false)
      swipeResetTimerRef.current = null
    }, 220)

    // 如果是水平滑动，且垂直偏移较小，认为是滑动选择
    if (isSwipeAction) {
      suppressClickUntilRef.current = Date.now() + 350
      e.preventDefault()
      e.stopPropagation()
      toggleTaskSelection(task.id)
    }
  }

  const handleTouchCancel = () => {
    touchStartRef.current = null
    horizontalSwipeRef.current = false
    setIsSwiping(false)
    setSwipeOffset(0)
    setSwipeActionActive(false)
  }

  useEffect(
    () => () => {
      if (swipeResetTimerRef.current != null) {
        window.clearTimeout(swipeResetTimerRef.current)
      }
    },
    [],
  )

  // 定时更新运行中任务的计时
  useEffect(() => {
    if (!showsGenerationTimer(activity)) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    setNow(Date.now())
    return () => clearInterval(id)
  }, [activity.phase])

  const duration = (() => {
    let seconds: number
    if (showsGenerationTimer(activity)) {
      seconds = Math.floor((now - (task.batchStartedAt ?? task.createdAt)) / 1000)
    } else if (task.elapsed != null) {
      seconds = Math.floor(task.elapsed / 1000)
    } else {
      // 平台镜像的记录没有本机耗时，没有就不显示，不要糊一个 00:00 上去。
      return null
    }
    const mm = String(Math.floor(seconds / 60)).padStart(2, '0')
    const ss = String(seconds % 60).padStart(2, '0')
    return `${mm}:${ss}`
  })()
  const isSwipeReady = Math.abs(swipeOffset) >= 40
  const showSwipeAction = isSwipeReady || swipeActionActive
  const showRunningTimer = showsGenerationTimer(activity)
  // 上游不回报真实进度：只在真正出图阶段按本机同模型的典型耗时估一个百分比，排队、重连、确认时不显示也不计时。
  const generatingPhase = inGeneratingPhase(task)
  const progressStart = generatingPhase ? progressStartedAt(task) : null
  const progressPercent =
    progressStart != null ? estimatedProgressPercent(now - progressStart, typicalMs) : null
  useEffect(() => {
    if (generatingPhase) markGenerating(task, Date.now())
    else if (!showsGenerationTimer(activity)) forgetGenerating(task.id)
  }, [generatingPhase, task])
  const runningLabel =
    activity.phase === 'batch-queued'
      ? t('card.batchQueued')
      : progressPercent != null
        ? t('card.progress', { percent: progressPercent })
        : activity.phase === 'queued' ||
            activity.phase === 'reconnecting' ||
            activity.phase === 'confirming' ||
            activity.phase === 'reconciling' ||
            activity.phase === 'generating'
          ? t(`card.phase.${activity.phase}`)
          : awaitingQueuePhase(task)
            ? t('card.phase.queued')
            : t('card.generating')
  const swipeBgClass = showSwipeAction
    ? swipeStartedSelected
      ? 'bg-muted'
      : 'bg-primary'
    : 'bg-muted'

  const qualityDisplay = getParamDisplay(task, 'quality')
  const showQuality = !videoTask && (task.params.quality !== 'auto' || qualityDisplay.isMismatch)

  // 尺寸以产出原图的真实像素为准（和左上角角标同一个来源），请求值只是没有像素时的兜底。
  const sizeDisplay = getParamDisplay(task, 'size', task.actualParams, measuredSizeOf(preview))
  const showSize =
    !videoTask && (sizeDisplay.requestedValue !== 'auto' || sizeDisplay.hasActualValue)

  const formatDisplay = getParamDisplay(task, 'output_format')
  const showFormat = !videoTask && (task.params.output_format !== 'png' || formatDisplay.isMismatch)

  const nDisplay = getParamDisplay(task, 'n')
  const showN = !videoTask && (task.params.n > 1 || nDisplay.isMismatch)

  const showTransparentOutput = Boolean(task.transparentOutput || task.params.transparent_output)
  const model = task.apiModel ?? ''
  const showModel = Boolean(model)
  const modelName = showModel ? compactModelName(model, modelLabel(model, task.apiProfileId)) : ''

  return (
    <div className="relative rounded-xl">
      {/* 侧滑底图 */}
      <div
        className={`absolute inset-0 rounded-xl flex items-center transition-opacity duration-fast ease-motion-out pointer-events-none ${
          isSwiping || swipeOffset || swipeActionActive ? 'opacity-100' : 'opacity-0'
        } ${swipeBgClass} ${swipeOffset > 0 ? 'justify-start pl-6' : 'justify-end pr-6'}`}
      >
        <Icon
          name={swipeStartedSelected && showSwipeAction ? 'close' : 'check'}
          size="lg"
          className={`transition-transform duration-fast ease-motion-spring ${showSwipeAction ? 'scale-110' : 'scale-90'} ${showSwipeAction && !swipeStartedSelected ? 'text-primary-foreground' : 'text-muted-foreground'}`}
        />
      </div>

      <div
        className={`relative bg-card rounded-xl border overflow-hidden cursor-pointer duration-normal ease-motion-out hover:shadow-lg dark:hover:bg-muted/80 ${
          !isSwiping
            ? 'transition-[box-shadow,border-color,background-color,transform]'
            : 'transition-[box-shadow,border-color,background-color]'
        } ${isFreshRef.current ? 'animate-task-pop-in' : ''} ${
          showsGenerationTimer(activity)
            ? 'border-primary generating'
            : isSelected
              ? 'border-primary shadow-md ring-2 ring-ring/50'
              : 'border-border hover:border-border dark:hover:border-white/[0.18]'
        }`}
        style={{
          transform: swipeOffset ? `translateX(${swipeOffset}px)` : undefined,
        }}
        onClick={(e) => {
          if (Date.now() < suppressClickUntilRef.current) {
            e.preventDefault()
            e.stopPropagation()
            return
          }
          onClick(e)
        }}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
      >
        {/* 选中时的角标 */}
        {isSelected && (
          <div className="motion-check-pop absolute top-2 right-2 z-10 w-5 h-5 bg-primary rounded-full flex items-center justify-center shadow-sm">
            <Icon name="check" size="xs" className="text-primary-foreground" />
          </div>
        )}
        {/* 手机上改成网格：操作按钮单独占卡片底部一整行，每个按钮的点击区不小于 44px。 */}
        <div className="flex h-40 max-sm:grid max-sm:h-auto max-sm:grid-cols-[10rem_minmax(0,1fr)] max-sm:grid-rows-[minmax(0,1fr)_auto_auto]">
          {/* 左侧图片区域 */}
          <div className="w-40 min-w-[10rem] h-full max-sm:h-40 max-sm:row-span-2 bg-muted dark:bg-black/20 relative flex items-center justify-center overflow-hidden flex-shrink-0">
            {showsGenerationTimer(activity) && (
              <GenerationPreview task={task} surface="history">
                {progressPercent != null ? (
                  <JobProgress
                    label={runningLabel}
                    progress={progressPercent}
                    className="w-24 items-center"
                  />
                ) : (
                  <div className="flex flex-col items-center gap-2 px-2">
                    <Icon name="loading" size="lg" className="animate-spin text-primary" />
                    <span className="text-center text-xs text-muted-foreground">
                      {runningLabel}
                    </span>
                  </div>
                )}
              </GenerationPreview>
            )}
            {terminal && (
              <GenerationPreview task={task} surface="history">
                <GenerationTerminalFace
                  layout="card"
                  phase={terminal}
                  label={
                    {
                      cancelled: t('common:state.cancelled'),
                      failed: t('common:state.failed'),
                      stale: t('common:state.stale'),
                    }[terminal]
                  }
                />
              </GenerationPreview>
            )}
            {task.status === 'done' && videoTask && videoUrl && (
              <>
                <video
                  ref={generationResultRef(task.bffRequestId, 'history', videoRef)}
                  src={videoUrl}
                  muted
                  playsInline
                  loop
                  preload="metadata"
                  crossOrigin="use-credentials"
                  aria-label={task.prompt || t('card.videoBadge')}
                  className="animate-media-reveal w-full h-full object-cover"
                  onMouseEnter={() => {
                    void videoRef.current?.play().catch(() => {})
                  }}
                  onMouseLeave={() => {
                    const el = videoRef.current
                    if (!el) return
                    el.pause()
                    el.currentTime = 0
                  }}
                />
                {task.video && (
                  <span className="pointer-events-none absolute bottom-1 left-1 flex items-center gap-1 rounded-sm bg-black/55 px-1.5 py-0.5 font-mono text-label-sm text-white">
                    <Icon name="play" size="xs" />
                    {formatVideoDuration(
                      task.video.actualDurationSeconds ?? task.video.durationSeconds,
                    )}
                  </span>
                )}
              </>
            )}
            {task.status === 'done' && !videoTask && thumbSrc && (
              <>
                <img
                  src={playingGif ?? thumbSrc}
                  ref={generationResultRef<HTMLImageElement>(task.bffRequestId, 'history')}
                  data-image-id={task.outputImages[0]}
                  className="saveable-image animate-media-reveal w-full h-full object-cover"
                  loading="lazy"
                  alt=""
                  onMouseEnter={() => {
                    if (motionFormat !== 'gif' || !task.outputImages[0]) return
                    void loadImageOriginal(task.outputImages[0]).then((url) => {
                      if (url) setPlayingGif(url)
                    })
                  }}
                  onMouseLeave={() => setPlayingGif(null)}
                />
                {motionFormat === 'gif' && (
                  <span className="absolute bottom-1 left-1 rounded-sm bg-black/60 px-1.5 py-0.5 font-mono text-label-sm text-white">
                    {t('card.gifBadge', { count: task.params.frame_count ?? 6 })}
                  </span>
                )}
                {motionFormat === 'svg' && (
                  <span className="absolute bottom-1 left-1 rounded-sm bg-black/60 px-1.5 py-0.5 font-mono text-label-sm text-white">
                    {t('card.svgBadge')}
                  </span>
                )}
                {task.outputImages.length > 1 && (
                  <span className="absolute bottom-1 right-1 bg-black/60 text-white text-xs px-1.5 py-0.5 rounded">
                    {task.outputImages.length}
                  </span>
                )}
              </>
            )}
            {task.status === 'done' && (videoTask ? !videoUrl : !thumbSrc) && (
              <div data-empty-output="" className="flex items-center justify-center">
                <Icon
                  name={videoTask ? 'video' : 'image'}
                  size="lg"
                  className="text-muted-foreground"
                />
              </div>
            )}
            {/* 运行中显示耗时，完成后显示封面图比例与分辨率标签 */}
            <div className="absolute top-1.5 left-1.5 flex items-center gap-1">
              {!showRunningTimer && task.status === 'done' && coverBadges ? (
                <>
                  <span className="bg-black/50 text-white text-label-sm sm:text-xs px-1.5 py-0.5 rounded backdrop-blur-sm font-mono">
                    {coverBadges.ratio}
                  </span>
                  <span className="bg-black/50 text-white/90 text-label-sm sm:text-xs px-1.5 py-0.5 rounded backdrop-blur-sm font-medium">
                    {coverBadges.size}
                  </span>
                </>
              ) : (
                duration && (
                  <span className="flex items-center gap-1 bg-black/50 text-white text-label-sm sm:text-xs px-1.5 py-0.5 rounded backdrop-blur-sm font-mono tabular-nums">
                    <Icon name="clock" size="xs" />
                    {duration}
                  </span>
                )
              )}
            </div>
          </div>

          {/* 右侧信息区域 */}
          <div className="flex-1 p-3 flex flex-col min-w-0 max-sm:contents">
            <div className="flex-1 min-h-0 mb-2 overflow-hidden max-sm:m-0 max-sm:px-3 max-sm:pt-3 max-sm:pb-2">
              <p className="text-sm text-foreground leading-relaxed line-clamp-3">
                {task.prompt || t('prompt.empty')}
              </p>
              {task.degradeNotice ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t(image26DegradeNoticeKey(task.degradeNotice))}
                </p>
              ) : null}
            </div>
            <div className="mt-auto flex flex-col gap-1.5 max-sm:contents">
              {/* 参数与信息：横向滚动 */}
              <div
                data-tag-scroll-area
                className="flex flex-wrap pt-0.5 gap-1.5 min-w-0 max-sm:px-3 max-sm:pb-3"
                onTouchStart={(e) => e.stopPropagation()}
                onTouchMove={(e) => e.stopPropagation()}
                onTouchEnd={(e) => e.stopPropagation()}
                onTouchCancel={(e) => e.stopPropagation()}
              >
                {videoTask && (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-primary/15 text-primary text-xs min-w-0 max-w-full">
                    <Icon name="video" size="xs" />
                    <span className="min-w-0 truncate">{t('card.videoBadge')}</span>
                  </span>
                )}
                {canvasWork && (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted text-muted-foreground text-xs min-w-0 max-w-full">
                    <span className="min-w-0 truncate">{t('card.canvas')}</span>
                  </span>
                )}
                {/* Model */}
                {showModel && (
                  <span
                    title={modelName}
                    className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted text-muted-foreground text-xs min-w-0 max-w-full"
                  >
                    <ModelLogo model={model} />
                    <span className="min-w-0 truncate">{modelName}</span>
                  </span>
                )}
                {videoTask && task.video && (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted text-muted-foreground text-xs font-mono min-w-0 max-w-full">
                    <span className="min-w-0 truncate">
                      {t('video:shared.seconds', { seconds: task.video.durationSeconds })}
                    </span>
                  </span>
                )}
                {videoTask && task.inputImageIds.length > 0 && (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted text-muted-foreground text-xs min-w-0 max-w-full">
                    <span className="min-w-0 truncate">
                      {task.inputImageIds.length >= 2
                        ? t('video:frameSlot.both')
                        : t('video:frameSlot.first')}
                    </span>
                  </span>
                )}
                {/* Mask */}
                {task.maskImageId && (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-primary/10 text-primary text-xs min-w-0 max-w-full">
                    <Icon name="brush" size="xs" />
                    <span className="min-w-0 truncate" title={t('card.inpaint')}>
                      {t('card.inpaint')}
                    </span>
                  </span>
                )}
                {showTransparentOutput && (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-success/10 dark:bg-success/10 text-success dark:text-success text-xs min-w-0 max-w-full">
                    <span className="min-w-0 truncate" title={t('card.transparentBackground')}>
                      {t('card.transparentBackground')}
                    </span>
                  </span>
                )}
                {/* Params: only show if not default or mismatch */}
                {showQuality && (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted text-xs min-w-0 max-w-full">
                    <span className="shrink-0 text-muted-foreground">{t('param.quality')}</span>
                    {qualityDisplay.isMismatch ? (
                      <ActualValueBadge
                        value={qualityDisplay.displayValue}
                        className="min-w-0 max-w-full px-1 rounded-sm"
                        truncate
                      />
                    ) : (
                      <span
                        className="min-w-0 truncate text-muted-foreground"
                        title={qualityDisplay.displayValue}
                      >
                        {qualityDisplay.displayValue}
                      </span>
                    )}
                  </span>
                )}
                {showSize && (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted text-xs min-w-0 max-w-full">
                    <span className="shrink-0 text-muted-foreground">{t('param.size')}</span>
                    {sizeDisplay.isMismatch ? (
                      <ActualValueBadge
                        value={sizeDisplay.displayValue}
                        className="min-w-0 max-w-full px-1 rounded-sm"
                        truncate
                      />
                    ) : (
                      <span
                        className="min-w-0 truncate text-muted-foreground"
                        title={sizeDisplay.displayValue}
                      >
                        {sizeDisplay.displayValue}
                      </span>
                    )}
                  </span>
                )}
                {showFormat && (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted text-xs min-w-0 max-w-full">
                    <span className="shrink-0 text-muted-foreground">{t('param.format')}</span>
                    {formatDisplay.isMismatch ? (
                      <ActualValueBadge
                        value={formatDisplay.displayValue}
                        className="min-w-0 max-w-full px-1 rounded-sm"
                        truncate
                      />
                    ) : (
                      <span
                        className="min-w-0 truncate text-muted-foreground"
                        title={formatDisplay.displayValue}
                      >
                        {formatDisplay.displayValue}
                      </span>
                    )}
                  </span>
                )}
                {showN && (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted text-xs min-w-0 max-w-full">
                    <span className="shrink-0 text-muted-foreground">{t('param.count')}</span>
                    {nDisplay.isMismatch ? (
                      <ActualValueBadge
                        value={nDisplay.displayValue}
                        className="min-w-0 max-w-full px-1 rounded-sm"
                        truncate
                      />
                    ) : (
                      <span
                        className="min-w-0 truncate text-muted-foreground"
                        title={nDisplay.displayValue}
                      >
                        {nDisplay.displayValue}
                      </span>
                    )}
                  </span>
                )}
              </div>
              {/* 操作按钮：手机上占满卡片底部一行，按钮均分宽度、高 44px。 */}
              <div
                className="flex w-full items-center justify-between flex-shrink-0 mt-0.5 max-sm:col-span-2 max-sm:m-0 max-sm:border-t max-sm:[&>button]:h-11 max-sm:[&>button]:flex-1 sm:w-auto sm:justify-end sm:gap-1"
                onClick={(e) => e.stopPropagation()}
              >
                {(task.status === 'error' || alwaysShowRetryButton) &&
                  !(task.status === 'done' && !hasOutput) && (
                    <Hint tooltip={t('action.retryTask')}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={retrying}
                        aria-busy={retrying}
                        onClick={() => void handleRetry()}
                        className="text-muted-foreground"
                        aria-label={t('action.retryTask')}
                      >
                        <Icon
                          name={retrying ? 'loading' : 'refresh'}
                          size="xs"
                          className={retrying ? 'animate-spin' : undefined}
                        />
                      </Button>
                    </Hint>
                  )}
                <Hint tooltip={t(task.isFavorite ? 'action.unfavorite' : 'action.favorite')}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => {
                      if (!task.isFavorite) setFavoritePopSeq((n) => n + 1)
                      void setTasksFavorite([task], !task.isFavorite)
                    }}
                    className={
                      task.isFavorite
                        ? 'text-warning hover:text-warning'
                        : 'text-muted-foreground hover:text-warning'
                    }
                    aria-label={t(task.isFavorite ? 'action.unfavorite' : 'action.favorite')}
                    aria-pressed={task.isFavorite}
                  >
                    <Icon
                      key={favoritePopSeq}
                      name="favorite"
                      size="xs"
                      filled={task.isFavorite}
                      className={
                        favoritePopSeq > 0 && task.isFavorite ? 'animate-pop-confirm' : undefined
                      }
                    />
                  </Button>
                </Hint>
                <Hint tooltip={t('action.reuse')}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={onReuse}
                    className="text-muted-foreground"
                    aria-label={t('action.reuse')}
                  >
                    <Icon name="reuse" size="xs" />
                  </Button>
                </Hint>
                {hasOutput && (
                  <>
                    {!videoTask && (
                      <Hint tooltip={t('action.editOutput')}>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          onClick={onEditOutputs}
                          className="text-muted-foreground"
                          aria-label={t('action.editOutput')}
                        >
                          <Icon name="edit" size="xs" />
                        </Button>
                      </Hint>
                    )}
                    <Hint tooltip={t('action.sendToCanvasTitle')}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        onClick={onSendToCanvas}
                        className="text-muted-foreground"
                        aria-label={t('action.sendToCanvasTitle')}
                      >
                        <Icon name="sendToCanvas" size="xs" />
                      </Button>
                    </Hint>
                    <Hint tooltip={exportLabel}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        onClick={handleExport}
                        className="text-muted-foreground"
                        aria-label={exportLabel}
                      >
                        <Icon name="download" size="xs" />
                      </Button>
                    </Hint>
                  </>
                )}
                {/* 删除收进更多菜单：手机上按钮挤在一排，别和导出挨着误点。 */}
                <Popover open={moreOpen} onOpenChange={setMoreOpen}>
                  <Hint tooltip={t('action.more')}>
                    <PopoverTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className="text-muted-foreground"
                        aria-label={t('action.more')}
                      >
                        <Icon name="more" size="xs" />
                      </Button>
                    </PopoverTrigger>
                  </Hint>
                  <PopoverContent
                    align="end"
                    collisionPadding={12}
                    className="w-40 rounded-xl p-1.5"
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      className="w-full justify-start gap-3 px-3 text-destructive hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => {
                        setMoreOpen(false)
                        onDelete()
                      }}
                    >
                      <Icon name="delete" /> {t('action.deleteRecord')}
                    </Button>
                  </PopoverContent>
                </Popover>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

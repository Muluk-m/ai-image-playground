import { type MouseEvent, useEffect, useRef, useState } from 'react'
import {
  iconSwap,
  iconSwapIn,
  iconSwapOut,
} from '../../../components/assistant-ui/elements/surfaces'
import { compactModelName } from '../../../components/ModelIdentity'
import Badge from '../../../components/patterns/Badge'
import { Button } from '../../../components/ui/button'
import { Icon } from '../../../components/ui/icon'
import { useTranslation } from '../../../i18n'
import { modelLabel } from '../../../lib/channels/publicChannels'
import { copyTextToClipboard, getClipboardFailureMessage } from '../../../lib/clipboard'
import { reportClientError } from '../../../lib/errorReporting'
import { trackEvent } from '../../../lib/posthog'
import { useStore } from '../../../store'
import { applyInspiration } from '../lib/applyInspiration'
import { groupOf } from '../lib/groups'
import {
  inspirationCoverOriginalUrl,
  inspirationCoverReportSrc,
  inspirationImageUrl,
  ratioForItem,
  rememberRatio,
} from '../lib/imageRatio'
import { inspirationTitle } from '../lib/labels'
import { plainPrompt } from '../lib/promptArgs'
import type { InspirationItem } from '../types'

interface Props {
  item: InspirationItem
  pinned: boolean
  onClick: () => void
  /** 瀑布流算好的图片高度。首页横滑不传，按实测比例撑开。 */
  imageHeight?: number
  onMeasured?: (width: number, height: number) => void
  /** 固定网格用统一的画幅（CSS aspect-ratio 写法），原图居中裁切。 */
  aspect?: string
}

/**
 * 打开案例的是一张铺满卡片的真实按钮，工具条和收藏是它的兄弟节点。
 * 不能把按钮套进 role=button：嵌套交互控件是无效 HTML。
 */
export default function InspirationCard({
  item,
  pinned,
  onClick,
  imageHeight,
  onMeasured,
  aspect,
}: Props) {
  const togglePin = useStore((s) => s.toggleInspirationPin)
  const showToast = useStore((s) => s.showToast)
  const { t } = useTranslation('inspiration')
  const [copied, setCopied] = useState(false)
  const [pinPopSeq, setPinPopSeq] = useState(0)
  const openCardRef = useRef<HTMLButtonElement>(null)
  const copyTimerRef = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current)
    },
    [],
  )
  const hasReference = (item.referenceImages?.length ?? 0) > 0
  const category = t(`group.${groupOf(item.category)}`)
  const modelName = compactModelName(
    item.recommendedModel,
    modelLabel(item.recommendedModel, item.recommendedProvider),
  )
  const ratio = ratioForItem(item)
  const imageStyle = aspect
    ? { aspectRatio: aspect }
    : imageHeight && imageHeight > 0
      ? { height: imageHeight }
      : { aspectRatio: `1 / ${ratio}` }

  const stop = (event: MouseEvent) => {
    event.stopPropagation()
  }

  const handleApply = (event: MouseEvent<HTMLButtonElement>) => {
    stop(event)
    applyInspiration(item)
  }

  const handleCopy = async (event: MouseEvent<HTMLButtonElement>) => {
    stop(event)
    try {
      await copyTextToClipboard(plainPrompt(item.prompt))
      setCopied(true)
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600)
      showToast(t('detail.promptCopied'), 'success')
    } catch (error) {
      showToast(getClipboardFailureMessage(t('detail.copyFailed'), error), 'error')
    }
  }

  const handlePin = (event: MouseEvent<HTMLButtonElement>) => {
    stop(event)
    if (!pinned) setPinPopSeq((n) => n + 1)
    togglePin(item.id)
  }

  return (
    <article className="group relative" data-testid="inspiration-card">
      <Button
        type="button"
        ref={openCardRef}
        variant="ghost"
        onClick={onClick}
        autoTooltip={false}
        aria-label={inspirationTitle(item)}
        className="absolute inset-0 z-0 h-auto rounded-2xl p-0 hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      />
      <div className="pointer-events-none relative z-[1]">
        <div className="relative overflow-hidden rounded-2xl bg-muted" style={imageStyle}>
          <InspirationCardCover
            key={JSON.stringify([item.id, item.thumbnailUrl, item.imageUrl])}
            item={item}
            onMeasured={onMeasured}
            onRetry={() => openCardRef.current?.focus({ preventScroll: true })}
          />
          {hasReference ? (
            <Badge tone="overlay" className="absolute left-2 top-2">
              {t('card.imageEdit')}
            </Badge>
          ) : null}
          {pinned ? (
            <span className="absolute right-2 top-2 grid size-7 place-items-center rounded-md bg-black/55 text-primary md:group-hover:hidden md:group-focus-within:hidden">
              <Icon name="favorite" filled />
            </span>
          ) : null}
          <div className="pointer-events-auto absolute inset-x-2 bottom-2 hidden translate-y-1 items-center gap-1.5 opacity-0 transition-[opacity,transform] duration-fast ease-motion-out group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:translate-y-0 group-focus-within:opacity-100 motion-reduce:translate-y-0 motion-reduce:transition-none md:flex">
            <Button
              type="button"
              size="xs"
              autoTooltip={false}
              className="min-w-0 flex-1"
              onClick={handleApply}
            >
              <Icon name="generate" />
              {hasReference ? t('detail.applyWithReference') : t('detail.apply')}
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="secondary"
              autoTooltip={false}
              aria-label={t('detail.copyPrompt')}
              className="grid place-items-center"
              onClick={handleCopy}
            >
              <Icon name="copy" className={`${iconSwap} ${copied ? iconSwapOut : iconSwapIn}`} />
              <Icon name="check" className={`${iconSwap} ${copied ? iconSwapIn : iconSwapOut}`} />
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="secondary"
              autoTooltip={false}
              aria-pressed={pinned}
              aria-label={pinned ? t('card.unpin') : t('card.pin')}
              onClick={handlePin}
            >
              <Icon
                key={pinPopSeq}
                name="favorite"
                filled={pinned}
                className={pinPopSeq > 0 && pinned ? 'animate-pop-confirm' : undefined}
              />
            </Button>
          </div>
        </div>
        <div className="flex h-[46px] flex-col justify-center pt-2">
          <div className="truncate text-body-sm font-medium text-foreground transition-colors group-hover:text-primary">
            {inspirationTitle(item)}
          </div>
          <div className="truncate text-label-sm text-muted-foreground">
            {category} · {modelName}
          </div>
        </div>
      </div>
    </article>
  )
}

interface CoverProps {
  item: InspirationItem
  onMeasured?: Props['onMeasured']
  onRetry: () => void
}

function InspirationCardCover({ item, onMeasured, onRetry }: CoverProps) {
  const { t } = useTranslation(['inspiration', 'common'])
  const thumbnailSrc = inspirationImageUrl(item.thumbnailUrl, 480)
  const [src, setSrc] = useState<string | null>(thumbnailSrc)
  if (src === null) {
    return (
      <div className="absolute inset-0 z-[1] flex flex-col items-center justify-center gap-1 bg-muted px-2 text-center md:bottom-10">
        <span className="text-label-sm text-muted-foreground">{t('card.coverFailed')}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="pointer-events-auto max-md:h-10"
          onClick={(event) => {
            event.stopPropagation()
            onRetry()
            setSrc(thumbnailSrc)
          }}
        >
          {t('common:action.retry')}
        </Button>
      </div>
    )
  }

  const fallbackAttempted = src !== thumbnailSrc
  return (
    <>
      <img
        key={src}
        src={src}
        alt=""
        loading="lazy"
        className="h-full w-full object-cover transition-transform duration-slow ease-motion-out group-hover:scale-[1.03] group-focus-within:scale-[1.03] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
        onLoad={(event) => {
          const image = event.currentTarget
          if (image.naturalWidth <= 0 || image.naturalHeight <= 0) return
          rememberRatio(item.id, image.naturalWidth, image.naturalHeight)
          onMeasured?.(image.naturalWidth, image.naturalHeight)
          if (fallbackAttempted)
            trackEvent({
              event: 'inspiration_cover_fallback',
              properties: {
                item_id: item.id,
                outcome: 'recovered',
              },
            })
        }}
        onError={(event) => {
          const image = event.currentTarget
          if (!fallbackAttempted) {
            const original = inspirationCoverOriginalUrl(item.imageUrl || item.thumbnailUrl, image)
            if (original) {
              setSrc(original)
              return
            }
          }
          setSrc(null)
          trackEvent({
            event: 'inspiration_cover_fallback',
            properties: { item_id: item.id, outcome: 'failed' },
          })
          reportClientError('error', new Error('inspiration_cover_failed'), {
            operation: 'inspiration.cover',
            itemId: item.id,
            src: inspirationCoverReportSrc(image.currentSrc || image.src),
            thumbnailSrc: inspirationCoverReportSrc(thumbnailSrc, image.baseURI),
            fallbackAttempted,
          })
        }}
      />
      <div className="absolute inset-0 bg-gradient-to-t from-black/60 opacity-0 transition-opacity duration-fast ease-motion-out group-hover:opacity-100 group-focus-within:opacity-100 max-md:hidden" />
    </>
  )
}

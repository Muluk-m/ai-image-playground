import { memo, useCallback, useRef, useState } from 'react'
import { AttachmentLoading } from '../../../components/assistant-ui/elements/attachment'
import MediaImage from '../../../components/MediaImage'
import { Button } from '../../../components/ui/button'
import { Icon } from '../../../components/ui/icon'
import { useTranslation } from '../../../i18n'
import { accountScope } from '../../../lib/authScope'
import { invalidateMediaPreview, mediaIdentity } from '../../../lib/cloudMedia'
import {
  localAttachmentFailure,
  localAttachmentIdentity,
  readAttachmentUpload,
} from '../../../lib/localAttachmentSources'
import { bffBaseUrl } from '../../../lib/runtimeConfig'

/**
 * 缩略图显示与上传分开：已有位图一加载就显示，发送仍等上传确认。
 */
function ComposerAttachmentThumb({
  src,
  className,
  frameClassName = '',
  alt = '',
  uploading = false,
  progress,
  failed = false,
  retryPreview = false,
}: {
  src: string
  className: string
  frameClassName?: string
  alt?: string
  uploading?: boolean
  /** 直传百分比；有就在转圈下面显示数字，代替「上传中」。 */
  progress?: number
  failed?: boolean
  retryPreview?: boolean
}) {
  const { t } = useTranslation('agent')
  const [revision, setRevision] = useState(0)
  const [retrying, setRetrying] = useState(false)
  const latestSource = useRef(src)
  latestSource.current = src
  const deferred = Boolean(
    mediaIdentity(src) || localAttachmentIdentity(src) || localAttachmentFailure(src),
  )
  const [settled, setSettled] = useState<{ src: string; ok: boolean }>()
  const here = settled?.src === src ? settled : undefined
  const pending = retrying || ((deferred || revision > 0) && !failed && here === undefined)
  const hide = pending || failed || here?.ok === false
  const previewFailed = !retrying && !uploading && !failed && here?.ok === false
  const onResolveError = useCallback(() => setSettled({ src, ok: false }), [src])
  const reloadPreview = async () => {
    const accountCurrent = accountScope()
    const backend = bffBaseUrl()
    const current = () =>
      accountCurrent() && backend === bffBaseUrl() && latestSource.current === src
    setRetrying(true)
    try {
      const upload = localAttachmentIdentity(src) ? await readAttachmentUpload(src, backend) : null
      if (!current()) return
      await invalidateMediaPreview(
        upload?.state === 'ready' ? `aip-media:${upload.result.id}` : src,
      )
      if (!current()) return
      setSettled(undefined)
      setRevision((one) => one + 1)
    } catch {
      // Keep the explicit failed preview and its retry action if cache invalidation failed.
    } finally {
      setRetrying(false)
    }
  }
  return (
    <span className={`relative inline-flex shrink-0 ${frameClassName}`}>
      <MediaImage
        key={revision}
        src={src}
        alt={alt}
        draggable={false}
        onLoad={(event) => {
          if (!event.currentTarget.getAttribute('src')) return
          setSettled({ src, ok: true })
        }}
        onError={(event) => {
          if (!event.currentTarget.getAttribute('src')) return
          setSettled({ src, ok: false })
        }}
        onResolveError={onResolveError}
        className={[className, hide ? 'opacity-0' : ''].filter(Boolean).join(' ')}
      />
      {(pending || uploading) && (
        <AttachmentLoading
          uploading={uploading}
          label={
            uploading
              ? progress === undefined
                ? t('composer.upload.uploading')
                : `${progress}%`
              : undefined
          }
        />
      )}
      {previewFailed &&
        (retryPreview ? (
          <>
            <span
              role="img"
              aria-label={t('tool.previewUnavailable')}
              className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 rounded-md bg-background/90 pb-8 text-destructive"
            >
              <Icon name="error" />
              <span className="text-label-sm">{t('tool.previewUnavailable')}</span>
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`${t('tool.previewUnavailable')}：${t('tool.retryPreview')} ${alt}`}
              className="absolute bottom-0 right-0 z-10 h-11 w-11 text-destructive"
              onClick={() => void reloadPreview()}
            >
              <Icon name="refresh" />
            </Button>
          </>
        ) : (
          <span
            role="img"
            aria-label={t('tool.previewUnavailable')}
            title={t('tool.previewUnavailable')}
            className="pointer-events-none absolute inset-0 grid place-items-center text-destructive"
          >
            <Icon name="error" />
          </span>
        ))}
    </span>
  )
}

export default memo(ComposerAttachmentThumb)

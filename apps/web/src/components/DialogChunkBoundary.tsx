import { type ReactNode, Suspense } from 'react'
import { useTranslation } from '../i18n'
import { isChunkFailure, reloadForChunkFailure } from '../lib/chunkLoad'
import { useStore } from '../store'
import RouteChunkBoundary from './RouteChunkBoundary'

export default function DialogChunkBoundary({
  children,
  close,
}: {
  children: ReactNode
  close: () => void
}) {
  const { t } = useTranslation('shell')
  return (
    <RouteChunkBoundary
      title={t('route.loadFailed')}
      description={t('route.loadFailedDescription')}
      retryLabel={t('route.retry')}
      isChunkError={isChunkFailure}
      onChunkError={() => {
        close()
        // React.lazy caches a rejected import. Reopening alone cannot recover it.
        useStore.getState().setConfirmDialog({
          title: t('route.loadFailed'),
          message: t('route.loadFailedDescription'),
          confirmText: t('route.retry'),
          showCancel: true,
          action: reloadForChunkFailure,
        })
      }}
    >
      <Suspense fallback={null}>{children}</Suspense>
    </RouteChunkBoundary>
  )
}

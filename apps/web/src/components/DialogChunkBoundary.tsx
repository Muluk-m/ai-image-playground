import { type ReactNode, Suspense } from 'react'
import { useTranslation } from '../i18n'
import { isChunkFailure } from '../lib/chunkLoad'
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
        useStore.getState().showToast(t('route.loadFailed'), 'error')
      }}
    >
      <Suspense fallback={null}>{children}</Suspense>
    </RouteChunkBoundary>
  )
}

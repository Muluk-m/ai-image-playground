import { Suspense } from 'react'
import Overlay from '../../components/patterns/Overlay'
import RouteChunkBoundary, { RouteLoading } from '../../components/RouteChunkBoundary'
import { useTranslation } from '../../i18n'
import { isChunkFailure, lazyWithReload } from '../../lib/chunkLoad'
import { closePricingSheet, usePricingSheetOpen } from './pricingSheetState'

const PricingPage = lazyWithReload(() => import('./PricingPage'))

/** 复用 `/pricing` 的正文，装进工作台里的一层弹层。 */
export default function PricingSheet() {
  const open = usePricingSheetOpen()
  const { t } = useTranslation('pricing')
  const { t: tShell } = useTranslation('shell')
  if (!open) return null
  return (
    <Overlay
      onClose={closePricingSheet}
      tier="alert"
      layout="fill"
      role="none"
      label={t('nav.pricing')}
      className="flex h-dvh w-full bg-black/50 sm:p-3 md:p-6"
    >
      <div className="pricing-surface relative mx-auto flex h-full min-h-0 w-full max-w-6xl flex-col overflow-hidden sm:rounded-3xl sm:ring-1 sm:ring-white/10">
        <RouteChunkBoundary
          title={tShell('route.loadFailed')}
          description={tShell('route.loadFailedDescription')}
          retryLabel={tShell('route.retry')}
          isChunkError={isChunkFailure}
        >
          <Suspense
            fallback={
              <RouteLoading label={tShell('route.loading')} retryLabel={tShell('route.retry')} />
            }
          >
            <PricingPage presentation="sheet" />
          </Suspense>
        </RouteChunkBoundary>
      </div>
    </Overlay>
  )
}

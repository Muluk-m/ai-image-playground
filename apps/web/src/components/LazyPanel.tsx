import { type ReactNode, Suspense } from 'react'
import { useTranslation } from '../i18n'
import { isChunkFailure } from '../lib/chunkLoad'
import Overlay from './patterns/Overlay'
import RouteChunkBoundary from './RouteChunkBoundary'

/**
 * 点开才加载的弹层。用在 store 之前就求值的代码里（登录检查、账号入口）；
 * 工作台内部的弹窗用 `DialogChunkBoundary`，它依赖 store，不能进这条启动链。
 */
export default function LazyPanel({
  children,
  onClose,
}: {
  children: ReactNode
  onClose: () => void
}) {
  const { t } = useTranslation('shell')
  return (
    <RouteChunkBoundary
      title={t('route.loadFailed')}
      description={t('route.loadFailedDescription')}
      retryLabel={t('route.retry')}
      isChunkError={isChunkFailure}
      renderError={(content) => (
        <Overlay onClose={onClose} label={t('route.loadFailed')}>
          <div className="rounded-2xl bg-card">{content}</div>
        </Overlay>
      )}
    >
      <Suspense fallback={null}>{children}</Suspense>
    </RouteChunkBoundary>
  )
}

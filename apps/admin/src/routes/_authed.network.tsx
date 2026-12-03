import { createFileRoute } from '@tanstack/react-router'

import { ErrorState, Page, PendingState } from '@/components/Page'
import { Button } from '@/components/ui/button'
import { NetworkReachabilityBoard } from '@/features/network/NetworkReachabilityBoard'
import { adminTime } from '@/lib/format'
import {
  reachabilityErrorText,
  useReachability,
  useReachabilityActions,
} from '@/lib/network-reachability'

export const Route = createFileRoute('/_authed/network')({
  component: NetworkReachabilityPage,
})

function NetworkReachabilityPage() {
  const query = useReachability()
  const { run } = useReachabilityActions()
  const running = query.data?.running || run.isPending
  const next = query.data?.next_scheduled_at
  const description = !query.data
    ? '电信、联通、移动访问站点与观察中的 IPv6 地址'
    : next
      ? `电信、联通、移动访问站点与观察中的 IPv6 地址 · 下次定时检查 ${adminTime(next)}`
      : '电信、联通、移动访问站点与观察中的 IPv6 地址 · 定时检查未开启'
  return (
    <Page
      crumbs={[{ label: '网络可达性' }]}
      description={description}
      actions={
        <div className="flex flex-wrap items-center gap-3">
          {run.isError ? (
            <span role="alert" className="text-sm text-danger">
              {reachabilityErrorText(run.error)}
            </span>
          ) : null}
          <Button
            type="button"
            variant="brand"
            disabled={running || !query.data}
            onClick={() => run.mutate()}
          >
            {running ? '检查中…' : '立即检查'}
          </Button>
        </div>
      }
    >
      {query.data ? (
        <>
          {query.isError ? (
            <p role="status" className="mb-3 text-sm text-danger">
              上次刷新失败，下面是之前取到的结果。
            </p>
          ) : null}
          <NetworkReachabilityBoard overview={query.data} />
        </>
      ) : query.isError ? (
        <ErrorState
          label="网络可达性加载失败"
          error={query.error}
          retrying={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <PendingState label="正在读取检查记录" />
      )}
    </Page>
  )
}

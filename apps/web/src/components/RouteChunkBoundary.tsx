import { Component, type ReactNode, useEffect, useState } from 'react'
import { reloadForChunkFailure } from '../lib/chunkLoad'
import { reportClientError } from '../lib/errorReporting'
import { Button } from './ui/button'

/** 路由懒加载超过该时长仍未完成时展示手动刷新按钮，避免弱网卡连接时用户只能干等。 */
export const ROUTE_LOADING_SLOW_MS = 6_000
/** 路由懒加载持续卡在该占位页超过该时长时上报一次客户端卡顿日志，切走或加载完成即取消。 */
export const ROUTE_LOADING_STALL_MS = 15_000

interface RouteChunkBoundaryProps {
  children: ReactNode
  title: string
  description: string
  retryLabel: string
  onRetry?: () => void
  /** 默认判定较宽；包住整个工作台时传严格判定，免得把普通运行时错误当成分片失败。 */
  isChunkError?: (error: unknown) => boolean
  /** 失败画面出现时调用，例如通知启动守卫撤下闪屏。 */
  onChunkError?: () => void
  /** 弹层里的分片失败时，把错误画面放进弹层而不是原地撑开。 */
  renderError?: (content: ReactNode) => ReactNode
}

interface RouteChunkBoundaryState {
  error: unknown | null
  unhandledError: unknown
  hasUnhandledError: boolean
}

function isRouteChunkError(error: unknown) {
  if (error && typeof error === 'object' && 'name' in error && error.name === 'ChunkLoadError') {
    return true
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return [
    /failed to fetch(?: dynamically imported module)?/i,
    /error loading dynamically imported module/i,
    /importing a module script failed/i,
    /failed to load module script/i,
    /loading chunk .* failed/i,
    /\bload failed\b/i,
    /unable to preload (?:css|js) for/i,
  ].some((pattern) => pattern.test(message))
}

/** 路由 chunk 下载失败时保留工作台外壳，并给用户一个明确的恢复动作。 */
export class RouteChunkBoundary extends Component<
  RouteChunkBoundaryProps,
  RouteChunkBoundaryState
> {
  state: RouteChunkBoundaryState = { error: null, unhandledError: null, hasUnhandledError: false }

  static getDerivedStateFromError(error: unknown): RouteChunkBoundaryState {
    if (isRouteChunkError(error)) return { error, unhandledError: null, hasUnhandledError: false }
    return { error: null, unhandledError: error, hasUnhandledError: true }
  }

  componentDidCatch(error: unknown) {
    if (this.isChunkError(error)) {
      console.error('Route chunk failed to load', error)
      reportClientError('error', error, { operation: 'route.chunk', stage: 'boundary' })
      this.props.onChunkError?.()
    }
  }

  isChunkError(error: unknown) {
    return this.props.isChunkError ? this.props.isChunkError(error) : isRouteChunkError(error)
  }

  handleRetry = () => {
    this.setState({ error: null, unhandledError: null, hasUnhandledError: false })
    if (this.props.onRetry) this.props.onRetry()
    else reloadForChunkFailure()
  }

  render() {
    if (this.state.hasUnhandledError) throw this.state.unhandledError
    if (!this.state.error) return this.props.children
    // getDerivedStateFromError 拿不到 props：只有默认判定在那里分流，自定义判定在这里补上。
    if (!this.isChunkError(this.state.error)) throw this.state.error
    const content = (
      <div className="flex min-h-[min(32rem,calc(100dvh-8rem))] items-center justify-center p-6">
        <div className="max-w-md text-center">
          <p role="alert" className="text-sm text-destructive">
            {this.props.title}
          </p>
          <p className="mt-2 text-sm text-muted-foreground">{this.props.description}</p>
          <Button className="mt-4" onClick={this.handleRetry}>
            {this.props.retryLabel}
          </Button>
        </div>
      </div>
    )
    return this.props.renderError ? this.props.renderError(content) : content
  }
}
export default RouteChunkBoundary

export function RouteLoading({
  label,
  retryLabel,
  slowAfterMs = ROUTE_LOADING_SLOW_MS,
  stallAfterMs = ROUTE_LOADING_STALL_MS,
  onRetry,
}: {
  label: string
  retryLabel?: string
  slowAfterMs?: number
  stallAfterMs?: number
  onRetry?: () => void
}) {
  const [slow, setSlow] = useState(false)

  useEffect(() => {
    setSlow(false)
    if (!retryLabel || !Number.isFinite(slowAfterMs) || slowAfterMs <= 0) return
    const timer = setTimeout(() => setSlow(true), slowAfterMs)
    return () => clearTimeout(timer)
  }, [retryLabel, slowAfterMs])

  useEffect(() => {
    if (!Number.isFinite(stallAfterMs) || stallAfterMs <= 0) return
    const timer = setTimeout(() => {
      reportClientError('error', new Error(`Route chunk load stalled after ${stallAfterMs}ms`), {
        operation: 'route.chunk',
        stage: 'slow',
      })
    }, stallAfterMs)
    return () => clearTimeout(timer)
  }, [stallAfterMs])

  return (
    <div className="flex min-h-[min(32rem,calc(100dvh-8rem))] items-center justify-center p-6">
      <div className="text-center">
        <p role="status" className="text-sm text-muted-foreground">
          {label}
        </p>
        {slow && retryLabel && (
          <Button
            variant="outline"
            size="sm"
            className="mt-4"
            onClick={onRetry ?? reloadForChunkFailure}
          >
            {retryLabel}
          </Button>
        )}
      </div>
    </div>
  )
}

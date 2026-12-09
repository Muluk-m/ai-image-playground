// @vitest-environment jsdom
import { act, Component, createElement, type JSX, type ReactNode, Suspense } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PRELOAD_RELOAD_STORAGE_KEY } from '../../boot/constants'
import RouteChunkBoundary, { RouteLoading } from '../../components/RouteChunkBoundary'
import * as chunkLoad from '../../lib/chunkLoad'
import * as errorReporting from '../../lib/errorReporting'

class ParentBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    return this.state.error ? (
      <p role="parent-error">{this.state.error.message}</p>
    ) : (
      this.props.children
    )
  }
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('RouteChunkBoundary', () => {
  it('keeps the route shell content while a lazy page loads', () => {
    act(() => root.render(createElement(RouteLoading, { label: 'Opening page…' })))
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Opening page…')
    expect(host.querySelector('button')).toBeNull()
  })

  it('reveals a retry button when a lazy route stays pending past slowAfterMs and reports stall only while mounted', () => {
    vi.useFakeTimers()
    const onRetry = vi.fn()
    const reportSpy = vi.spyOn(errorReporting, 'reportClientError').mockReturnValue(true)
    try {
      act(() =>
        root.render(
          createElement(RouteLoading, {
            label: 'Opening page…',
            retryLabel: 'Reload',
            slowAfterMs: 6000,
            stallAfterMs: 15000,
            onRetry,
          }),
        ),
      )
      expect(host.querySelector('button')).toBeNull()
      act(() => {
        vi.advanceTimersByTime(6000)
      })
      const button = host.querySelector('button')
      expect(button?.textContent).toBe('Reload')
      expect(reportSpy).not.toHaveBeenCalled()

      act(() => {
        vi.advanceTimersByTime(9000)
      })
      expect(reportSpy).toHaveBeenCalledWith('error', expect.any(Error), {
        operation: 'route.chunk',
        stage: 'slow',
      })
      act(() => button?.click())
      expect(onRetry).toHaveBeenCalledOnce()

      // Navigating away before stallAfterMs cancels the timer and does not report or reload.
      reportSpy.mockClear()
      act(() =>
        root.render(
          createElement(RouteLoading, {
            label: 'Opening page…',
            retryLabel: 'Reload',
            slowAfterMs: 6000,
            stallAfterMs: 15000,
            onRetry,
          }),
        ),
      )
      act(() => {
        vi.advanceTimersByTime(5000)
        root.render(createElement('p', null, 'Back home'))
      })
      act(() => {
        vi.advanceTimersByTime(20000)
      })
      expect(reportSpy).not.toHaveBeenCalled()
    } finally {
      reportSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('recovers the child when retry clears the route failure', () => {
    let shouldThrow = true
    const onRetry = vi.fn(() => {
      shouldThrow = false
    })
    function BrokenPage(): JSX.Element {
      if (shouldThrow) throw new Error('Failed to fetch dynamically imported module')
      return <p>Page recovered</p>
    }
    const boundary = createElement(RouteChunkBoundary, {
      title: 'Page unavailable',
      description: 'Try again',
      retryLabel: 'Reload',
      onRetry,
      children: createElement(BrokenPage),
    })
    act(() => root.render(boundary))
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Page unavailable')
    act(() => host.querySelector('button')?.click())
    expect(onRetry).toHaveBeenCalledOnce()
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).toContain('Page recovered')
  })

  it('resets a failed boundary when the route key changes', () => {
    const props = {
      title: 'Page unavailable',
      description: 'Try again',
      retryLabel: 'Reload',
    }
    function BrokenPage(): JSX.Element {
      throw new Error('Failed to fetch dynamically imported module')
    }
    act(() =>
      root.render(
        createElement(RouteChunkBoundary, {
          ...props,
          key: 'assets',
          children: createElement(BrokenPage),
        }),
      ),
    )
    expect(host.querySelector('[role="alert"]')).not.toBeNull()

    act(() =>
      root.render(
        createElement(RouteChunkBoundary, {
          ...props,
          key: 'explore',
          children: createElement('p', null, 'Explore opened'),
        }),
      ),
    )
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).toContain('Explore opened')
  })

  it('shows recovery UI for Safari chunk failures', () => {
    function BrokenPage(): JSX.Element {
      throw new Error('Load failed')
    }
    act(() =>
      root.render(
        createElement(RouteChunkBoundary, {
          title: 'Page unavailable',
          description: 'Try again',
          retryLabel: 'Reload',
          children: createElement(BrokenPage),
        }),
      ),
    )
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Page unavailable')
  })

  it('passes non-chunk errors to the parent boundary', () => {
    function BrokenPage(): JSX.Element {
      throw new Error('canvas render failed')
    }
    act(() =>
      root.render(
        createElement(ParentBoundary, {
          children: createElement(RouteChunkBoundary, {
            title: 'Page unavailable',
            description: 'Try again',
            retryLabel: 'Reload',
            children: createElement(BrokenPage),
          }),
        }),
      ),
    )
    expect(host.querySelector('[role="parent-error"]')?.textContent).toBe('canvas render failed')
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })
  it('uses a stricter matcher when given one and reports the failure screen', () => {
    const strict = (error: unknown) =>
      error instanceof Error && error.message.startsWith('Failed to fetch dynamically imported')
    const onChunkError = vi.fn()
    let message = 'Load failed'
    function BrokenPage(): JSX.Element {
      throw new Error(message)
    }
    const tree = () =>
      createElement(ParentBoundary, {
        children: createElement(RouteChunkBoundary, {
          title: 'Page unavailable',
          description: 'Try again',
          retryLabel: 'Reload',
          isChunkError: strict,
          onChunkError,
          children: createElement(BrokenPage),
        }),
      })
    act(() => root.render(tree()))
    expect(host.querySelector('[role="parent-error"]')?.textContent).toBe('Load failed')
    expect(onChunkError).not.toHaveBeenCalled()

    act(() => root.unmount())
    root = createRoot(host)
    message = 'Failed to fetch dynamically imported module: /assets/App-old.js'
    act(() => root.render(tree()))
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Page unavailable')
    expect(onChunkError).toHaveBeenCalledOnce()
  })

  it('reports chunk errors to client-errors and uses cache-busting reload by default', () => {
    const reportSpy = vi.spyOn(errorReporting, 'reportClientError').mockReturnValue(true)
    const reloadSpy = vi.spyOn(chunkLoad, 'reloadForChunkFailure').mockImplementation(() => {})
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    function BrokenPage(): JSX.Element {
      throw new Error('Failed to fetch dynamically imported module: /assets/ToolboxPage-old.js')
    }
    try {
      act(() =>
        root.render(
          createElement(RouteChunkBoundary, {
            title: 'Page unavailable',
            description: 'Try again',
            retryLabel: 'Reload',
            children: createElement(BrokenPage),
          }),
        ),
      )
      expect(reportSpy).toHaveBeenCalledWith('error', expect.any(Error), {
        operation: 'route.chunk',
        stage: 'boundary',
      })
      act(() => host.querySelector('button')?.click())
      expect(reloadSpy).toHaveBeenCalledOnce()
    } finally {
      reportSpy.mockRestore()
      reloadSpy.mockRestore()
      consoleSpy.mockRestore()
    }
  })
  it('reports a lazy chunk failure once when the boundary receives the same error after the reload budget is spent', async () => {
    sessionStorage.setItem(PRELOAD_RELOAD_STORAGE_KEY, `${Date.now()}|`)
    const reportSpy = vi.spyOn(errorReporting, 'reportClientError').mockReturnValue(true)
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const Lazy = chunkLoad.lazyWithReload(() =>
      Promise.reject(
        new TypeError('Failed to fetch dynamically imported module: /assets/Page-old.js'),
      ),
    )
    try {
      await act(async () => {
        root.render(
          createElement(RouteChunkBoundary, {
            title: 'Page unavailable',
            description: 'Try again',
            retryLabel: 'Reload',
            children: createElement(
              Suspense,
              { fallback: createElement('p', null, 'loading') },
              createElement(Lazy),
            ),
          }),
        )
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(host.querySelector('[role="alert"]')?.textContent).toBe('Page unavailable')
      const chunkReports = reportSpy.mock.calls.filter(
        ([, , context]) => (context as { operation?: string })?.operation === 'route.chunk',
      )
      expect(chunkReports).toHaveLength(1)
      expect(chunkReports[0]?.[2]).toEqual({ operation: 'route.chunk', stage: 'failed' })
    } finally {
      reportSpy.mockRestore()
      consoleSpy.mockRestore()
      sessionStorage.clear()
    }
  })
})

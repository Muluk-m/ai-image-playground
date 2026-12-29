// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { VIEWER_MODULES_META } from '../../boot/constants'
import { observeViewerGrid } from '../../lib/viewerPreload'

const selector = 'link[rel="modulepreload"][href="/viewer.js"]'
let cleanup: ReturnType<typeof observeViewerGrid>

afterEach(() => {
  cleanup?.()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.querySelector(`meta[name="${VIEWER_MODULES_META}"]`)?.remove()
  for (const link of document.querySelectorAll(selector)) link.remove()
})

function gallery() {
  vi.useFakeTimers()
  vi.stubGlobal('requestIdleCallback', undefined)
  const network = Object.assign(new EventTarget(), { saveData: false })
  const browser = { onLine: true, connection: network }
  vi.stubGlobal('navigator', browser)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const meta = document.createElement('meta')
  meta.name = VIEWER_MODULES_META
  meta.content = '/viewer.js'
  document.head.append(meta)
  let intersect!: (entries: { isIntersecting: boolean }[]) => void
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof intersect) {
        intersect = callback
      }
      observe() {}
      disconnect() {}
    },
  )
  cleanup = observeViewerGrid(document.body)
  const show = (isIntersecting: boolean) => intersect([{ isIntersecting }])
  return { browser, network, hidden, show }
}

it.each(['hidden', 'offline', 'saveData'])('resumes without scrolling after %s', (reason) => {
  const { browser, network, hidden, show } = gallery()
  hidden.mockReturnValue(reason === 'hidden')
  show(true)
  browser.onLine = reason !== 'offline'
  network.saveData = reason === 'saveData'
  vi.runAllTimers()
  expect(document.querySelector(selector)).toBeNull()
  hidden.mockReturnValue(false)
  browser.onLine = true
  network.saveData = false
  if (reason === 'hidden') document.dispatchEvent(new Event('visibilitychange'))
  else if (reason === 'offline') window.dispatchEvent(new Event('online'))
  else network.dispatchEvent(new Event('change'))
  vi.runAllTimers()
  expect(document.querySelectorAll(selector)).toHaveLength(1)
})

it('cancels scheduled work outside the viewport and after unmount', () => {
  const { show } = gallery()
  show(true)
  show(false)
  window.dispatchEvent(new Event('online'))
  vi.runAllTimers()
  expect(document.querySelector(selector)).toBeNull()
  show(true)
  cleanup?.()
  document.dispatchEvent(new Event('visibilitychange'))
  vi.runAllTimers()
  expect(document.querySelector(selector)).toBeNull()
})

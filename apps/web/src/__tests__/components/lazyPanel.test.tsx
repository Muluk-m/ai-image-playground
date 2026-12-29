// @vitest-environment jsdom
import { act, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import LazyPanel from '../../components/LazyPanel'
import { preloadWhenIdle } from '../../lib/chunkLoad'

vi.mock('../../lib/errorReporting', () => ({ reportClientError: vi.fn() }))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'connection')
  document.body.innerHTML = ''
})

it('offers a dismissible retry dialog when the panel cannot be downloaded', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const Broken = lazy(() =>
    Promise.reject(new TypeError('Failed to fetch dynamically imported module: /x.js')),
  )
  const onClose = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async () =>
    root.render(
      <LazyPanel onClose={onClose}>
        <Broken />
      </LazyPanel>,
    ),
  )
  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog?.querySelector('[role="alert"]')).not.toBeNull()
  expect(dialog?.querySelector('button')).not.toBeNull()
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(onClose).toHaveBeenCalledTimes(1)
  await act(async () => root.unmount())
})

it('preloads after the delay, tolerates failure, and can be cancelled', () => {
  vi.useFakeTimers()
  const load = vi.fn(() => Promise.reject(new Error('offline')))
  preloadWhenIdle(load, 100)
  const cancel = preloadWhenIdle(load, 100)
  cancel()
  vi.advanceTimersByTime(99)
  expect(load).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  vi.runAllTimers()
  expect(load).toHaveBeenCalledTimes(1)
})

it('does not preload when the visitor saves data', () => {
  vi.useFakeTimers()
  Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } })
  const load = vi.fn(async () => {})
  preloadWhenIdle(load, 0)
  vi.runAllTimers()
  expect(load).not.toHaveBeenCalled()
})

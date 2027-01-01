// @vitest-environment jsdom
import { act, type RefObject, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  useCanvasOpening,
  useCanvasPerformance,
} from '../../../../features/canvas/lib/canvasPerformance'
import { trackEvent } from '../../../../lib/posthog'

vi.mock('../../../../lib/posthog', () => ({ trackEvent: vi.fn() }))

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let opening: RefObject<number | null> | undefined
let timing: ReturnType<typeof useCanvasPerformance> | undefined
let now = 0
const frames = new Map<number, FrameRequestCallback>()
let nextFrame = 1

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  })
}

function hide() {
  setHidden(true)
  document.dispatchEvent(new Event('visibilitychange'))
}

function flushFrames() {
  const pending = [...frames.values()]
  frames.clear()
  for (const callback of pending) callback(now)
}

function paint() {
  act(() => {
    flushFrames()
    flushFrames()
  })
}

function Flow({ active, opening: start }: { active: boolean; opening: RefObject<number | null> }) {
  timing = useCanvasPerformance(active, start, 3, 1)
  return null
}

function Harness({ active = true, flowKey = 0 }: { active?: boolean; flowKey?: number }) {
  opening = useCanvasOpening(active)
  return <Flow key={flowKey} active={active} opening={opening} />
}

function render(ui: { active?: boolean; flowKey?: number } = {}, strict = false) {
  act(() => {
    root.render(strict ? <StrictMode>{<Harness {...ui} />}</StrictMode> : <Harness {...ui} />)
  })
}

function readyEvents() {
  return vi.mocked(trackEvent).mock.calls.filter(([item]) => item.event === 'canvas_ready')
}

function interactionEvents() {
  return vi.mocked(trackEvent).mock.calls.filter(([item]) => item.event === 'canvas_interaction')
}

beforeEach(() => {
  now = 100
  nextFrame = 1
  frames.clear()
  opening = undefined
  timing = undefined
  setHidden(false)
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrame++
    frames.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id)
  })
  vi.mocked(trackEvent).mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setHidden(false)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('reports canvas_ready after two animation frames and clears the opening timestamp', () => {
  render()
  expect(opening?.current).toBe(100)
  act(() => timing?.onInit())
  expect(trackEvent).not.toHaveBeenCalled()

  now = 140
  act(() => flushFrames())
  expect(trackEvent).not.toHaveBeenCalled()

  now = 180
  act(() => flushFrames())
  expect(readyEvents()).toEqual([
    [{ event: 'canvas_ready', properties: { node_count: 3, edge_count: 1, duration_ms: 80 } }],
  ])
  expect(opening?.current).toBeNull()
})

it('does not reuse a stale opening timestamp when Flow remounts while active stays true', () => {
  render()
  act(() => timing?.onInit())
  now = 160
  paint()
  expect(readyEvents()).toHaveLength(1)

  now = 5_000
  render({ flowKey: 1 })
  act(() => timing?.onInit())
  now = 5_040
  paint()
  expect(readyEvents()).toHaveLength(1)
  expect(opening?.current).toBeNull()
})

it('still reports canvas_ready once under React StrictMode double invocation', () => {
  render({}, true)
  act(() => timing?.onInit())
  now = 160
  paint()
  expect(readyEvents()).toHaveLength(1)
  expect(opening?.current).toBeNull()
})

it('cancels pending frames and clears the opening timestamp when the tab hides', () => {
  render()
  act(() => timing?.onInit())
  expect(frames.size).toBeGreaterThan(0)

  hide()
  expect(opening?.current).toBeNull()
  expect(frames.size).toBe(0)

  now = 400
  paint()
  expect(trackEvent).not.toHaveBeenCalled()
})

it('throttles canvas_interaction per action within 5s and lets different actions through', () => {
  render()
  act(() => timing?.onInit())
  now = 160
  paint()
  vi.mocked(trackEvent).mockClear()

  now = 1_000
  act(() => timing?.measure('node_click'))
  now = 1_020
  paint()
  expect(interactionEvents()).toEqual([
    [
      {
        event: 'canvas_interaction',
        properties: { node_count: 3, edge_count: 1, duration_ms: 20, action: 'node_click' },
      },
    ],
  ])

  now = 2_000
  act(() => timing?.measure('node_click'))
  paint()
  expect(interactionEvents()).toHaveLength(1)

  act(() => timing?.measure('node_drop'))
  now = 2_020
  paint()
  expect(interactionEvents().map(([item]) => item.properties)).toEqual([
    { node_count: 3, edge_count: 1, duration_ms: 20, action: 'node_click' },
    { node_count: 3, edge_count: 1, duration_ms: 20, action: 'node_drop' },
  ])

  now = 6_000
  act(() => timing?.measure('node_click'))
  now = 6_020
  paint()
  expect(interactionEvents()).toHaveLength(3)
  expect(interactionEvents()[2]?.[0]).toEqual({
    event: 'canvas_interaction',
    properties: { node_count: 3, edge_count: 1, duration_ms: 20, action: 'node_click' },
  })
})

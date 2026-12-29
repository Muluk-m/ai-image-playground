// @vitest-environment jsdom
import { IDBFactory } from 'fake-indexeddb'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const handoffSpy = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true)
vi.mock('../../features/agent/lib/heroHandoff', () => ({
  startCanvasFromComposer: (...args: unknown[]) => handoffSpy(...args),
}))

vi.mock('../../features/agent/lib/useAgentSkills', () => ({
  useAgentSkills: () => [],
}))

const track = vi.hoisted(() => vi.fn())
vi.mock('../../lib/posthog', async (original) => ({
  ...(await original<typeof import('../../lib/posthog')>()),
  trackEvent: track,
  productAnalyticsEnabled: () => true,
}))

import InputBar from '../../components/InputBar'
import { useVideoStore } from '../../features/video/store'
import { setChannels } from '../../lib/channels/channelStore'
import type { PublicChannel } from '../../lib/channels/types'
import { useStore } from '../../store'
import * as videoGenerationModule from '../../store/videoGeneration'
import { openReferenceStack } from '../helpers/radix'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const VIDEO_CHANNELS: PublicChannel[] = [
  {
    id: 'ch-video',
    label: 'Video Channel',
    kind: 'openai-queue',
    defaults: {},
    models: [
      {
        id: 'grok-imagine-video-1.5-lite',
        label: 'Grok Imagine Video 1.5 Lite',
        media: 'video',
        capabilities: [],
      },
      {
        id: 'veo-3.1-fast-generate-preview',
        label: 'Veo 3.1 Fast',
        media: 'video',
        capabilities: [],
      },
    ],
  },
]

let host: HTMLDivElement
let root: Root
const INITIAL_SETTINGS = useStore.getState().settings

function mount(node: ReactNode): void {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(node))
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  handoffSpy.mockClear()
  setChannels(VIDEO_CHANNELS)
  useVideoStore.setState({
    draft: {
      model: 'grok-imagine-video-1.5-lite',
      duration: 5,
      aspectRatio: '16:9',
      resolution: '720p',
    },
  })
  useStore.setState({
    prompt: '一个小马过河的故事',
    inputImages: [],
    createTarget: 'video',
    settings: INITIAL_SETTINGS,
  })
  mount(<InputBar inline />)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  setChannels([])
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Home InputBar direct video submission', () => {
  it('submits video directly on home without jumping to canvas or calling agent handoff', async () => {
    const submitVideoSpy = vi
      .spyOn(videoGenerationModule, 'submitVideoTask')
      .mockResolvedValue(undefined)

    const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="生成"]')
    expect(sendBtn).toBeTruthy()
    expect(sendBtn?.disabled).toBe(false)

    await act(async () => {
      sendBtn?.click()
    })

    expect(submitVideoSpy).toHaveBeenCalledTimes(1)
    expect(handoffSpy).not.toHaveBeenCalled()
  })

  it('swaps first and last frames when swap button is clicked', () => {
    act(() => {
      useStore.setState({
        inputImages: [
          { id: 'img-first', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
          { id: 'img-last', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
        ],
      })
    })
    openReferenceStack(host)
    const swapBtn = host.querySelector<HTMLButtonElement>('button[aria-label="对调首尾帧"]')
    expect(swapBtn).toBeTruthy()
    act(() => {
      swapBtn?.click()
    })
    expect(useStore.getState().inputImages.map((img) => img.id)).toEqual(['img-last', 'img-first'])
  })

  it('blocks submission when 2 frames are attached to a video model that does not support last frame', () => {
    act(() => {
      useVideoStore.setState({
        draft: {
          model: 'veo-3.1-fast-generate-preview',
          duration: 6,
          aspectRatio: '16:9',
          resolution: '720p',
        },
      })
      useStore.setState({
        inputImages: [
          { id: 'img-1', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
          { id: 'img-2', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
        ],
      })
    })

    const alert = host.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('尾帧')
    const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="生成"]')
    expect(sendBtn?.disabled).toBe(true)
  })

  it('still hands off to canvas when createTarget is canvas', async () => {
    act(() => {
      useStore.setState({ createTarget: 'canvas' })
    })

    const startBtn = host.querySelector<HTMLButtonElement>('button[aria-label="开始创作"]')
    expect(startBtn).toBeTruthy()

    await act(async () => {
      startBtn?.click()
    })

    expect(handoffSpy).toHaveBeenCalledTimes(1)
  })

  it('catches submitVideoTask rejection and shows an error toast instead of leaving unhandled rejection', async () => {
    vi.spyOn(videoGenerationModule, 'submitVideoTask').mockRejectedValue(new Error('network down'))
    useStore.setState({ toast: null })

    const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="生成"]')
    expect(sendBtn).toBeTruthy()

    await act(async () => {
      sendBtn?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(useStore.getState().toast).toMatchObject({
      message: '视频提交失败，请重试',
      type: 'error',
    })
  })

  it('reports why the server refused a video', async () => {
    track.mockClear()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'model_unavailable' }, { status: 400 })),
    )
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="生成"]')?.click()
    })
    await vi.waitFor(() =>
      expect(track).toHaveBeenCalledWith({
        event: 'generation_unacknowledged',
        properties: expect.objectContaining({
          surface: 'video',
          reason_code: 'model_unavailable',
        }),
      }),
    )
  })
})

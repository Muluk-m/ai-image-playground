// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { act } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from '../App'
import type { CanvasProject } from '../features/canvas/lib/projectRepository'
import { projectRouteSegment } from '../features/canvas/lib/projectRoute'
import { useCanvasProjectStore } from '../features/canvas/projectStore'
import { type AppMode, useStore } from '../store'

const canvasUnmounted = vi.hoisted(() => vi.fn())

vi.mock('../components/Sidebar', async () => {
  const { useStore } = await import('../store')
  return { default: () => <nav data-active={useStore((state) => state.appMode)} /> }
})
vi.mock('../components/GenerationHistory', () => ({ default: () => <p data-page="image" /> }))
vi.mock('../features/inspiration/components/ExplorePage', () => ({
  default: () => <p data-page="explore" />,
}))
vi.mock('../features/library/components/LibraryPage', () => ({
  default: () => <p data-page="library" />,
}))
vi.mock('../features/toolbox/components/ToolboxPage', () => ({
  default: () => <p data-page="tools" />,
}))
vi.mock('../features/canvas/components/CanvasMode', async () => {
  const { useLayoutEffect } = await import('react')
  return {
    default: function CanvasMode() {
      useLayoutEffect(() => () => canvasUnmounted(), [])
      return <p data-page="canvas" />
    },
  }
})
vi.mock('../components/ConfirmDialog', () => ({ default: () => null }))
vi.mock('../components/Header', () => ({ default: () => null }))
vi.mock('../components/ImageContextMenu', () => ({ default: () => null }))
vi.mock('../components/InputBar', () => ({ default: () => null }))
vi.mock('../components/PwaInstallPrompt', () => ({ default: () => null }))
vi.mock('../components/TaskBulkActions', () => ({ default: () => null }))
vi.mock('../components/Toast', () => ({ default: () => null }))
vi.mock('../components/UpdateBanner', () => ({ default: () => null }))
vi.mock('../features/agent/components/AgentJobDoneNotice', () => ({ default: () => null }))
vi.mock('../features/announcements/AnnouncementHost', () => ({ AnnouncementHost: () => null }))
vi.mock('../features/inspiration/components/HomeInspirationSection', () => ({
  default: () => null,
}))
vi.mock('../features/inspiration/components/InspirationChips', () => ({ default: () => null }))

const PROJECT: CanvasProject = {
  id: 'p1',
  name: '测试画布',
  customName: true,
  conversationId: null,
  sceneKey: 'scene-p1',
  createdAt: 1,
  updatedAt: 1,
  hasContent: true,
  kind: 'image',
}

let host: HTMLDivElement
let root: Root

const page = () => host.querySelector<HTMLElement>('[data-page]')?.dataset.page
const activeEntry = () => host.querySelector('nav')?.dataset.active

/** 一次点击：同步更新在返回前提交，推迟的渲染留到之后。 */
function click(mode: AppMode) {
  flushSync(() => useStore.getState().setAppMode(mode))
}

beforeEach(async () => {
  history.replaceState(null, '', '/image')
  useStore.setState({ appMode: 'image', sidebarExpanded: null })
  useCanvasProjectStore.setState({ projects: [PROJECT], activeId: PROJECT.id, loaded: true })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  await act(async () => root.render(<App />))
  globalThis.IS_REACT_ACT_ENVIRONMENT = false
  // 先各打开一次，让懒加载分片就位。画布排最前：刚离开画布的那次点击也走同步。
  for (const mode of ['canvas', 'explore', 'library', 'tools', 'image'] as const) {
    click(mode)
    await vi.waitFor(() => expect(page()).toBe(mode))
  }
  canvasUnmounted.mockClear()
})

afterEach(() => {
  flushSync(() => root.unmount())
  host.remove()
  history.replaceState(null, '', '/')
  useStore.setState({ appMode: 'canvas', sidebarExpanded: null })
  useCanvasProjectStore.setState({ projects: [], activeId: null, loaded: false })
})

it('切页时侧栏先响应，页面随后跟上并与地址一致', async () => {
  click('explore')
  expect(activeEntry()).toBe('explore')
  expect(page()).toBe('image')

  await vi.waitFor(() => expect(page()).toBe('explore'))
  expect(location.pathname).toBe('/explore')
})

it('快速连续切页只停在最后一次选择的页面', async () => {
  click('explore')
  click('library')
  click('tools')
  expect(activeEntry()).toBe('tools')

  await vi.waitFor(() => expect(page()).toBe('tools'))
  expect(location.pathname).toBe('/tools')
  expect(host.querySelectorAll('[data-page]')).toHaveLength(1)
})

it('进出画布在点击当下完成，画布的卸载收尾不被推迟', () => {
  click('canvas')
  expect(page()).toBe('canvas')
  expect(location.pathname).toBe(`/p/${projectRouteSegment(PROJECT.id)}`)

  click('image')
  expect(canvasUnmounted).toHaveBeenCalledOnce()
  expect(page()).toBe('image')
  expect(location.pathname).toBe('/image')
})

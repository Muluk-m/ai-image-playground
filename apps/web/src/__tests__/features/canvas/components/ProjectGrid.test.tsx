// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useAgentStore } from '../../../../features/agent/store'
import ProjectGrid from '../../../../features/canvas/components/ProjectGrid'
import {
  type CanvasProject,
  UNTITLED_PROJECT,
} from '../../../../features/canvas/lib/projectRepository'
import { useCanvasProjectStore } from '../../../../features/canvas/projectStore'
import { useStore } from '../../../../store'

const untitled = (id: string, experience: 'chat' | 'canvas'): CanvasProject => ({
  id,
  name: UNTITLED_PROJECT,
  experience,
  createdAt: 1,
  updatedAt: 1,
  kind: 'image',
  customName: false,
  conversationId: null,
  sceneKey: `scene-${id}`,
  hasContent: true,
})

it('names untitled cards by their entry, like the sidebar and project switcher', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  useCanvasProjectStore.setState({
    projects: [untitled('chat', 'chat'), untitled('canvas', 'canvas')],
    activeId: null,
    cloudCatalog: {},
    cloudLoading: false,
    cloudError: null,
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(<ProjectGrid recent />))
    const titles = [...host.querySelectorAll('[aria-label^="打开项目"]')].map((card) =>
      card.getAttribute('aria-label'),
    )
    expect(titles.some((title) => title?.includes('未命名对话'))).toBe(true)
    expect(titles.some((title) => title?.includes('未命名画布'))).toBe(true)
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})

it('filters the full grid by chat or canvas and labels each card with its type', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  useCanvasProjectStore.setState({
    projects: [untitled('chat', 'chat'), untitled('canvas', 'canvas')],
    activeId: null,
    cloudCatalog: {},
    cloudLoading: false,
    cloudError: null,
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const cards = () =>
    [...host.querySelectorAll('[aria-label^="打开项目"]')].map((card) =>
      card.getAttribute('aria-label'),
    )
  try {
    await act(async () => root.render(<ProjectGrid />))
    expect(cards()).toHaveLength(2)
    const chatFilter = [...host.querySelectorAll('button')].find((button) =>
      button.textContent?.startsWith('对话'),
    ) as HTMLButtonElement
    await act(async () => chatFilter.click())
    expect(chatFilter.getAttribute('aria-pressed')).toBe('true')
    expect(cards()).toEqual([expect.stringContaining('未命名对话 · 对话')])
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})

it('offers to duplicate a live cloud project and skips a local one', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const cloud: CanvasProject = {
    ...untitled('cloud', 'canvas'),
    name: '窗台',
    customName: true,
    cloud: { revision: 2 },
  }
  const local: CanvasProject = { ...untitled('local', 'canvas'), name: '本机', customName: true }
  useCanvasProjectStore.setState({
    projects: [cloud, local],
    activeId: null,
    cloudCatalog: {},
    cloudLoading: false,
    cloudError: null,
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const openMenu = async (name: string) => {
    const trigger = document.querySelector(
      `button[aria-label="项目 ${name} 的更多操作"]`,
    ) as HTMLButtonElement
    await act(async () => trigger.click())
  }
  const duplicateShown = () =>
    [...document.querySelectorAll('button')].some((button) =>
      button.textContent?.includes('复制项目'),
    )
  try {
    await act(async () => root.render(<ProjectGrid />))
    await openMenu('窗台')
    expect(duplicateShown()).toBe(true)
    await openMenu('本机')
    expect(duplicateShown()).toBe(false)
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})

it('读取项目列表时只在按钮上显示加载，卡片不跟着一起转圈（资产页反馈）', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  useCanvasProjectStore.setState({
    projects: [untitled('chat', 'chat'), untitled('canvas', 'canvas')],
    activeId: null,
    cloudCatalog: {},
    cloudLoading: true,
    cloudError: null,
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(<ProjectGrid recent />))
    expect(host.querySelectorAll('[aria-label^="打开项目"]')).toHaveLength(2)
    expect(host.querySelector('[role=status] .animate-spin')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    useCanvasProjectStore.setState({ cloudLoading: false })
  }
})

it('只有点「刷新项目」才重取失败封面，后台同步不动已显示的封面', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  useCanvasProjectStore.setState({
    projects: [untitled('chat', 'chat')],
    activeId: null,
    cloudCatalog: {},
    cloudLoading: false,
    cloudError: null,
    coverRetryRound: 0,
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(<ProjectGrid />))
    await act(async () => useCanvasProjectStore.getState().refreshCloud())
    expect(useCanvasProjectStore.getState().coverRetryRound).toBe(0)
    const refresh = [...host.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('刷新项目'),
    ) as HTMLButtonElement | undefined
    if (refresh) {
      await act(async () => refresh.click())
      expect(useCanvasProjectStore.getState().coverRetryRound).toBe(1)
    }
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})

it('支持多选、全选当前与单次确认批量删除，并在接近上限时展示用量标记', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const p1: CanvasProject = {
    ...untitled('p1', 'chat'),
    name: '项目一',
    customName: true,
    cloud: { revision: 1 },
  }
  const p2: CanvasProject = {
    ...untitled('p2', 'canvas'),
    name: '项目二',
    customName: true,
    cloud: { revision: 1 },
  }
  useCanvasProjectStore.setState({
    projects: [p1, p2],
    activeId: null,
    cloudCatalog: {},
    cloudLoading: false,
    cloudError: null,
    cloudTotals: { all: 9, chat: 4, limit: 10 },
  })
  const deleteProjectsSpy = vi
    .spyOn(useAgentStore.getState(), 'deleteProjects')
    .mockResolvedValue({ deletedIds: ['p1', 'p2'], busyIds: [], failedIds: [] })
  const confirmSpy = vi.spyOn(useStore.getState(), 'setConfirmDialog')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(<ProjectGrid />))
    expect(host.textContent).toContain('9 / 10')

    const manage = [...host.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('批量管理'),
    ) as HTMLButtonElement
    await act(async () => manage.click())

    const selectAll = [...host.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('全选当前'),
    ) as HTMLButtonElement
    await act(async () => selectAll.click())
    expect(host.textContent).toContain('已选 2 项')

    const delBtn = [...host.querySelectorAll('[role="toolbar"] button')].find((button) =>
      button.textContent?.includes('删除'),
    ) as HTMLButtonElement
    await act(async () => delBtn.click())
    expect(confirmSpy).toHaveBeenCalledOnce()
    const dialog = confirmSpy.mock.calls[0]?.[0]
    expect(dialog?.message).toContain('2')
    await act(async () => {
      dialog?.action()
    })
    expect(deleteProjectsSpy).toHaveBeenCalledWith(['p1', 'p2'])
  } finally {
    await act(async () => root.unmount())
    host.remove()
    deleteProjectsSpy.mockRestore()
    confirmSpy.mockRestore()
    useCanvasProjectStore.setState({ cloudTotals: null })
  }
})

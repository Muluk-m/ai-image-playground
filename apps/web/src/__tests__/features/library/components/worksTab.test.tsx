// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { markHistoryReady } from '../../../../lib/historyReady'
import type { WorksSnapshot } from '../../../../lib/works'

const cloud = vi.hoisted(() => ({
  loading: false,
  failed: false,
  hasMore: true,
  snapshot: null as WorksSnapshot | null,
  loadMore: vi.fn(),
  reload: vi.fn(),
}))
const preview = vi.hoisted(() => ({ url: null as string | null, loading: false }))
vi.mock('../../../../hooks/useCloudGenerations', () => ({ useCloudGenerations: () => cloud }))
const auth = vi.hoisted(() => ({ user: null as { id: string } | null }))
const retention = vi.hoisted(() => ({
  value: undefined as { days: number; startsAt: number } | undefined,
}))
const removeMatchingWorks = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../../../../auth/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('../../../../lib/clientCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/clientCapabilities')>()),
  isClientCapabilityEnabled: () => true,
  getGenerationRetention: () => retention.value,
}))
vi.mock('../../../../store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../store')>()),
  removeMatchingWorks,
}))
vi.mock('../../../../hooks/useImagePreview', () => ({
  useImagePreviewState: (id?: string) => ({
    preview: id && preview.url ? { url: preview.url } : null,
    loading: preview.loading,
  }),
}))

import WorksTab from '../../../../features/library/components/WorksTab'
import { useStore } from '../../../../store'
import { DEFAULT_PARAMS, type TaskRecord } from '../../../../types'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const TOTAL = 1000
const SIZES = ['1024x1024', '1024x1536', '1536x1024', '1024x1792']
// 视口 1440×900：五列。
const WIDTH = 1200

function task(index: number): TaskRecord {
  return {
    id: `task-${index}`,
    prompt: `p${index}`,
    params: { ...DEFAULT_PARAMS, size: SIZES[index % SIZES.length]! },
    inputImageIds: [],
    outputImages: [`out-${index}`],
    status: 'done',
    error: null,
    createdAt: TOTAL - index,
    finishedAt: TOTAL - index,
    elapsed: 1,
  }
}

let host: HTMLDivElement
let root: Root
let observers: { callback: IntersectionObserverCallback; nodes: Element[] }[]

beforeEach(() => {
  preview.url = null
  auth.user = null
  cloud.snapshot = null
  retention.value = undefined
  removeMatchingWorks.mockClear()
  markHistoryReady()
  cloud.loadMore.mockReset()
  cloud.hasMore = true
  cloud.loading = false
  observers = []
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  )
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      nodes: Element[] = []
      constructor(callback: IntersectionObserverCallback) {
        observers.push({ callback, nodes: this.nodes })
      }
      observe(node: Element) {
        this.nodes.push(node)
      }
      disconnect() {
        this.nodes.length = 0
      }
    },
  )
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: WIDTH })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })
  Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 0 })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(WIDTH)
  // 网格贴在页面顶上：滚下去它的 top 就是负的滚动距离。
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () =>
      ({
        top: -window.scrollY,
        left: 0,
        width: WIDTH,
        height: 0,
        right: WIDTH,
        bottom: -window.scrollY,
        x: 0,
        y: -window.scrollY,
      }) as DOMRect,
  )
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  useStore.setState({
    tasks: Array.from({ length: TOTAL }, (_, index) => task(index)),
    platformGenerations: [],
    selectedTaskIds: [],
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  preview.loading = false
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const cards = () => [...host.querySelectorAll<HTMLElement>('[data-testid="work-card"]')]
const box = (card: HTMLElement) => {
  const top = Number(/translateY\((-?[\d.]+)px\)/.exec(card.style.transform)?.[1])
  return {
    left: Number.parseFloat(card.style.left),
    top,
    bottom: top + Number.parseFloat(card.style.height),
  }
}

it('一千张作品只挂视口附近的卡，按时间倒序从第一张开始', async () => {
  await act(async () => root.render(<WorksTab search="" />))
  const mounted = cards()
  expect(mounted.length).toBeGreaterThan(10)
  expect(mounted.length).toBeLessThanOrEqual(80)
  expect(mounted[0]?.dataset.taskId).toBe('task-0')
  expect(host.querySelector('[data-task-id="task-999"]')).toBeNull()
})

it('瀑布流：五列，每张卡进当前最矮的一列，同列之间不重叠', async () => {
  await act(async () => root.render(<WorksTab search="" />))
  const boxes = cards().map(box)
  const lanes = new Map<number, typeof boxes>()
  for (const one of boxes) lanes.set(one.left, [...(lanes.get(one.left) ?? []), one])
  expect(lanes.size).toBe(5)
  for (const lane of lanes.values()) {
    const sorted = [...lane].sort((a, b) => a.top - b.top)
    for (let index = 1; index < sorted.length; index += 1) {
      expect(sorted[index]!.top).toBeGreaterThanOrEqual(sorted[index - 1]!.bottom)
    }
  }
  // 第六张不在第一列下面，而在头五张里最矮那张的下面。
  const firstRow = boxes.slice(0, 5)
  const shortest = firstRow.reduce((low, one) => (one.bottom < low.bottom ? one : low))
  expect(boxes[5]!.left).toBe(shortest.left)
})

it('框选按布局算：没挂载的卡也能选中，滚过去仍是选中状态', async () => {
  await act(async () => root.render(<WorksTab search="" />))
  const mounted = new Set(cards().map((card) => card.dataset.taskId))
  const surface = host.querySelector<HTMLElement>('[data-drag-select-surface]')!
  await act(async () => {
    surface.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 1, clientY: 1 }),
    )
    document.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: WIDTH - 1, clientY: 4000 }),
    )
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  const selected = useStore.getState().selectedTaskIds
  const offscreen = selected.filter((id) => !mounted.has(id))
  expect(offscreen.length).toBeGreaterThan(0)
  expect(selected).not.toContain('task-999')

  const target = offscreen[offscreen.length - 1]!
  await act(async () => {
    window.scrollY = 3200
    window.dispatchEvent(new Event('scroll'))
  })
  const card = host.querySelector<HTMLElement>(`[data-task-id="${target}"]`)
  expect(card).not.toBeNull()
  expect(card?.getAttribute('aria-pressed')).toBe('true')
})

it('滚到离底部 240px 内读下一页，读的时候不重复触发', async () => {
  await act(async () => root.render(<WorksTab search="" />))
  const sentinel = observers.find((one) => one.nodes.length > 0)
  expect(sentinel).toBeDefined()
  await act(async () => {
    sentinel!.callback(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    )
  })
  expect(cloud.loadMore).toHaveBeenCalledTimes(1)

  cloud.loading = true
  observers = []
  await act(async () => root.render(<WorksTab search=" " />))
  expect(observers.some((one) => one.nodes.length > 0)).toBe(false)
})

it('画布作品带画布标签，筛选后只留下这一张', async () => {
  const canvasTask = { ...task(0), id: 'canvas-work', prompt: '留在画布' }
  const studioTask = { ...task(1), id: 'studio-work', prompt: '快速一张' }
  useStore.setState({
    tasks: [canvasTask, studioTask],
    platformGenerations: [
      {
        id: 'canvas-work',
        record: { source: { kind: 'canvas' }, status: 'queued' },
        fetchedAt: 1,
      },
    ] as never,
  })
  await act(async () => root.render(<WorksTab search="" />))
  expect(host.querySelector('[data-task-id="canvas-work"]')?.textContent).toContain('画布')
  expect(host.querySelector('[data-task-id="studio-work"]')?.textContent ?? '').not.toContain(
    '画布',
  )
  const canvasTab = [...host.querySelectorAll<HTMLElement>('[role="tab"], button')].find((one) =>
    /^画布/.test(one.textContent ?? ''),
  )
  expect(canvasTab).toBeDefined()
  await act(async () => canvasTab!.click())
  expect(cards().map((card) => card.dataset.taskId)).toEqual(['canvas-work'])
})

it('筛选「对话产出」时只数服务端记录，本机任务不进来', async () => {
  await act(async () => root.render(<WorksTab search="" />))
  const agentTab = [...host.querySelectorAll<HTMLElement>('[role="tab"], button')].find((one) =>
    /^(对话产出|Chat|Agent)/.test(one.textContent ?? ''),
  )
  expect(agentTab).toBeDefined()
  await act(async () => agentTab!.click())
  expect(cards()).toHaveLength(0)
})

it('图还没加载时卡片是骨架，失败卡仍是原来的错误图标', async () => {
  preview.url = 'blob:cup'
  useStore.setState({
    tasks: [task(0), { ...task(1), id: 'failed-work', status: 'error', outputImages: [] }],
    platformGenerations: [],
  })
  await act(async () => root.render(<WorksTab search="" />))
  const done = host.querySelector<HTMLElement>('[data-task-id="task-0"]')
  expect(done?.querySelector('[data-testid="work-tile-skeleton"]')).not.toBeNull()
  const image = done?.querySelector('img')
  expect(image?.className).toContain('opacity-0')
  await act(async () => {
    image?.dispatchEvent(new Event('load'))
  })
  expect(done?.querySelector('[data-testid="work-tile-skeleton"]')).toBeNull()
  expect(image?.className).not.toContain('opacity-0')
  const failed = host.querySelector('[data-task-id="failed-work"]')
  expect(failed?.querySelector('[data-testid="work-tile-skeleton"]')).toBeNull()
  expect(failed?.querySelector('img')).toBeNull()
})

it('预览还在取时画骨架，取不到才画占位图标', async () => {
  useStore.setState({ tasks: [task(0)] })
  preview.loading = true
  await act(async () => root.render(<WorksTab search="" />))
  expect(cards()[0]?.querySelector('[data-testid="work-tile-skeleton"]')).not.toBeNull()
  preview.loading = false
  await act(async () => useStore.setState({ tasks: [{ ...task(0) }] }))
  expect(cards()[0]?.querySelector('[data-testid="work-tile-skeleton"]')).toBeNull()
})

it('到期删除开始前预告日期，开始后只写保留天数；没启用不提示', async () => {
  auth.user = { id: 'user-1' }
  const text = async (value: typeof retention.value) => {
    retention.value = value
    await act(async () => root.render(<WorksTab key={String(value?.startsAt)} search="" />))
    return host.textContent ?? ''
  }
  expect(await text(undefined)).not.toContain('自动删除')
  expect(await text({ days: 30, startsAt: Date.now() + 40 * 86_400_000 })).toMatch(
    /年.*日起，图片保留 30 天后自动删除，收藏的除外/,
  )
  expect(await text({ days: 30, startsAt: 1 })).not.toContain('日起')
  expect(host.textContent).toContain('图片保留 30 天后自动删除，收藏的除外')
})

it('键盘：卡片自身回车打开详情，卡里按钮的回车留给按钮自己', async () => {
  useStore.setState({ detailTaskId: null })
  await act(async () => root.render(<WorksTab search="" />))
  const card = cards()[0]!
  const button = card.querySelector('button')!
  const fromButton = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  act(() => {
    button.dispatchEvent(fromButton)
  })
  expect(fromButton.defaultPrevented).toBe(false)
  expect(useStore.getState().detailTaskId).toBeNull()
  act(() => {
    card.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    )
  })
  expect(useStore.getState().detailTaskId).toBe('task-0')
})

const button = (name: RegExp) =>
  [...host.querySelectorAll('button')].find((one) =>
    name.test(one.getAttribute('aria-label') ?? one.textContent ?? ''),
  )

it('云端总数没回来时页签不写数字，不拿已加载的条数顶替', async () => {
  auth.user = { id: 'u' }
  await act(async () => root.render(<WorksTab search="" />))
  expect(button(/^全部$/)).toBeDefined()

  cloud.snapshot = {
    totals: { all: 2500, studio: 2500, agent: 0, canvas: 0 },
    known: new Map(),
    at: 0,
  }
  useStore.setState({ tasks: [] })
  await act(async () => root.render(<WorksTab search=" " />))
  expect(button(/^全部 2500$/)).toBeDefined()
  await act(async () => root.render(<WorksTab search="p1" />))
  expect(button(/^全部$/)).toBeDefined()
})

it('点「选择」后，顶部原位就能全选、删除和取消', async () => {
  auth.user = { id: 'user-1' }
  cloud.hasMore = false
  await act(async () => root.render(<WorksTab search="" />))
  const toolbar = () => host.querySelector('[data-testid="works-toolbar"]')!
  const labels = () => [...toolbar().querySelectorAll('button')].map((one) => one.textContent)
  const press = (label: string) =>
    act(async () =>
      [...toolbar().querySelectorAll('button')].find((one) => one.textContent === label)!.click(),
    )
  expect(labels()).toEqual(['选择'])
  await press('选择')
  expect(labels()).toEqual([`全选 ${TOTAL} 条`, '删除', '取消'])
  await press(`全选 ${TOTAL} 条`)
  expect(useStore.getState().selectedTaskIds).toHaveLength(TOTAL)
  await press('删除')
  expect(useStore.getState().confirmDialog?.message).toContain(String(TOTAL))
  await press('取消')
  expect(labels()).toEqual(['选择'])
  expect(useStore.getState().selectedTaskIds).toEqual([])
  useStore.setState({ confirmDialog: null })
})

it('选择模式：点卡片切换选中，全选作用于全部云端作品，改动选中就退回逐条', async () => {
  auth.user = { id: 'u' }
  const works = [0, 1, 2].map((index) => ({ ...task(index), bffRequestId: `server-${index}` }))
  cloud.snapshot = {
    totals: { all: 2500, studio: 2500, agent: 0, canvas: 0 },
    known: new Map(),
    at: TOTAL,
  }
  useStore.setState({
    tasks: works,
    platformGenerations: [
      {
        id: 'server-0',
        record: {
          source: { kind: 'studio' },
          status: 'completed',
          createdAt: 777,
          parameters: {},
          cover: null,
          inputs: [],
          mask: null,
          prompt: 'p0',
          actualParameters: {},
        },
        fetchedAt: 1,
      },
    ] as never,
    detailTaskId: null,
    confirmDialog: null,
  })
  await act(async () => root.render(<WorksTab search="" />))
  await act(async () => button(/^选择$/)!.click())
  await act(async () => cards()[0]!.click())
  expect(useStore.getState().detailTaskId).toBeNull()
  expect(useStore.getState().selectedTaskIds).toEqual(['task-0'])

  await act(async () => button(/^全选 2500 条$/)!.click())
  await act(async () => cards()[0]!.click())
  expect(button(/^全选 2500 条$/)).toBeDefined()

  await act(async () => button(/^全选 2500 条$/)!.click())
  await act(async () => button(/^删除选中$/)!.click())
  const dialog = useStore.getState().confirmDialog
  expect(dialog?.message).toContain('2500')
  await act(async () => {
    await dialog?.action?.()
  })
  expect(removeMatchingWorks).toHaveBeenCalledWith({ until: 777 }, ['task-0', 'task-1', 'task-2'])
  expect(useStore.getState().selectedTaskIds).toEqual([])
  expect(cloud.reload).toHaveBeenCalled()
  expect(button(/^选择$/)).toBeDefined()
})

it('全选删除失败时保留选中，不重载列表', async () => {
  auth.user = { id: 'u' }
  const works = [0, 1, 2].map((index) => ({ ...task(index), bffRequestId: `server-${index}` }))
  cloud.snapshot = {
    totals: { all: 2500, studio: 2500, agent: 0, canvas: 0 },
    known: new Map(),
    at: TOTAL,
  }
  cloud.reload.mockClear()
  removeMatchingWorks.mockResolvedValueOnce(false)
  useStore.setState({
    tasks: works,
    platformGenerations: [
      {
        id: 'server-0',
        record: {
          source: { kind: 'studio' },
          status: 'completed',
          createdAt: 777,
          parameters: {},
          cover: null,
          inputs: [],
          mask: null,
          prompt: 'p0',
          actualParameters: {},
        },
        fetchedAt: 1,
      },
    ] as never,
    selectedTaskIds: [],
    confirmDialog: null,
  })
  await act(async () => root.render(<WorksTab search="" />))
  await act(async () => button(/^选择$/)!.click())
  await act(async () => button(/^全选 2500 条$/)!.click())
  await act(async () => button(/^删除选中$/)!.click())
  const dialog = useStore.getState().confirmDialog
  await act(async () => {
    await dialog?.action?.()
  })
  expect(removeMatchingWorks).toHaveBeenCalled()
  expect(useStore.getState().selectedTaskIds.length).toBeGreaterThan(0)
  expect(cloud.reload).not.toHaveBeenCalled()
  expect(button(/^取消全选$/)).toBeDefined()
  expect(button(/^选择$/)).toBeUndefined()
  useStore.setState({ confirmDialog: null })
})

it('选择模式切到空筛选或全是生成中时，不出现可点的「全选 0 条」', async () => {
  auth.user = { id: 'u' }
  cloud.snapshot = {
    totals: { all: 2500, studio: 2500, agent: 0, canvas: 0 },
    known: new Map(),
    at: TOTAL,
  }
  useStore.setState({
    tasks: [0, 1, 2].map((index) => ({ ...task(index), bffRequestId: `server-${index}` })),
    platformGenerations: [
      {
        id: 'server-0',
        record: {
          source: { kind: 'studio' },
          status: 'completed',
          createdAt: 777,
          parameters: {},
          cover: null,
          inputs: [],
          mask: null,
          prompt: 'p0',
          actualParameters: {},
        },
        fetchedAt: 1,
      },
    ] as never,
    selectedTaskIds: [],
  })
  await act(async () => root.render(<WorksTab search="" />))
  await act(async () => button(/^选择$/)!.click())
  expect(button(/^全选 2500 条$/)).toBeDefined()

  const canvasTab = [...host.querySelectorAll<HTMLElement>('[role="tab"], button')].find((one) =>
    /^画布/.test(one.textContent ?? ''),
  )
  expect(canvasTab).toBeDefined()
  await act(async () => canvasTab!.click())
  expect(button(/全选 0 条/)).toBeUndefined()
  expect(host.textContent).not.toContain('全选 0 条')
})

it('可见作品全在生成中时，选择模式不出现「全选 0 条」', async () => {
  auth.user = { id: 'u' }
  cloud.hasMore = false
  cloud.snapshot = {
    totals: { all: 2, studio: 2, agent: 0, canvas: 0 },
    known: new Map(),
    at: TOTAL,
  }
  useStore.setState({
    tasks: [0, 1].map((index) => ({
      ...task(index),
      status: 'running' as const,
      outputImages: [],
    })),
    selectedTaskIds: [],
  })
  await act(async () => root.render(<WorksTab key="running" search="" />))
  await act(async () => button(/^选择$/)!.click())
  expect(button(/全选 0 条/)).toBeUndefined()
  expect(host.textContent).not.toContain('全选 0 条')
  expect(button(/^删除$/)).toBeDefined()
})

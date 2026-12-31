// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import type { CloudProjectSummary } from '@image-playground/shared'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { projectRepository } from '../../../features/canvas/lib/projectRepository'
import { useCanvasProjectStore } from '../../../features/canvas/projectStore'
import { setClientStorageScope } from '../../../lib/authScope'

const listCloudProjects = vi.hoisted(() => vi.fn())
vi.mock('../../../features/canvas/lib/projectClient', () => ({
  cloudProjectsEnabled: () => true,
  listCloudProjects,
  getCloudProject: vi.fn(),
  restoreDeletedCloudProject: vi.fn(),
  ensureCloudProjectConversation: vi.fn(),
  PROJECT_REQUEST_TIMEOUT_MS: 30000,
  ProjectRequestError: class ProjectRequestError extends Error {},
}))

function summary(index: number): CloudProjectSummary {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    name: `p${index}`,
    revision: 1,
    createdAt: 1,
    updatedAt: 10_000 - index,
    elementCount: 1,
    coverMediaId: null,
    experience: 'canvas',
  }
}

beforeEach(() => {
  setClientStorageScope(crypto.randomUUID())
  useCanvasProjectStore.setState({
    projects: [],
    cloudCatalog: {},
    cloudCursor: null,
    cloudTotals: null,
    cloudLoading: false,
    cloudError: null,
  })
})

afterEach(() => {
  listCloudProjects.mockReset()
  setClientStorageScope(null)
})

it('第一页是最近更新的 30 个，总数用服务端的；往下翻接着游标读，不重复', async () => {
  const first = Array.from({ length: 30 }, (_, index) => summary(index))
  const second = Array.from({ length: 30 }, (_, index) => summary(index + 30))
  listCloudProjects
    .mockResolvedValueOnce({
      projects: first,
      nextCursor: 'c1',
      totals: { all: 75, chat: 0 },
      deletedIds: [],
      deletedThrough: 5000,
    })
    .mockResolvedValueOnce({ projects: second, nextCursor: 'c2' })

  await useCanvasProjectStore.getState().refreshCloud()
  expect(listCloudProjects).toHaveBeenLastCalledWith({ deletedSince: undefined })
  expect(useCanvasProjectStore.getState().cloudTotals).toEqual({ all: 75, chat: 0 })
  expect(useCanvasProjectStore.getState().cloudCursor).toBe('c1')

  await useCanvasProjectStore.getState().refreshCloud(true)
  expect(listCloudProjects).toHaveBeenLastCalledWith({ cursor: 'c1' })
  const ids = Object.keys(useCanvasProjectStore.getState().cloudCatalog)
  expect(ids).toHaveLength(60)
  expect(new Set(ids).size).toBe(60)
  // 翻页不带总数，沿用第一页的。
  expect(useCanvasProjectStore.getState().cloudTotals).toEqual({ all: 75, chat: 0 })
})

it('一次刷新只发布完整的一页，列表不会逐行跳动', async () => {
  const page = Array.from({ length: 30 }, (_, index) => summary(index))
  listCloudProjects.mockResolvedValueOnce({ projects: page, nextCursor: null })
  const lengths: number[] = []
  const unsubscribe = useCanvasProjectStore.subscribe((state, previous) => {
    if (state.projects !== previous.projects) lengths.push(state.projects.length)
  })
  try {
    await useCanvasProjectStore.getState().refreshCloud()
    expect(lengths).toEqual([30])
    expect(useCanvasProjectStore.getState().projects.map((item) => item.id)).toEqual(
      page.map((item) => item.id),
    )
  } finally {
    unsubscribe()
  }
})

it('导入同页其他项目期间的本地改名不会被旧摘要覆盖', async () => {
  const page = [summary(1), summary(2)]
  listCloudProjects.mockResolvedValueOnce({ projects: page, nextCursor: null })
  const original = projectRepository.importCloud.bind(projectRepository)
  const first = await original(page[0]!)
  useCanvasProjectStore.setState({ projects: [first] })
  const spy = vi.spyOn(projectRepository, 'importCloud').mockImplementation(async (item) => {
    if (item.id === page[1]!.id) {
      useCanvasProjectStore.getState().updateListed({ ...first, name: '本地新名称' })
    }
    return original(item)
  })
  try {
    await useCanvasProjectStore.getState().refreshCloud()
    expect(useCanvasProjectStore.getState().projects.map((item) => item.name)).toEqual([
      '本地新名称',
      'p2',
    ])
  } finally {
    spy.mockRestore()
  }
})
it('下次刷新第一页只要上次之后删掉的 id；翻到底就不再请求', async () => {
  listCloudProjects.mockResolvedValue({
    projects: [summary(0)],
    nextCursor: null,
    totals: { all: 1, chat: 0 },
    deletedIds: [],
    deletedThrough: 5000,
  })

  await useCanvasProjectStore.getState().refreshCloud()
  await useCanvasProjectStore.getState().refreshCloud(true)
  expect(listCloudProjects).toHaveBeenCalledTimes(1)

  await useCanvasProjectStore.getState().refreshCloud()
  expect(listCloudProjects).toHaveBeenLastCalledWith({ deletedSince: 5000 })
})

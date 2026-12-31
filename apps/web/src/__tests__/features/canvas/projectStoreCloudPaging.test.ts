// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import type { CloudProjectSummary } from '@image-playground/shared'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { projectCatalog } from '../../../features/canvas/lib/projectCatalog'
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
  const page: CloudProjectSummary[] = [
    { ...summary(1), coverMediaId: 'video', coverIsVideo: true },
    summary(2),
  ]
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
    expect(useCanvasProjectStore.getState().cloudCatalog[first.id]).toEqual({
      ...page[0],
      name: '本地新名称',
    })
  } finally {
    spy.mockRestore()
  }
})

it('按两端真实时间选封面和排序，本机保存不抬高旧云端封面的时间', async () => {
  const local = await projectRepository.importCloud({ ...summary(1), coverMediaId: 'local' })
  const other = await projectRepository.importCloud(summary(2))
  useCanvasProjectStore.setState({ projects: [local, other] })
  listCloudProjects.mockResolvedValueOnce({
    projects: [
      { ...summary(2), coverMediaId: 'remote', updatedAt: 20000 },
      { ...summary(1), updatedAt: 100 },
    ],
    nextCursor: null,
  })
  await useCanvasProjectStore.getState().refreshCloud()
  const state = useCanvasProjectStore.getState()
  expect(projectCatalog(state.projects, state.cloudCatalog)).toMatchObject([
    { id: other.id, cover: 'aip-media:remote', updatedAt: 20000 },
    { id: local.id, cover: 'aip-media:local', updatedAt: local.updatedAt },
  ])
  state.updateListed({ ...local, cover: 'new', updatedAt: 30000 })
  const saved = useCanvasProjectStore.getState()
  expect(projectCatalog(saved.projects, saved.cloudCatalog)[0]?.cover).toBe('new')
})

it('中间一条导入失败仍显示前后项目，重试同页能补齐且不重复', async () => {
  const page = [summary(1), summary(2), summary(3)]
  listCloudProjects.mockResolvedValue({ projects: page, nextCursor: 'next' })
  useCanvasProjectStore.setState({ cloudCursor: 'current' })
  const original = projectRepository.importCloud.bind(projectRepository)
  const spy = vi.spyOn(projectRepository, 'importCloud').mockImplementationOnce(original)
  spy.mockRejectedValueOnce(new Error('storage unavailable'))
  try {
    await useCanvasProjectStore.getState().refreshCloud(true)
    const partial = useCanvasProjectStore.getState()
    expect(partial.cloudError).toBeTruthy()
    expect(partial.projects.map((item) => item.name)).toEqual(['p1', 'p3'])
    expect(partial.cloudCatalog[page[2]!.id]).toEqual(page[2])
    await partial.refreshCloud(true)
    expect(listCloudProjects).toHaveBeenLastCalledWith({ cursor: 'current' })
    const complete = useCanvasProjectStore.getState()
    expect(complete.cloudError).toBeNull()
    expect(complete.cloudCursor).toBe('next')
    expect(projectCatalog(complete.projects, complete.cloudCatalog).map((p) => p.name)).toEqual([
      'p1',
      'p2',
      'p3',
    ])
  } finally {
    spy.mockRestore()
  }
})

it('列表返回前和同页导入期间恢复的云端项目都保留最新封面和名称', async () => {
  const page = [summary(1), summary(2), summary(3)]
  const original = projectRepository.importCloud.bind(projectRepository)
  const restore = async (index: number) => {
    const latest = {
      ...summary(index),
      name: `恢复${index}`,
      updatedAt: 20000,
      revision: 2,
      coverMediaId: `cover${index}`,
    }
    const project = await original(latest)
    useCanvasProjectStore.getState().updateListed(project)
    useCanvasProjectStore.setState((state) => ({
      cloudCatalog: { ...state.cloudCatalog, [latest.id]: latest },
    }))
  }
  listCloudProjects.mockImplementationOnce(async () => {
    await restore(1)
    return { projects: page, nextCursor: null }
  })
  const spy = vi.spyOn(projectRepository, 'importCloud').mockImplementation(async (item) => {
    if (item.id === page[2]!.id) await restore(2)
    return original(item)
  })
  try {
    await useCanvasProjectStore.getState().refreshCloud()
    const state = useCanvasProjectStore.getState()
    expect(projectCatalog(state.projects, state.cloudCatalog)).toMatchObject([
      { name: '恢复1', cover: 'aip-media:cover1' },
      { name: '恢复2', cover: 'aip-media:cover2' },
      { name: 'p3' },
    ])
    const persisted = await projectRepository.list()
    expect(persisted).toContainEqual(expect.objectContaining({ name: '恢复1' }))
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

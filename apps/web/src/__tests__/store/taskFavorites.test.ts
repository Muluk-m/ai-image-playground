import { beforeEach, expect, it, vi } from 'vitest'

const setRemoteFavorites = vi.hoisted(() =>
  vi.fn(async (ids: readonly string[], _favorite: boolean) => ({
    saved: new Set(ids),
    failed: new Set<string>(),
  })),
)
const reportFavoritesSynced = vi.hoisted(() => vi.fn(async () => true))
const online = async (ids: readonly string[]) => ({
  saved: new Set(ids),
  failed: new Set<string>(),
})
const offline = async (ids: readonly string[]) => ({
  saved: new Set<string>(),
  failed: new Set(ids),
})
const putCachedGeneration = vi.hoisted(() => vi.fn(async () => undefined))
const disk = vi.hoisted(() => ({
  getAllTasks: vi.fn(async (): Promise<unknown[]> => []),
  getCachedGenerations: vi.fn(async (): Promise<unknown[]> => []),
}))
vi.mock('../../lib/remoteGenerations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/remoteGenerations')>()),
  setRemoteFavorites,
  reportFavoritesSynced,
}))
vi.mock('../../lib/clientCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/clientCapabilities')>()),
  isClientCapabilityEnabled: () => true,
}))
vi.mock('../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db')>()),
  putTask: async () => 'ok',
  putCachedGeneration,
  ...disk,
}))

import { setClientStorageScope } from '../../lib/authScope'
import { pendingFavorites } from '../../lib/favoriteState'
import { flushFavorites, migrateLocalFavorites } from '../../lib/favorites'
import {
  mergeHistory,
  type PlatformGenerationRow,
  receivePlatformPage,
} from '../../lib/platformGenerations'
import { setTasksFavorite, useStore } from '../../store'
import { DEFAULT_PARAMS, type TaskRecord } from '../../types'

const LOCAL = '11111111-1111-4111-8111-111111111111'
const REMOTE = '22222222-2222-4222-8222-222222222222'

const task = (id: string, patch: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  prompt: id,
  params: DEFAULT_PARAMS,
  inputImageIds: [],
  outputImages: ['image'],
  status: 'done',
  error: null,
  createdAt: 1,
  finishedAt: 1,
  elapsed: 1,
  ...patch,
})
const row = (id: string, patch: Partial<PlatformGenerationRow> = {}): PlatformGenerationRow => ({
  id,
  fetchedAt: 1,
  record: {
    id,
    archiveStatus: 'ready',
    errorType: null,
    cover: null,
    inputs: [],
    mask: null,
    provider: 'openai-compat',
    model: 'gpt-image-2',
    status: 'completed',
    createdAt: 1,
    startedAt: 1,
    completedAt: 1,
    revision: '1',
    favorite: false,
    prompt: id,
    parameters: {},
    actualParameters: {},
  },
  ...patch,
})
const shown = () => {
  const { tasks, platformGenerations } = useStore.getState()
  return mergeHistory(tasks, platformGenerations, pendingFavorites())
}
const favorites = () =>
  shown()
    .filter((one) => one.isFavorite)
    .map((one) => one.id)

let account = 0
beforeEach(() => {
  // 每个用例一个账号：清单、已确认的收藏都按账号或作品隔开。
  setClientStorageScope(`user-${++account}`)
  disk.getAllTasks.mockResolvedValue([])
  disk.getCachedGenerations.mockResolvedValue([])
  setRemoteFavorites.mockClear()
  reportFavoritesSynced.mockClear()
  useStore.setState({ tasks: [task(LOCAL)], platformGenerations: [row(REMOTE)], toast: null })
})

it('收藏写给平台，本机记录和平台记录一起变', async () => {
  expect(await setTasksFavorite(shown(), true)).toBe(true)
  expect(setRemoteFavorites).toHaveBeenCalledExactlyOnceWith([LOCAL, REMOTE], true)
  expect(favorites()).toEqual([LOCAL, REMOTE])

  expect(await setTasksFavorite(shown(), false)).toBe(true)
  expect(favorites()).toEqual([])
})

it('平台没收下：收藏留在清单里重试，并提示还没同步上', async () => {
  setRemoteFavorites.mockImplementationOnce(offline)
  expect(await setTasksFavorite(shown(), true)).toBe(false)
  expect(useStore.getState().toast).not.toBeNull()
  expect(pendingFavorites()).toEqual({ [LOCAL]: true, [REMOTE]: true })
  await flushFavorites()
  expect(pendingFavorites()).toEqual({})
  expect(favorites()).toEqual([LOCAL, REMOTE])
})

it('没登录时收藏只存在本机', async () => {
  setClientStorageScope(null)
  expect(await setTasksFavorite([task(LOCAL)], true)).toBe(true)
  expect(setRemoteFavorites).not.toHaveBeenCalled()
  expect(favorites()).toEqual([LOCAL])
})

it('平台上已经没有的作品不会显示成已收藏', async () => {
  setRemoteFavorites.mockResolvedValueOnce({ saved: new Set([LOCAL]), failed: new Set<string>() })
  expect(await setTasksFavorite(shown(), true)).toBe(false)
  expect(favorites()).toEqual([LOCAL])
})

it('发送途中改主意，最后发出去的是最后一次点的', async () => {
  let answer = () => {}
  setRemoteFavorites.mockImplementationOnce(
    (ids) =>
      new Promise((resolve) => {
        answer = () => resolve({ saved: new Set(ids), failed: new Set<string>() })
      }),
  )
  const first = setTasksFavorite(shown(), true)
  await vi.waitFor(() => expect(setRemoteFavorites).toHaveBeenCalledTimes(1))
  const second = setTasksFavorite(shown(), false)
  answer()
  await Promise.all([first, second])
  expect(setRemoteFavorites.mock.calls.map((call) => call[1])).toEqual([true, false])
  expect(favorites()).toEqual([])
  expect(pendingFavorites()).toEqual({})
})

it('连点后全部失败，留下的是最后一次的意图', async () => {
  setRemoteFavorites.mockImplementation(offline)
  await Promise.all([setTasksFavorite(shown(), true), setTasksFavorite(shown(), false)])
  setRemoteFavorites.mockImplementation(online)
  expect(favorites()).toEqual([])
  expect(pendingFavorites()).toEqual({ [LOCAL]: false, [REMOTE]: false })
})

it('旧版收藏只迁移一次，全部补传成功才报告平台', async () => {
  disk.getAllTasks.mockResolvedValue([task(LOCAL, { isFavorite: true })])
  disk.getCachedGenerations.mockResolvedValue([row(REMOTE, { favorite: true })])
  setRemoteFavorites.mockImplementationOnce(offline)
  await migrateLocalFavorites()
  await flushFavorites()
  expect(reportFavoritesSynced).not.toHaveBeenCalled()
  expect(favorites()).toEqual([LOCAL, REMOTE])

  await flushFavorites()
  expect(reportFavoritesSynced).toHaveBeenCalledTimes(1)
  // 别的设备取消了收藏，这里不会当成旧收藏再传回去。
  await migrateLocalFavorites()
  await flushFavorites()
  expect(setRemoteFavorites).toHaveBeenCalledTimes(2)
  expect(reportFavoritesSynced).toHaveBeenCalledTimes(1)
})

it('读盘失败不算没有收藏：不报告平台，也不覆盖盘上的旧记录', async () => {
  disk.getAllTasks.mockRejectedValueOnce(new Error('blocked'))
  putCachedGeneration.mockClear()
  await migrateLocalFavorites()
  await receivePlatformPage([row(REMOTE).record])
  await flushFavorites()
  expect(reportFavoritesSynced).not.toHaveBeenCalled()
  expect(putCachedGeneration).not.toHaveBeenCalled()

  await migrateLocalFavorites()
  await flushFavorites()
  expect(reportFavoritesSynced).toHaveBeenCalledTimes(1)
})

it('报告补传完成的途中点的收藏，也在这一次里发出去', async () => {
  let answer = () => {}
  reportFavoritesSynced.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = () => resolve(true)
      }),
  )
  await migrateLocalFavorites()
  const first = flushFavorites()
  await vi.waitFor(() => expect(reportFavoritesSynced).toHaveBeenCalledTimes(1))
  const clicked = setTasksFavorite(shown(), true)
  answer()
  await Promise.all([first, clicked])
  expect(setRemoteFavorites).toHaveBeenCalledTimes(1)
  expect(pendingFavorites()).toEqual({})
  expect(reportFavoritesSynced).toHaveBeenCalledTimes(1)
})

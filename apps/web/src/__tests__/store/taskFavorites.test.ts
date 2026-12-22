import { beforeEach, expect, it, vi } from 'vitest'

const setRemoteFavorites = vi.hoisted(() =>
  vi.fn(async (ids: readonly string[], _favorite: boolean) => ({
    saved: new Set(ids),
    failed: new Set<string>(),
  })),
)
const reportFavoritesSynced = vi.hoisted(() => vi.fn(async () => true))
const offline = async (ids: readonly string[]) => ({
  saved: new Set<string>(),
  failed: new Set(ids),
})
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
  putCachedGeneration: async () => undefined,
}))

import { setClientStorageScope } from '../../lib/authScope'
import { markHistoryReady } from '../../lib/historyReady'
import { mergeHistory, type PlatformGenerationRow } from '../../lib/platformGenerations'
import { setTasksFavorite, syncLocalFavorites, useStore } from '../../store'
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
  return mergeHistory(tasks, platformGenerations)
}
const favorites = () =>
  shown()
    .filter((one) => one.isFavorite)
    .map((one) => one.id)

beforeEach(() => {
  setClientStorageScope('user-1')
  markHistoryReady()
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

it('平台没收下就退回原样并提示', async () => {
  setRemoteFavorites.mockImplementationOnce(offline)
  expect(await setTasksFavorite(shown(), true)).toBe(false)
  expect(favorites()).toEqual([])
  expect(useStore.getState().toast).not.toBeNull()
})

it('没登录时收藏只存在本机', async () => {
  setClientStorageScope(null)
  expect(await setTasksFavorite([task(LOCAL)], true)).toBe(true)
  expect(setRemoteFavorites).not.toHaveBeenCalled()
  expect(favorites()).toEqual([LOCAL])
})

it('连点按顺序发，前一次失败不影响最后一次的结果', async () => {
  setRemoteFavorites.mockImplementationOnce(offline)
  const first = setTasksFavorite(shown(), true)
  const second = setTasksFavorite(shown(), false)
  expect(await Promise.all([first, second])).toEqual([true, true])
  expect(setRemoteFavorites.mock.calls.map((call) => call[1])).toEqual([true, false])
  expect(favorites()).toEqual([])
})

it('平台上已经没有的作品不会显示成已收藏', async () => {
  setRemoteFavorites.mockResolvedValueOnce({ saved: new Set([LOCAL]), failed: new Set<string>() })
  expect(await setTasksFavorite(shown(), true)).toBe(false)
  expect(favorites()).toEqual([LOCAL])
})

it('旧版收藏补传一次，失败留到下次', async () => {
  useStore.setState({
    tasks: [task(LOCAL, { isFavorite: true })],
    platformGenerations: [row(REMOTE, { favorite: true })],
  })
  setRemoteFavorites.mockImplementationOnce(offline)
  await syncLocalFavorites()
  expect(favorites()).toEqual([LOCAL, REMOTE])
  expect(reportFavoritesSynced).not.toHaveBeenCalled()

  await syncLocalFavorites()
  await syncLocalFavorites()
  expect(reportFavoritesSynced).toHaveBeenCalledTimes(1)
  expect(setRemoteFavorites).toHaveBeenCalledTimes(2)
  expect(setRemoteFavorites).toHaveBeenLastCalledWith([LOCAL, REMOTE], true)
  expect(favorites()).toEqual([LOCAL, REMOTE])
})

it('请求没回来就关页面：留着待确认标记，下次补传', async () => {
  setRemoteFavorites.mockImplementationOnce(() => new Promise(() => {}))
  void setTasksFavorite(shown(), true)
  await vi.waitFor(() => expect(setRemoteFavorites).toHaveBeenCalled())
  const { tasks, platformGenerations } = useStore.getState()
  expect(platformGenerations[0]).toMatchObject({ favorite: true, record: { favorite: false } })
  expect(tasks[0]).toMatchObject({ isFavorite: true, favoriteSynced: false })
})

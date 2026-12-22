// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import type { TaskStatus } from '@image-playground/shared'
import { beforeEach, expect, it, vi } from 'vitest'

const deleteRemoteGenerationsMatching = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../../lib/remoteGenerations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/remoteGenerations')>()),
  deleteRemoteGenerationsMatching,
}))
vi.mock('../../lib/clientCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/clientCapabilities')>()),
  isClientCapabilityEnabled: () => true,
}))

import { setClientStorageScope } from '../../lib/authScope'
import { cloudWorksClearedEvent, type PlatformGenerationRow } from '../../lib/platformGenerations'
import { clearData, useStore } from '../../store'
import { DEFAULT_PARAMS, type TaskRecord } from '../../types'

const local: TaskRecord = {
  id: 'local-1',
  prompt: 'local',
  params: DEFAULT_PARAMS,
  inputImageIds: [],
  outputImages: [],
  status: 'done',
  error: null,
  createdAt: 1,
  finishedAt: 1,
  elapsed: 1,
}
const row = (id: string, status: TaskStatus): PlatformGenerationRow => ({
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
    status,
    createdAt: 1,
    startedAt: 1,
    completedAt: 1,
    revision: '1',
    prompt: id,
    parameters: {},
    actualParameters: {},
  },
})
const left = () => ({
  tasks: useStore.getState().tasks.map((one) => one.id),
  cloud: useStore.getState().platformGenerations.map((one) => one.id),
})
const cleared = vi.fn()
window.addEventListener(cloudWorksClearedEvent, cleared)

beforeEach(() => {
  setClientStorageScope('user-1')
  deleteRemoteGenerationsMatching.mockClear()
  cleared.mockClear()
  useStore.setState({
    tasks: [local],
    platformGenerations: [row('done', 'completed'), row('busy', 'in_progress')],
    toast: null,
  })
})

it('清除作品时连云端一起删，生成中的留着，作品页重读', async () => {
  await clearData({ clearTasks: true })
  expect(deleteRemoteGenerationsMatching).toHaveBeenCalledWith({ until: 253402300799999 })
  expect(left()).toEqual({ tasks: [], cloud: ['busy'] })
  expect(cleared).toHaveBeenCalledTimes(1)
})

it('不看本机时钟和已加载的记录：没打开过作品页、时钟偏慢也不漏删', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1)
  useStore.setState({ platformGenerations: [] })
  await clearData({ clearTasks: true })
  vi.mocked(Date.now).mockRestore()
  expect(deleteRemoteGenerationsMatching).toHaveBeenCalledWith({ until: 253402300799999 })
})

it('云端没删成就什么都不动', async () => {
  deleteRemoteGenerationsMatching.mockResolvedValueOnce(false)
  await clearData({ clearTasks: true, clearConfig: true })
  expect(left()).toEqual({ tasks: ['local-1'], cloud: ['done', 'busy'] })
  expect(useStore.getState().toast?.type).toBe('error')
})

it('只清配置、或没登录时不碰云端', async () => {
  await clearData({ clearConfig: true })
  setClientStorageScope(null)
  await clearData({ clearTasks: true })
  expect(deleteRemoteGenerationsMatching).not.toHaveBeenCalled()
})

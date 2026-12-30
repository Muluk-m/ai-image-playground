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
import {
  clearImages,
  clearTasks,
  dbTransaction,
  getAllImages,
  getAllTasks,
  getImage,
  putImage,
  putTask,
  STORE_ASSETS,
} from '../../lib/db'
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
const running: TaskRecord = {
  ...local,
  id: 'running-1',
  prompt: 'running',
  inputImageIds: ['ref-running'],
  maskImageId: 'mask-running',
  maskTargetImageId: 'ref-running',
  outputImages: ['out-running'],
  status: 'running',
  finishedAt: null,
  elapsed: null,
}
const settled: TaskRecord = {
  ...local,
  id: 'settled-1',
  prompt: 'settled',
  inputImageIds: ['ref-settled'],
  outputImages: ['out-settled'],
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

async function storeImage(id: string) {
  await putImage({ id, dataUrl: `data:image/png;base64,${btoa(id)}`, createdAt: 1 })
}

beforeEach(async () => {
  setClientStorageScope('user-1')
  deleteRemoteGenerationsMatching.mockClear()
  cleared.mockClear()
  await clearTasks()
  await clearImages()
  await putTask(local)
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
  expect(await getAllTasks()).toEqual([])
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

it('云同步清除时保留生成中的本机任务及其引用图片，已结束的任务和其图片清掉', async () => {
  await putTask(running)
  await putTask(settled)
  await storeImage('ref-running')
  await storeImage('mask-running')
  await storeImage('out-running')
  await storeImage('ref-settled')
  await storeImage('out-settled')
  await storeImage('orphan')
  useStore.setState({ tasks: [running, settled, local] })

  await clearData({ clearTasks: true })

  expect(useStore.getState().tasks.map((task) => task.id)).toEqual(['running-1'])
  expect((await getAllTasks()).map((task) => task.id)).toEqual(['running-1'])
  expect((await getAllImages()).map((image) => image.id).sort()).toEqual([
    'mask-running',
    'orphan',
    'out-running',
    'ref-running',
  ])
  expect(await getImage('ref-running')).toBeTruthy()
  expect(await getImage('ref-settled')).toBeUndefined()
  // 仍有生成中任务时，未挂上的图可能是刚落盘的产出，不能当无主图删。
  expect(await getImage('orphan')).toBeTruthy()
})

it('没有生成中任务时，清除会去掉已结束任务的图片和开始前的无主图', async () => {
  await putTask(settled)
  await storeImage('ref-settled')
  await storeImage('out-settled')
  await storeImage('orphan')
  useStore.setState({ tasks: [settled, local], platformGenerations: [] })

  await clearData({ clearTasks: true })

  expect(useStore.getState().tasks).toEqual([])
  expect(await getAllTasks()).toEqual([])
  expect(await getAllImages()).toEqual([])
})

it('内存已完成而落盘仍是 running 时，保留完成态和产出图，不写回生成中', async () => {
  const finished: TaskRecord = {
    ...running,
    status: 'done',
    finishedAt: 2,
    elapsed: 1,
    outputImages: ['out-running'],
  }
  await putTask(running)
  await storeImage('ref-running')
  await storeImage('mask-running')
  await storeImage('out-running')
  useStore.setState({ tasks: [finished] })

  await clearData({ clearTasks: true })

  expect(useStore.getState().tasks).toMatchObject([{ id: 'running-1', status: 'done' }])
  expect(await getAllTasks()).toMatchObject([{ id: 'running-1', status: 'done' }])
  expect(await getImage('out-running')).toBeTruthy()
})

it('清除期间刚写入、尚未挂到任务上的产出图不会被当成无主图删掉', async () => {
  await putTask(running)
  await storeImage('ref-running')
  await storeImage('mask-running')
  await putImage({
    id: 'fresh-output',
    dataUrl: 'data:image/png;base64,ZnJlc2g=',
    createdAt: Date.now(),
  })
  useStore.setState({ tasks: [running] })

  await clearData({ clearTasks: true })

  expect(useStore.getState().tasks.map((task) => task.id)).toEqual(['running-1'])
  expect(await getImage('fresh-output')).toBeTruthy()
})

it('清除作品时留下素材库引用的本机图片', async () => {
  await putTask(settled)
  await storeImage('ref-settled')
  await storeImage('out-settled')
  await storeImage('asset-kept')
  await storeImage('orphan')
  await dbTransaction(STORE_ASSETS, 'readwrite', (store) =>
    store.put({
      id: 'asset-record',
      views: [{ imageId: 'asset-kept', label: 'front', source: 'upload' }],
    }),
  )
  useStore.setState({
    tasks: [{ ...settled, inputImageIds: ['ref-settled', 'asset-kept'] }, local],
    platformGenerations: [],
  })
  await putTask({ ...settled, inputImageIds: ['ref-settled', 'asset-kept'] })

  await clearData({ clearTasks: true })

  expect(await getImage('asset-kept')).toBeTruthy()
  expect(await getImage('ref-settled')).toBeUndefined()
  expect(await getImage('orphan')).toBeUndefined()
})

it('等待云端删除期间刚完成的本机任务会留下', async () => {
  await putTask(running)
  await storeImage('ref-running')
  await storeImage('mask-running')
  await storeImage('out-running')
  useStore.setState({ tasks: [running] })
  deleteRemoteGenerationsMatching.mockImplementationOnce(async () => {
    const finished: TaskRecord = {
      ...running,
      status: 'done',
      finishedAt: Date.now(),
      elapsed: 1,
    }
    await putTask(finished)
    useStore.setState({ tasks: [finished] })
    return true
  })

  await clearData({ clearTasks: true })

  expect(useStore.getState().tasks).toMatchObject([{ id: 'running-1', status: 'done' }])
  expect(await getAllTasks()).toMatchObject([{ id: 'running-1', status: 'done' }])
  expect(await getImage('out-running')).toBeTruthy()
})

it('云端删除期间切换账号时，不清理新账号的本机任务和图片', async () => {
  deleteRemoteGenerationsMatching.mockImplementationOnce(async () => {
    setClientStorageScope('user-2')
    await clearTasks()
    await clearImages()
    await putTask({ ...local, id: 'user-2-task' })
    await storeImage('user-2-image')
    useStore.setState({ tasks: [{ ...local, id: 'user-2-task' }] })
    return true
  })

  await clearData({ clearTasks: true })

  expect(useStore.getState().tasks.map((task) => task.id)).toEqual(['user-2-task'])
  expect((await getAllTasks()).map((task) => task.id)).toEqual(['user-2-task'])
  expect(await getImage('user-2-image')).toBeTruthy()
})

it('没有生成中任务时，清除期间新写入的图片不会被当成无主图删掉', async () => {
  await putTask(settled)
  await storeImage('ref-settled')
  useStore.setState({ tasks: [settled, local], platformGenerations: [] })
  deleteRemoteGenerationsMatching.mockImplementationOnce(async () => {
    await storeImage('late-upload')
    return true
  })

  await clearData({ clearTasks: true })

  expect(await getImage('late-upload')).toBeTruthy()
  expect(await getImage('ref-settled')).toBeUndefined()
})

it('未登录时确认框不承诺保留生成中，本机任务和图片仍整表清空', async () => {
  setClientStorageScope(null)
  await clearTasks()
  await clearImages()
  await putTask(running)
  await storeImage('ref-running')
  useStore.setState({ tasks: [running] })

  await clearData({ clearTasks: true })

  expect(useStore.getState().tasks).toEqual([])
  expect(await getAllTasks()).toEqual([])
  expect(await getAllImages()).toEqual([])
  expect(deleteRemoteGenerationsMatching).not.toHaveBeenCalled()
})

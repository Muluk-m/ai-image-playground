// @vitest-environment jsdom
import {
  buildAspectInstruction,
  type GenerationSummary,
  PROMPT_REWRITE_GUARD_PREFIX,
} from '@image-playground/shared'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { i18next } from '../../i18n'
import { getCachedGenerations } from '../../lib/db'
import { awaitingQueuePhase } from '../../lib/generationProgress'
import {
  cloudReuseSourceFromGeneration,
  loadPlatformGenerations,
  mergeHistory,
  receivePlatformPage,
  refreshPlatformGeneration,
  setPlatformFavorites,
  taskFromGeneration,
} from '../../lib/platformGenerations'
import { useStore } from '../../store'
import { DEFAULT_PARAMS, type TaskRecord } from '../../types'

const readRemoteGeneration = vi.hoisted(() => vi.fn())
const channels = vi.hoisted(() => ({ list: [] as unknown[] }))
vi.mock('../../lib/channels/publicChannels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/channels/publicChannels')>()),
  getPublicChannels: () => channels.list,
}))
vi.mock('../../lib/remoteGenerations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/remoteGenerations')>()),
  readRemoteGeneration,
}))

const summary = {
  id: '11111111-1111-4111-8111-111111111111',
  provider: 'openai-compat',
  model: 'gpt-image-2',
  status: 'completed',
  archiveStatus: 'none',
  errorType: null,
  cover: {
    index: 0,
    mediaId: '22222222-2222-4222-8222-222222222222',
    width: 1536,
    height: 1024,
    contentType: 'image/webp',
  },
  createdAt: 1789600000000,
  startedAt: 1789600000000,
  completedAt: 1789600004000,
  revision: '1',
  prompt: '一只猫',
  parameters: { size: '1536x1024', quality: 'high', n: 2, output_format: 'webp' },
  actualParameters: { size: '1536x1024' },
  inputs: [
    {
      index: 0,
      mediaId: '66666666-6666-4666-8666-666666666666',
      width: 1024,
      height: 1024,
      contentType: 'image/png',
    },
  ],
  mask: null,
} as const

const older: GenerationSummary = {
  ...summary,
  id: '33333333-3333-4333-8333-333333333333',
  createdAt: summary.createdAt - 60_000,
}

beforeEach(() => {
  // 只替换 setTimeout：fake-indexeddb 靠 setImmediate 推进，一起冻住就读不出记录了。
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  readRemoteGeneration.mockReset()
  readRemoteGeneration.mockResolvedValue(null)
  vi.stubGlobal('indexedDB', new IDBFactory())
  useStore.setState({ tasks: [], platformGenerations: [], params: { ...DEFAULT_PARAMS } })
})

afterEach(() => {
  vi.useRealTimers()
})

const localTask = (patch: Partial<TaskRecord>): TaskRecord => ({
  id: 'local-1',
  prompt: '本机记录',
  params: { ...DEFAULT_PARAMS },
  inputImageIds: [],
  outputImages: [],
  status: 'done',
  error: null,
  createdAt: summary.createdAt,
  finishedAt: summary.createdAt,
  elapsed: 1,
  ...patch,
})

it('平台记录投影成一张普通卡：封面用云媒体引用，参考图、provider 与耗时照接口', () => {
  const task = taskFromGeneration({
    ...summary,
    mask: { ...summary.inputs[0], mediaId: '77777777-7777-4777-8777-777777777777' },
  })
  expect(task).toMatchObject({
    id: summary.id,
    prompt: '一只猫',
    status: 'done',
    apiModel: 'gpt-image-2',
    cloudProvider: 'openai-compat',
    outputImages: [`aip-media:${summary.cover.mediaId}`],
    inputImageIds: ['aip-media:66666666-6666-4666-8666-666666666666'],
    maskImageId: 'aip-media:77777777-7777-4777-8777-777777777777',
    elapsed: 4000,
    remoteOnly: true,
  })
  expect(task.params).toMatchObject({ size: '1536x1024', quality: 'high', n: 2 })
})

it('作品卡显示用户写的原文：剥掉防改写前缀与构图指令，防改写改由参数带着', () => {
  const shaped = {
    ...summary,
    prompt: `${PROMPT_REWRITE_GUARD_PREFIX}\n一只猫\n\n${buildAspectInstruction('1536x1024')}`,
  }
  const task = taskFromGeneration(shaped)
  expect(task.prompt).toBe('一只猫')
  expect(task.params.no_rewrite).toBe(true)
  expect(cloudReuseSourceFromGeneration(shaped)).toMatchObject({
    prompt: '一只猫',
    params: { no_rewrite: true },
  })
})

it('模型认 size 时提交侧没缀构图指令：用户自己写的同一句结尾原样保留，Gemini 也一样', () => {
  const ending = `一只猫\n\n${buildAspectInstruction('1536x1024')}`
  channels.list = [
    {
      id: 'channel',
      models: [
        { id: 'gpt-image-2', capabilities: ['size'] },
        { id: 'gemini-image', capabilities: ['size'] },
        { id: 'codex-image', capabilities: ['quality'] },
      ],
    },
  ]
  try {
    expect(taskFromGeneration({ ...summary, prompt: ending }).prompt).toBe(ending)
    expect(
      taskFromGeneration({ ...summary, provider: 'gemini', model: 'gemini-image', prompt: ending })
        .prompt,
    ).toBe(ending)
    expect(taskFromGeneration({ ...summary, model: 'codex-image', prompt: ending }).prompt).toBe(
      '一只猫',
    )
    // 同一个模型挂在两条渠道上、其中一条丢 size：提交时可能缀过，按缀过剥。
    channels.list = [
      { id: 'native', models: [{ id: 'gpt-image-2', capabilities: ['size'] }] },
      { id: 'gateway', models: [{ id: 'gpt-image-2', capabilities: ['quality'] }] },
    ]
    expect(taskFromGeneration({ ...summary, prompt: ending }).prompt).toBe('一只猫')
    channels.list = [
      { id: 'gateway', models: [{ id: 'gpt-image-2', capabilities: ['quality'] }] },
      { id: 'native', models: [{ id: 'gpt-image-2', capabilities: ['size'] }] },
    ]
    expect(taskFromGeneration({ ...summary, prompt: ending }).prompt).toBe('一只猫')
  } finally {
    channels.list = []
  }
})

it('没开防改写的记录原样显示，参数记成关闭；Gemini 不剥前缀', () => {
  expect(taskFromGeneration(summary)).toMatchObject({
    prompt: '一只猫',
    params: { no_rewrite: false },
  })
  const gemini = taskFromGeneration({
    ...summary,
    provider: 'gemini',
    prompt: `${PROMPT_REWRITE_GUARD_PREFIX}\n一只猫`,
  })
  expect(gemini.prompt).toBe(`${PROMPT_REWRITE_GUARD_PREFIX}\n一只猫`)
  expect(gemini.params.no_rewrite).toBe(false)
})

it('镜像卡记下封面原件的真实像素：缩略图只有临时 URL，尺寸以平台媒体元数据为准', () => {
  const gemini = {
    ...summary,
    provider: 'gemini',
    model: 'gemini-3-pro-image',
    parameters: { size: '1024x1024', aspect_ratio: '16:9', image_size: '2K' },
    actualParameters: {},
    cover: { ...summary.cover, width: 2752, height: 1536 },
  }
  expect(taskFromGeneration(gemini).measuredSize).toBe('2752x1536')
  expect(
    taskFromGeneration({
      ...gemini,
      outputs: [{ ...gemini.cover, width: 1376, height: 768 }],
    }).measuredSize,
  ).toBe('1376x768')
  expect(taskFromGeneration({ ...gemini, cover: null })).not.toHaveProperty('measuredSize')
  expect(
    taskFromGeneration({ ...gemini, cover: { ...gemini.cover, width: null } }),
  ).not.toHaveProperty('measuredSize')
})

it.each([
  ['queued', 'running'],
  ['in_progress', 'running'],
  ['failed', 'error'],
  ['cancelled', 'error'],
] as const)('平台状态 %s 映射成本机状态 %s', (status, expected) => {
  expect(taskFromGeneration({ ...summary, status }).status).toBe(expected)
})

it('Gemini 的比例、分辨率和思考级别照抄，复用不会悄悄换掉画面', () => {
  const task = taskFromGeneration({
    ...summary,
    provider: 'gemini',
    parameters: { aspect_ratio: '3:4', image_size: '2K', thinking_level: 'high' },
  })
  expect(task.params).toMatchObject({
    gemini_aspect_ratio: '3:4',
    gemini_image_size: '2K',
    gemini_thinking_level: 'high',
  })
})

it('平台上删掉的记录，下一次读到同一段时间线就消失——不靠墓碑，也不用拿 404 试探', async () => {
  await receivePlatformPage([summary, older])
  expect(useStore.getState().platformGenerations).toHaveLength(2)

  await receivePlatformPage([summary])

  expect(useStore.getState().platformGenerations.map((row) => row.id)).toEqual([summary.id])
  expect(await getCachedGenerations()).toHaveLength(1)
})

it('这一页覆盖不到的更早记录不受影响：翻页不等于「平台上没有了」', async () => {
  await receivePlatformPage([summary, older])

  // 这一页只读到 summary 为止，下面还有更早的：older 不在这一页的窗口里。
  await receivePlatformPage([summary], { hasMore: true })

  expect(useStore.getState().platformGenerations.map((row) => row.id)).toEqual([
    summary.id,
    older.id,
  ])
})

it('第二页只替换它自己覆盖的那一段，上一页的记录不受影响', async () => {
  await receivePlatformPage([summary, older])

  // 第二页从 older 之前开始，返回空且读到底：窗口是 (-∞, older 之前]，两条都在窗口外。
  await receivePlatformPage([], { until: older.createdAt - 1 })

  expect(useStore.getState().platformGenerations.map((row) => row.id)).toEqual([
    summary.id,
    older.id,
  ])
})

it('收藏是本机标注，刷新缓存时留着', async () => {
  await receivePlatformPage([summary])
  useStore.setState((state) => ({
    platformGenerations: state.platformGenerations.map((row) => ({
      ...row,
      favorite: true as const,
    })),
  }))

  await receivePlatformPage([{ ...summary, prompt: '改过的提示词' }])

  const [row] = useStore.getState().platformGenerations
  expect(row).toMatchObject({ favorite: true })
  expect(taskFromGeneration(row!.record, row!.favorite)).toMatchObject({
    prompt: '改过的提示词',
    isFavorite: true,
  })
})

it('收藏以平台为准；旧版只存在本机的收藏补传前先留着', async () => {
  await receivePlatformPage([{ ...summary, favorite: false }])
  const rows = () => useStore.getState().platformGenerations
  const local = { ...taskFromGeneration(summary), remoteOnly: undefined }
  const shown = (patch: Partial<typeof local>) =>
    Boolean(mergeHistory([{ ...local, ...patch }], rows())[0]!.isFavorite)

  expect(shown({ isFavorite: true })).toBe(true)
  expect(shown({ isFavorite: true, favoriteSynced: true })).toBe(false)

  await setPlatformFavorites(new Map([[summary.id, { confirmed: true }]]))
  expect(shown({ isFavorite: false })).toBe(true)
  expect(mergeHistory([], rows())[0]).toMatchObject({ isFavorite: true })
})

it('列表刷新不抹掉同一封面详情里的多张产出', async () => {
  const second = { ...summary.cover, index: 1, mediaId: '44444444-4444-4444-8444-444444444444' }
  await refreshPlatformGeneration({ ...summary, outputs: [summary.cover, second] })

  await receivePlatformPage([{ ...summary, revision: '2' }])

  const [row] = useStore.getState().platformGenerations
  expect('outputs' in row!.record && row!.record.outputs.map((one) => one.mediaId)).toEqual([
    summary.cover.mediaId,
    second.mediaId,
  ])
})

it('刷新后第一帧就有卡：缓存落盘，启动读回来', async () => {
  await receivePlatformPage([summary])
  useStore.setState({ platformGenerations: [] })

  await loadPlatformGenerations()

  expect(useStore.getState().platformGenerations.map((row) => row.id)).toEqual([summary.id])
})

it('本机自己跑的那条压住平台那条：同一条生成只出一张卡', async () => {
  await receivePlatformPage([summary])
  const merged = mergeHistory(
    [localTask({ bffRequestId: summary.id })],
    [...useStore.getState().platformGenerations],
  )

  expect(merged.map((task) => task.id)).toEqual(['local-1'])
})

it('平台已完成时，本机残留的生成中卡不能盖住作品和终态', async () => {
  await receivePlatformPage([summary])
  const merged = mergeHistory(
    [
      localTask({
        bffRequestId: summary.id,
        status: 'running',
        outputImages: [],
        finishedAt: null,
      }),
    ],
    [...useStore.getState().platformGenerations],
  )

  expect(merged).toHaveLength(1)
  expect(merged[0]).toMatchObject({
    status: 'done',
    outputImages: [`aip-media:${summary.cover.mediaId}`],
  })
})

it('平台上被取消的记录投影成「已取消」，本机残留的失败卡也接过这个终态', async () => {
  const cancelled = { ...summary, status: 'cancelled', cover: null } as const
  expect(taskFromGeneration(cancelled)).toMatchObject({ status: 'error', cancelled: true })
  expect(taskFromGeneration({ ...summary, status: 'failed' }).cancelled).toBeUndefined()
  await receivePlatformPage([cancelled])
  const [card] = mergeHistory(
    [localTask({ bffRequestId: summary.id, status: 'running', finishedAt: null })],
    useStore.getState().platformGenerations,
  )
  expect(card).toMatchObject({ id: 'local-1', status: 'error', cancelled: true })
})

it('本机完成卡缺图时，使用平台已经归档的封面', async () => {
  await receivePlatformPage([summary])
  const [card] = mergeHistory(
    [localTask({ bffRequestId: summary.id, outputImages: [] })],
    useStore.getState().platformGenerations,
  )
  expect(card).toMatchObject({
    id: 'local-1',
    status: 'done',
    outputImages: [`aip-media:${summary.cover.mediaId}`],
  })
})

it('接过平台出图时一并接过实测像素，本机自己的图不被平台尺寸覆盖', async () => {
  await receivePlatformPage([
    { ...summary, cover: { ...summary.cover, width: 2752, height: 1536 } },
  ])
  const rows = useStore.getState().platformGenerations
  const [adopted] = mergeHistory(
    [
      localTask({
        bffRequestId: summary.id,
        status: 'running',
        outputImages: [],
        finishedAt: null,
      }),
    ],
    rows,
  )
  expect(adopted).toMatchObject({
    outputImages: [`aip-media:${summary.cover.mediaId}`],
    measuredSize: '2752x1536',
  })

  const [kept] = mergeHistory(
    [
      localTask({
        bffRequestId: summary.id,
        status: 'running',
        outputImages: ['local-image'],
        finishedAt: null,
      }),
    ],
    rows,
  )
  expect(kept.outputImages).toEqual(['local-image'])
  expect(kept).not.toHaveProperty('measuredSize')
})

it('平台已失败时，本机残留的生成中卡也要收口', async () => {
  await receivePlatformPage([
    { ...summary, status: 'failed', cover: null, errorType: 'upstream_error' },
  ])
  const [card] = mergeHistory(
    [localTask({ bffRequestId: summary.id, status: 'running', finishedAt: null })],
    useStore.getState().platformGenerations,
  )
  expect(card).toMatchObject({
    status: 'error',
    error: i18next.t('agentTool.upstream_error', { ns: 'errors' }),
    errorCode: 'upstream_error',
  })
})

it('平台最终失败原因覆盖本机临时超时，并清掉旧错误分类', async () => {
  await receivePlatformPage([
    { ...summary, status: 'failed', cover: null, errorType: 'content_policy' },
  ])
  const [card] = mergeHistory(
    [
      localTask({
        bffRequestId: summary.id,
        status: 'error',
        error: 'network timeout',
        errorCode: 'upstream_timeout',
      }),
    ],
    useStore.getState().platformGenerations,
  )
  expect(card).toMatchObject({
    status: 'error',
    error: i18next.t('detail.contentPolicy', { ns: 'task' }),
    errorCode: 'content_policy',
    finishedAt: summary.completedAt,
  })
})

it('平台和本机失败分类相同时，保留本机详细说明', async () => {
  await receivePlatformPage([
    { ...summary, status: 'failed', cover: null, errorType: 'upstream_error' },
  ])
  const [card] = mergeHistory(
    [
      localTask({
        bffRequestId: summary.id,
        status: 'error',
        error: '上游返回 502，稍后再试',
        errorCode: 'upstream_error',
      }),
    ],
    useStore.getState().platformGenerations,
  )
  expect(card).toMatchObject({ error: '上游返回 502，稍后再试', errorCode: 'upstream_error' })
})

it('平台取消且没有错误分类时，不沿用本机先前的网络错误', async () => {
  await receivePlatformPage([{ ...summary, status: 'cancelled', cover: null, errorType: null }])
  const [card] = mergeHistory(
    [localTask({ bffRequestId: summary.id, status: 'error', error: 'network timeout' })],
    useStore.getState().platformGenerations,
  )
  expect(card).toMatchObject({ status: 'error', error: null, errorCode: undefined })
})

it('本机已有完整产出时保留其图片顺序与收藏', async () => {
  await receivePlatformPage([summary])
  const local = localTask({
    bffRequestId: summary.id,
    outputImages: ['local-image-1', 'local-image-2'],
    isFavorite: true,
  })
  expect(mergeHistory([local], useStore.getState().platformGenerations)).toEqual([local])
})

it('平台记录不写进本机任务表', async () => {
  await receivePlatformPage([summary])

  expect(useStore.getState().tasks).toEqual([])
})

it('恢复已有本地任务时同步待核查阶段', async () => {
  await receivePlatformPage([{ ...summary, status: 'reconciling', completedAt: null, cover: null }])
  const [task] = mergeHistory(
    [
      localTask({
        bffRequestId: summary.id,
        status: 'running',
        queuePhase: 'generating',
        outputImages: [],
      }),
    ],
    useStore.getState().platformGenerations,
  )
  expect(task).toMatchObject({ status: 'running', queuePhase: 'reconciling' })
})

it('云端失败卡保留错误分类，内容审核展示与复制均可识别原因', () => {
  expect(
    taskFromGeneration({ ...summary, status: 'failed', errorType: 'content_policy', cover: null }),
  ).toMatchObject({
    status: 'error',
    errorCode: 'content_policy',
    error: i18next.t('detail.contentPolicy', { ns: 'task' }),
  })
})

it('另一台设备提交、已在执行的任务按生成中显示，不停在排队中', () => {
  const running = taskFromGeneration({ ...summary, status: 'in_progress', completedAt: null })
  expect(running).toMatchObject({ status: 'running', queuePhase: 'generating' })
  expect(awaitingQueuePhase(running)).toBe(false)
  expect(taskFromGeneration({ ...summary, status: 'queued', completedAt: null }).queuePhase).toBe(
    'queued',
  )
})

function pageOf(start: number, count: number, base = summary.createdAt): GenerationSummary[] {
  return Array.from({ length: count }, (_, offset) => {
    const index = start + offset
    return {
      ...summary,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      createdAt: base - index * 1000,
    }
  })
}

it('按游标一页 50 条往后读：上一页最后一条不被下一页的窗口吞掉，不重不漏', async () => {
  const total = 600
  let until = Number.POSITIVE_INFINITY
  for (let start = 0; start < total; start += 50) {
    const items = pageOf(start, 50)
    await receivePlatformPage(items, { until, hasMore: start + 50 < total })
    // 游标就是这一页最后一条；下一页的上界是它的时间，它自己不在下一页里。
    until = items[items.length - 1]!.createdAt
  }

  const ids = useStore.getState().platformGenerations.map((row) => row.id)
  expect(ids).toHaveLength(total)
  expect(new Set(ids).size).toBe(total)
  expect(ids).toEqual(pageOf(0, total).map((item) => item.id))
  // 内存里翻到多少留多少，落盘只留最近 500 条给下次第一帧。
  expect(await getCachedGenerations()).toHaveLength(500)
})

it('下一页窗口里本该有、却没返回的记录才算删了', async () => {
  const first = pageOf(0, 3)
  await receivePlatformPage(first, { hasMore: true })
  const second = pageOf(3, 3)
  await receivePlatformPage(second, { until: first[2]!.createdAt, hasMore: true })

  // 刷新第二页时 index 4 已经被删：窗口 (index 5, index 2) 里只剩 3。
  const { dropped } = await receivePlatformPage([second[0]!, second[2]!], {
    until: first[2]!.createdAt,
    hasMore: true,
  })

  expect(dropped).toEqual([second[1]!.id])
  expect(useStore.getState().platformGenerations.map((row) => row.id)).toEqual(
    [...first, second[0]!, second[2]!].map((item) => item.id),
  )
})

it('合并时同一条生成只出一张卡：本机任务与平台记录按 bffRequestId 去重', async () => {
  const items = pageOf(0, 3)
  await receivePlatformPage(items)
  const local: TaskRecord = {
    id: 'local-1',
    bffRequestId: items[1]!.id,
    prompt: '一只猫',
    params: { ...DEFAULT_PARAMS },
    inputImageIds: [],
    outputImages: ['local-image'],
    status: 'done',
    error: null,
    createdAt: items[1]!.createdAt,
    finishedAt: items[1]!.createdAt,
    elapsed: 1,
  }

  const merged = mergeHistory([local], useStore.getState().platformGenerations)

  expect(merged.map((task) => task.id).sort()).toEqual(
    [items[0]!.id, 'local-1', items[2]!.id].sort(),
  )
})

it.each([
  true,
  false,
])('restores explicit no_rewrite=%s without treating literal user text as an injected guard', (no_rewrite) => {
  const prompt = `${PROMPT_REWRITE_GUARD_PREFIX}\nuser-authored text`
  const task = taskFromGeneration({
    ...summary,
    prompt,
    parameters: { ...summary.parameters, no_rewrite },
  })
  expect(task.prompt).toBe(prompt)
  expect(task.params.no_rewrite).toBe(no_rewrite)
})

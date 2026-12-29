// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import DetailModal from '../../components/DetailModal'
import Lightbox from '../../components/Lightbox'
import { setChannels } from '../../lib/channels/channelStore'
import { useStore } from '../../store'
import { DEFAULT_PARAMS, type TaskRecord } from '../../types'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const THUMBNAIL = 'data:image/webp;base64,dGh1bWI='
const ORIGINAL = 'data:image/png;base64,b3JpZ2luYWw='

const { loadLocalOriginal, loadImagePreview, copyTextToClipboard } = vi.hoisted(() => ({
  loadLocalOriginal: vi.fn(),
  loadImagePreview: vi.fn(),
  copyTextToClipboard: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../lib/imageSource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/imageSource')>()),
  loadLocalOriginal,
  loadImagePreview,
}))

vi.mock('../../lib/clipboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/clipboard')>()),
  copyTextToClipboard,
}))

let host: HTMLDivElement
let root: Root
let releaseOriginal: (url: string) => void

const task: TaskRecord = {
  id: 'task-1',
  prompt: '一张很大的图',
  params: { ...DEFAULT_PARAMS },
  inputImageIds: [],
  maskTargetImageId: null,
  maskImageId: null,
  outputImages: ['image-1'],
  status: 'done',
  error: null,
  createdAt: 1_000,
  finishedAt: 61_000,
  elapsed: 60_000,
}

beforeEach(() => {
  setChannels([])
  loadImagePreview.mockResolvedValue({ url: THUMBNAIL, width: 4000, height: 3000 })
  // 原图读多久由测试自己决定：这段时间就是用户盯着面板的那段时间。
  loadLocalOriginal.mockImplementation(
    () =>
      new Promise<string>((resolve) => {
        releaseOriginal = resolve
      }),
  )
  useStore.setState({ tasks: [task], detailTaskId: task.id, platformGenerations: [] })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

function mainImage(): HTMLImageElement | null {
  return document.body.querySelector<HTMLImageElement>('img.saveable-image')
}

it.each(['pending', 'loaded'])('放大共用 %s 原图，最后一个窗口关闭才释放', async (phase) => {
  const create = vi.fn(() => 'blob:shared-original')
  const revoke = vi.fn()
  class TestURL extends URL {
    static createObjectURL = create
    static revokeObjectURL = revoke
  }
  vi.stubGlobal('URL', TestURL)
  let finish!: (blob: Blob) => void
  loadLocalOriginal.mockReturnValueOnce(
    new Promise<Blob>((resolve) => {
      finish = resolve
    }),
  )
  const complete = () => act(async () => finish(new Blob(['original'])))
  try {
    await act(async () => root.render(<DetailModal />))
    if (phase === 'loaded') await complete()
    await act(async () => {
      mainImage()!.click()
      root.render(
        <>
          <DetailModal />
          <Lightbox />
        </>,
      )
    })
    if (phase === 'pending') await complete()
    const images = document.body.querySelectorAll<HTMLImageElement>('img.saveable-image')
    expect(Array.from(images, (image) => image.src)).toEqual([
      'blob:shared-original',
      'blob:shared-original',
    ])
    expect(loadLocalOriginal).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledTimes(1)
    await act(async () => root.render(<DetailModal />))
    expect(revoke).not.toHaveBeenCalled()
    expect(mainImage()?.src).toBe('blob:shared-original')
    await act(async () => root.render(null))
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:shared-original')
  } finally {
    act(() => useStore.setState({ lightboxImageId: null, lightboxImageList: [] }))
    vi.unstubAllGlobals()
  }
})

it('原图还在读时先铺缩略图，尺寸角标按缩略图记的原始宽高出', async () => {
  await act(async () => root.render(<DetailModal />))

  expect(mainImage()?.src).toBe(THUMBNAIL)
  expect(document.body.textContent).toContain('4000×3000')

  await act(async () => {
    releaseOriginal(ORIGINAL)
  })

  expect(mainImage()?.src).toBe(ORIGINAL)
})

it('迟到的缩略图不能覆盖原图实测尺寸，翻页后也不沿用上一张尺寸', async () => {
  let finishPreview!: (value: { url: string; width: number; height: number }) => void
  loadImagePreview.mockReturnValueOnce(
    new Promise((resolve) => {
      finishPreview = resolve
    }),
  )
  useStore.setState({ tasks: [{ ...task, outputImages: ['image-1', 'image-2'] }] })
  await act(async () => root.render(<DetailModal />))
  await act(async () => releaseOriginal(ORIGINAL))
  const image = mainImage()!
  Object.defineProperties(image, {
    naturalWidth: { value: 1080 },
    naturalHeight: { value: 1920 },
  })
  act(() => {
    image.dispatchEvent(new Event('load'))
  })
  await act(async () => finishPreview({ url: THUMBNAIL, width: 4000, height: 3000 }))
  expect(document.body.textContent).toContain('1080×1920')
  expect(document.body.textContent).toContain('9:16')
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
  })
  expect(mainImage()?.dataset.imageId).toBe('image-2')
  expect(document.body.textContent).toContain('4000×3000')
  expect(document.body.textContent).not.toContain('1080×1920')
})

it('内容安全拒绝：卡上写可行动的那句、给改提示词的出路，不给原样重试', async () => {
  const upstream =
    'Your request was rejected by the safety system. If you believe this is an error, contact us at help.openai.com and include the request ID 2b502fc3.'
  useStore.setState({
    tasks: [
      { ...task, status: 'error', error: upstream, errorCode: 'content_policy', outputImages: [] },
    ],
    detailTaskId: task.id,
  })

  await act(async () => root.render(<DetailModal />))

  const text = document.body.textContent ?? ''
  expect(text).toContain('未通过内容审核')
  // 上游英文原文只留给「复制完整错误」，不糊在卡面上。
  expect(text).not.toContain('safety system')
  const labels = Array.from(document.body.querySelectorAll('button')).map((b) =>
    (b.textContent ?? b.getAttribute('aria-label') ?? '').trim(),
  )
  expect(labels).toContain('修改提示词')
  // 原样重试稳定复现同一个拒绝，这条出路撤掉。
  expect(labels.some((label) => label.includes('重试'))).toBe(false)
})

it('排队中被取消的任务：详情写「已取消」，可复制取消诊断', async () => {
  useStore.setState({
    tasks: [{ ...task, status: 'error', error: '任务已取消', cancelled: true, outputImages: [] }],
    detailTaskId: task.id,
  })

  await act(async () => root.render(<DetailModal />))

  const text = document.body.textContent ?? ''
  expect(text).toContain('已取消')
  expect(text).not.toContain('生成失败')
  expect(document.body.querySelector('.text-destructive')).toBeNull()
  expect(document.body.querySelector('[aria-label="复制完整报错"]')).toBeNull()
  const copy = document.body.querySelector<HTMLButtonElement>('[aria-label="复制诊断信息"]')!
  await act(async () => copy.click())
  expect(JSON.parse(copyTextToClipboard.mock.calls[0]![0])).toMatchObject({
    message: '已取消',
    taskId: task.id,
    status: 'cancelled',
    errorType: null,
  })
})

it('过期任务的详情写「已过期」，并给出重试', async () => {
  useStore.setState({
    tasks: [{ ...task, status: 'error', activity: { phase: 'stale' }, outputImages: [] }],
    detailTaskId: task.id,
  })

  await act(async () => root.render(<DetailModal />))

  expect(document.body.textContent).toContain('已过期')
  expect(document.body.querySelector('[aria-label="重试任务"]')).not.toBeNull()
  expect(document.body.querySelector('.animate-spin')).toBeNull()
})

it('认不出分类的失败照旧显示上游原文', async () => {
  useStore.setState({
    tasks: [{ ...task, status: 'error', error: 'HTTP 502 bad gateway', outputImages: [] }],
    detailTaskId: task.id,
  })

  await act(async () => root.render(<DetailModal />))

  expect(document.body.textContent).toContain('HTTP 502 bad gateway')
})

it('画布入选的详情标出画布', async () => {
  useStore.setState({
    tasks: [task],
    detailTaskId: task.id,
    platformGenerations: [
      {
        id: task.id,
        record: { source: { kind: 'canvas' }, status: 'queued' },
        fetchedAt: 1,
      },
    ] as never,
  })
  await act(async () => root.render(<DetailModal />))
  expect(document.body.textContent).toContain('画布')
})

it('云端镜下来的卡：来源写 provider 与模型，不拿「未知」凑数', async () => {
  useStore.setState({
    tasks: [{ ...task, apiModel: 'gpt-image-2.5-flare', cloudProvider: 'openai-compat' }],
    detailTaskId: task.id,
  })

  await act(async () => root.render(<DetailModal />))

  const text = document.body.textContent ?? ''
  expect(text).toContain('OpenAI · gpt-image-2.5-flare')
  expect(text).not.toContain('未知')
})

it('来源里的模型写渠道 label，不写模型 id', async () => {
  setChannels([
    {
      id: 'openai-images',
      kind: 'openai-queue',
      label: 'OpenAI',
      models: [
        {
          id: 'gpt-image-2.5-flare',
          label: 'GPT Image 2.5 Flare',
          capabilities: ['generate'],
        },
      ],
      defaults: {},
    },
  ])
  useStore.setState({
    tasks: [
      {
        ...task,
        apiProvider: 'openai',
        apiProfileId: 'openai-images',
        apiProfileName: 'OpenAI',
        apiModel: 'gpt-image-2.5-flare',
      },
    ],
    detailTaskId: task.id,
  })

  await act(async () => root.render(<DetailModal />))

  const text = document.body.textContent ?? ''
  expect(text).toContain('OpenAI · OpenAI · GPT Image 2.5 Flare')
  expect(text).not.toContain('gpt-image-2.5-flare')
  const sourceLabel = Array.from(document.querySelectorAll('span')).find(
    (el) => el.textContent === '来源',
  )
  expect(sourceLabel?.parentElement?.querySelector('svg')).not.toBeNull()
})

it('未保存具体错误时，说明原因缺失并复制可定位的任务信息', async () => {
  useStore.setState({
    tasks: [
      {
        ...task,
        status: 'error',
        error: '   ',
        bffRequestId: 'queue-request-1',
        apiModel: 'gpt-image-2.5-flare',
        outputImages: [],
      },
    ],
    detailTaskId: task.id,
  })
  await act(async () => root.render(<DetailModal />))
  expect(document.body.textContent).toContain('未记录具体失败原因')
  const copy = document.body.querySelector<HTMLButtonElement>('[aria-label="复制完整报错"]')!
  await act(async () => copy.click())
  expect(JSON.parse(copyTextToClipboard.mock.calls[0]![0])).toMatchObject({
    message: expect.stringContaining('未记录具体失败原因'),
    taskId: task.id,
    requestId: 'queue-request-1',
    model: 'gpt-image-2.5-flare',
    status: 'error',
    createdAt: new Date(task.createdAt).toISOString(),
  })
})

it('复制保留完整上游报错和错误分类', async () => {
  const upstream = 'HTTP 502 bad gateway\nrequest_id: upstream-request-1'
  useStore.setState({
    tasks: [
      { ...task, status: 'error', error: upstream, errorCode: 'upstream_error', outputImages: [] },
    ],
    detailTaskId: task.id,
  })
  await act(async () => root.render(<DetailModal />))
  const copy = document.body.querySelector<HTMLButtonElement>('[aria-label="复制完整报错"]')!
  await act(async () => copy.click())
  expect(JSON.parse(copyTextToClipboard.mock.calls[0]![0])).toMatchObject({
    message: upstream,
    errorType: 'upstream_error',
    taskId: task.id,
  })
})

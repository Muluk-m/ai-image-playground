import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setSignedIn } from '../../../../auth/loginPrompt'
import { CanvasDoc } from '../../../../features/canvas/lib/canvasDoc'
import { retainCanvasInputs } from '../../../../features/canvas/lib/canvasGenerationSink'
import { CanvasEditor, type PlaceholderView } from '../../../../features/canvas/lib/editor'
import { Box } from '../../../../features/canvas/lib/geometry'
import { retryCanvasTask, submitFromCanvas } from '../../../../features/canvas/lib/submitFromCanvas'
import { i18next } from '../../../../i18n'
import { DEFAULT_SETTINGS, normalizeSettings } from '../../../../lib/apiProfiles'
import { setChannels } from '../../../../lib/channels/channelStore'
import type { PublicChannel } from '../../../../lib/channels/types'
import { API_MAX_IMAGES } from '../../../../lib/inputImageLimit'
import { DEFAULT_PARAMS } from '../../../../types'

/**
 * 门禁、扇出、幂等键、overlay 通知、错误码映射都归 `lib/generationJob`（那边有自己的接缝用例）。
 * 这个文件只管画布这一侧：选区变成什么样的请求、重试带回什么。所以走真的分发路径打 stub 过的
 * fetch，不 mock `callImageApi`、也不 mock 门禁。
 */
const QUEUE_CHANNEL: PublicChannel = {
  id: 'queue-channel',
  kind: 'openai-queue',
  label: 'Queue',
  models: [{ id: 'gpt-image-2', label: 'GPT Image 2', capabilities: ['generate'] }],
  defaults: { apiMode: 'images', timeout: 600 },
}

const store = vi.hoisted(() => ({
  settings: {} as unknown,
  params: {} as unknown,
  showToast: vi.fn(),
  setConfirmDialog: vi.fn(),
}))
vi.mock('../../../../store', () => ({
  useStore: {
    getState: () => ({
      settings: store.settings,
      params: store.params,
      showToast: store.showToast,
      setConfirmDialog: store.setConfirmDialog,
    }),
  },
  addCompletedCanvasTask: vi.fn(),
}))

/** 送出去的那几发 submit 请求体。submit 之后的轮询挂着不回，断言只看发了什么。 */
const submitted: Record<string, unknown>[] = []

function stubSubmit(): void {
  submitted.length = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    if (url.endsWith('/submit')) {
      submitted.push(JSON.parse(String(init?.body)))
      return Response.json({ request_id: 'rid-1', status: 'queued', submitted_at: 0 })
    }
    return new Promise<Response>(() => {})
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
  setSignedIn(true)
  store.showToast.mockClear()
  store.setConfirmDialog.mockClear()
  // 份数固定 1：扇出规则有自己的接缝用例，这里只看选区被读成了什么输入。
  store.params = { ...DEFAULT_PARAMS, n: 1 }
  setChannels([QUEUE_CHANNEL])
  store.settings = normalizeSettings({
    ...DEFAULT_SETTINGS,
    profiles: [
      {
        id: QUEUE_CHANNEL.id,
        source: 'builtin-edge',
        channelId: QUEUE_CHANNEL.id,
        selectedModelId: 'gpt-image-2',
      },
    ],
    activeProfileId: QUEUE_CHANNEL.id,
  })
  stubSubmit()
})

/** 并排的几张图各自成为一个输入条目（没有标注跟随）；默认两张。 */
function selectionEditor(count = 2): CanvasEditor {
  const ids = Array.from({ length: count }, (_, index) => String.fromCharCode(97 + index))
  const boxes: Record<string, Box> = Object.fromEntries(
    ids.map((id, index) => [id, new Box(index * 400, 0, 100, 100)]),
  )
  return {
    createPlaceholder: vi.fn(() => 'placeholder-1'),
    updatePlaceholder: vi.fn(),
    getSelectedIds: () => ids,
    getElement: (id: string) => (boxes[id] ? { id, type: 'image' } : undefined),
    getElements: () => ids.map((id) => ({ id, type: 'image' })),
    getElementPageBounds: (id: string) => boxes[id],
    isPlaceholder: () => false,
    getViewportPageBounds: () => new Box(0, 0, 40_000, 4000),
    getOccupiedBounds: () => [],
    toImage: vi.fn(async (ids: string[]) => `data:image/png;base64,${ids[0]}`),
  } as unknown as CanvasEditor
}

describe('选区怎么变成请求', () => {
  it('逐张模式：每张图各起一条任务，只带自己那一张', async () => {
    await submitFromCanvas(selectionEditor(), 'crop to 3:4', { perImage: true })

    await vi.waitFor(() => expect(submitted).toHaveLength(2))
    expect(submitted.map((body) => body.input_images)).toEqual([
      ['data:image/png;base64,a'],
      ['data:image/png;base64,b'],
    ])
    expect(submitted.every((body) => body.output_retention === 'candidate')).toBe(true)
  })

  it('不逐张时选区并成一次多图迭代', async () => {
    await submitFromCanvas(selectionEditor(), 'blend these')

    await vi.waitFor(() => expect(submitted).toHaveLength(1))
    expect(submitted[0]!.input_images).toHaveLength(2)
  })

  it('并成一次时超过参考图上限：先拦下并说明，不栅格化、不提交', async () => {
    const editor = selectionEditor(API_MAX_IMAGES + 1)
    await submitFromCanvas(editor, 'blend these')

    expect(editor.toImage).not.toHaveBeenCalled()
    expect(submitted).toHaveLength(0)
    expect(store.showToast).toHaveBeenCalledWith(
      i18next.t('submit.tooManyInputs', { ns: 'canvas', max: API_MAX_IMAGES }),
      'error',
    )
  })

  it('逐张模式每张各发一次，不受参考图上限影响', async () => {
    await submitFromCanvas(selectionEditor(API_MAX_IMAGES + 1), 'crop', { perImage: true })

    await vi.waitFor(() => expect(submitted).toHaveLength(API_MAX_IMAGES + 1))
  })
})

describe('失败占位框的重试', () => {
  const placeholder = {
    id: 'placeholder-1',
    x: 0,
    y: 0,
    w: 360,
    h: 360,
    status: 'error',
    message: 'failed',
    meta: {
      taskId: 'task-1',
      clientRequestId: 'request-1',
      source: 'builtin-edge',
      prompt: 'draw',
      inputCount: 1,
      params: { ...DEFAULT_PARAMS, n: 1 },
    },
  } satisfies PlaceholderView

  it('原任务的输入图还在内存里：原样带回去重发，旧占位框收掉', async () => {
    retainCanvasInputs('task-1', { inputImageDataUrls: ['data:image/png;base64,kept'] })
    const deleteElement = vi.fn()
    const editor = {
      createPlaceholder: vi.fn(() => 'placeholder-2'),
      updatePlaceholder: vi.fn(),
      deleteElement,
    } as unknown as CanvasEditor

    retryCanvasTask(editor, placeholder)
    await vi.waitFor(() => expect(submitted).toHaveLength(1))
    expect(submitted[0]!.input_images).toEqual(['data:image/png;base64,kept'])

    expect(deleteElement).toHaveBeenCalledWith('placeholder-1')
  })

  it.each([
    { deliveryStatus: 'retryable' },
    { deliveryPending: true },
  ] as const)('已完成的任务取图又失败时继续保留原框和队列号，不发新的生成请求 (%o)', async (savedDelivery) => {
    const editor = new CanvasEditor(new CanvasDoc())
    const id = editor.createPlaceholder(
      { x: 0, y: 0, w: 360, h: 360 },
      {
        ...placeholder.meta,
        ...savedDelivery,
        bffRequestId: 'rid-original',
      },
    )
    editor.updatePlaceholder(id, { status: 'error', meta: { activity: { phase: 'failed' } } })
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 503 }))
    const failed = editor.getPlaceholder(id)!
    retryCanvasTask(editor, failed)
    retryCanvasTask(editor, failed)
    await vi.waitFor(() => expect(editor.getPlaceholder(id)?.status).toBe('error'))
    expect(editor.getPlaceholder(id)?.meta.deliveryStatus).toBe('retryable')
    expect(fetch).toHaveBeenCalledTimes(1)
    const url = new URL(String(fetch.mock.calls[0]?.[0]), 'https://app.example.com')
    expect(url.pathname).toBe('/v1/queue/requests/rid-original')
  })

  it('原图不存在时只允许明确确认后新建画布任务', async () => {
    const editor = new CanvasEditor(new CanvasDoc())
    const id = editor.createPlaceholder(
      { x: 0, y: 0, w: 360, h: 360 },
      {
        ...placeholder.meta,
        inputCount: 0,
        deliveryStatus: 'retryable',
        bffRequestId: 'rid-missing',
      },
    )
    editor.updatePlaceholder(id, { status: 'error', meta: { activity: { phase: 'failed' } } })
    const fetch = vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (new URL(url, 'https://app.example.com').pathname.endsWith('/rid-missing'))
        return Response.json({ error: 'task_not_found' }, { status: 404 })
      if (url.endsWith('/submit')) {
        submitted.push(JSON.parse(String(init?.body)))
        return Response.json({ request_id: 'rid-new', status: 'queued' })
      }
      return new Promise<Response>(() => {})
    })

    retryCanvasTask(editor, editor.getPlaceholder(id)!)
    await vi.waitFor(() => expect(editor.getPlaceholder(id)?.message).toBe('原结果已无法取回'))
    expect(store.setConfirmDialog).not.toHaveBeenCalled()
    retryCanvasTask(editor, editor.getPlaceholder(id)!)
    const confirmation = store.setConfirmDialog.mock.calls[0]?.[0]
    expect(confirmation?.confirmText).toBe('重新生成')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(submitted).toHaveLength(0)

    confirmation.action()
    await vi.waitFor(() => expect(submitted).toHaveLength(1))
    expect(editor.getPlaceholder(id)).toBeUndefined()
  })

  it('输入图已随页面关闭丢失：明确报错，不静默退化成文生图，也不动旧占位框', () => {
    const deleteElement = vi.fn()
    const createPlaceholder = vi.fn()
    const editor = { createPlaceholder, deleteElement } as unknown as CanvasEditor

    retryCanvasTask(editor, { ...placeholder, meta: { ...placeholder.meta, taskId: 'gone' } })

    expect(store.showToast).toHaveBeenCalledWith(expect.stringContaining('输入图'), 'error')
    expect(createPlaceholder).not.toHaveBeenCalled()
    expect(deleteElement).not.toHaveBeenCalled()
  })

  /**
   * 计费整批的占位框持久化的是整批的 n；换到不计费 / 不支持原生 n 的口径再重试，
   * 同一份参数会扇出成 n 条任务。n 个占位框不能全压在那一个预留框上——那样谁也收不回
   * 自己的结果，用户看到的是一摞重叠的转圈框。
   */
  it('重试扇成多条：每条各占各的位，只有第一条落回预留框', async () => {
    retainCanvasInputs('task-3', { inputImageDataUrls: ['data:image/png;base64,kept'] })
    const doc = new CanvasDoc()
    const editor = new CanvasEditor(doc)
    doc.setViewport(4000, 3000)
    const id = editor.createPlaceholder(
      { x: 0, y: 0, w: 360, h: 360 },
      { ...placeholder.meta, taskId: 'task-3', params: { ...DEFAULT_PARAMS, n: 3 } },
    )

    retryCanvasTask(editor, editor.getPlaceholder(id)!)

    await vi.waitFor(() => expect(submitted).toHaveLength(3))
    const boxes = editor.getPlaceholders().map((one) => new Box(one.x, one.y, one.w, one.h))
    expect(boxes).toHaveLength(3)
    for (const [index, box] of boxes.entries()) {
      for (const other of boxes.slice(index + 1)) expect(box.collides(other)).toBe(false)
    }
    // 用户点重试的那个框仍然是这一批的落点。
    expect(boxes.some((box) => box.x === 0 && box.y === 0)).toBe(true)
  })
})

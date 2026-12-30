// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import type {
  AgentConversationView,
  AgentTurnEvent,
  AgentTurnReference,
} from '@image-playground/shared'
import { AGENT_TURN_MAX_INLINE_REFERENCES, encodeAgentFrame } from '@image-playground/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PANEL_MIN_WIDTH } from '../../../features/agent/agentStyles'
import * as historyCache from '../../../features/agent/lib/conversationCache'
import { conversationCache } from '../../../features/agent/lib/conversationCache'
import { DraftSession } from '../../../features/agent/lib/drafts'
import { setFollowUpReaderForTesting } from '../../../features/agent/lib/followUps'
import {
  agentActivityPhase,
  answerableClarificationId,
  conversationStarted,
} from '../../../features/agent/lib/panelMessages'
import * as turnSubmission from '../../../features/agent/lib/turnSubmission'
import { retryUnsent, unsentRetryAvailable, useAgentStore } from '../../../features/agent/store'
import { scopedStorageName, setClientStorageScope } from '../../../lib/authScope'
import { _setRuntimeConfigForTesting } from '../../../lib/runtimeConfig'

const CONVERSATION = 'conversation-1'

function frames(...events: AgentTurnEvent[]): string {
  return events.map((event, index) => encodeAgentFrame(index + 1, event)).join('')
}

/** 逐块投喂，把「一帧被拆到两个 chunk 里」这件事也走一遍。 */
function sseResponse(payload: string, chunkSize = 7): Response {
  const encoder = new TextEncoder()
  let offset = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= payload.length) {
        controller.close()
        return
      }
      controller.enqueue(encoder.encode(payload.slice(offset, offset + chunkSize)))
      offset += chunkSize
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

const TURN_START: AgentTurnEvent = { type: 'turnStart', turnId: 'turn-1', userMessageId: 'user-1' }
const ASSISTANT_START: AgentTurnEvent = { type: 'assistantStart', messageId: 'assistant-1' }
const TURN_END: AgentTurnEvent = {
  type: 'turnEnd',
  turnId: 'turn-1',
  durationMs: 1200,
  stopReason: 'completed',
  usage: null,
}

function turnStream(...events: AgentTurnEvent[]): Response {
  return sseResponse(frames(...events))
}

let turnResponse: () => Response | Promise<Response>
let messagesResponse: () => Response | Promise<Response>
let conversationsResponse: () => Response
let deleteResponse: () => Response
let withdrawalResponse: () => Response

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input)
  if (url.endsWith('/api/agent/conversations') && init?.method === 'POST') {
    return Response.json({
      conversation: { id: CONVERSATION, title: '', createdAt: 1, updatedAt: 1 },
    })
  }
  if (init?.method === 'DELETE') return deleteResponse()
  if (url.endsWith('/api/agent/conversations')) return conversationsResponse()
  if (url.includes('/submissions/') && (url.endsWith('/withdraw') || url.endsWith('/reconcile')))
    return withdrawalResponse()
  if (url.includes('/submissions/')) return Response.json({ receipt: null })
  if (url.includes('/turns')) return turnResponse()
  return messagesResponse()
})

function conversation(id: string, title: string): AgentConversationView {
  return { id, title, createdAt: 1, updatedAt: 1 }
}

function state() {
  return useAgentStore.getState()
}

beforeEach(() => {
  _setRuntimeConfigForTesting({ bff: { enabled: true, baseUrl: 'http://bff.test' } })
  withdrawalResponse = () =>
    Response.json({
      receipt: { state: 'cancelled', queued: { id: 'user-1', text: '', createdAt: 1 } },
    })
  vi.stubGlobal('fetch', fetchMock)
  localStorage.clear()
  setClientStorageScope(crypto.randomUUID())
  turnResponse = () => turnStream(TURN_START)
  messagesResponse = () => Response.json({ messages: [], activeTurn: null, turns: [] })
  conversationsResponse = () => Response.json({ conversations: [] })
  deleteResponse = () => Response.json({ ok: true })
  useAgentStore.setState({
    conversationId: null,
    conversations: [],
    messages: [],
    turn: 'idle',
    stopping: false,
    reconnecting: false,
    activeTurn: null,
    turns: {},
    queue: [],
    error: null,
    loaded: false,
    returnedMessagesPending: false,
    returnedMessagesError: null,
    historyCached: false,
    historyLoading: false,
    historyFailed: false,
  })
})

afterEach(() => {
  setFollowUpReaderForTesting(null)
  setClientStorageScope(null)
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('一轮对话', () => {
  it('把逐字增量拼成助手回复，轮结束后回到 idle', async () => {
    turnResponse = () =>
      turnStream(
        TURN_START,
        ASSISTANT_START,
        { type: 'textDelta', messageId: 'assistant-1', delta: '好的，' },
        { type: 'textDelta', messageId: 'assistant-1', delta: '我把背景换成浅木色' },
        TURN_END,
      )

    const sending = state().send('把背景换成浅木色')
    expect(state().turn).toBe('running')
    await sending

    expect(state().turn).toBe('idle')
    expect(state().messages).toEqual([
      {
        kind: 'text',
        id: 'user-1',
        turnId: 'turn-1',
        role: 'user',
        text: '把背景换成浅木色',
        streaming: false,
      },
      {
        kind: 'text',
        id: 'assistant-1',
        turnId: 'turn-1',
        role: 'assistant',
        text: '好的，我把背景换成浅木色',
        streaming: false,
      },
    ])
  })

  it('开新会话时先建会话并记住它', async () => {
    turnResponse = () => turnStream(TURN_START, TURN_END)

    await state().send('第一句')

    expect(state().conversationId).toBe(CONVERSATION)
    expect(localStorage.getItem(scopedStorageName('image-playground.agent_conversation_id'))).toBe(
      CONVERSATION,
    )
    expect(fetchMock.mock.calls[0]![0]).toBe('http://bff.test/api/agent/conversations')
  })

  it('错误事件让这一轮失败并撤掉半截的回复', async () => {
    turnResponse = () =>
      turnStream(TURN_START, ASSISTANT_START, {
        type: 'turnEnd',
        turnId: 'turn-1',
        durationMs: 8,
        stopReason: 'failed',
        error: 'agent_upstream_error',
        usage: null,
      })

    await state().send('把背景换成浅木色')

    expect(state().turn).toBe('failed')
    expect(state().error).toBe('对话模型调用失败，请稍后重试。')
    expect(state().errorDiagnostic).toMatchObject({
      code: 'agent_upstream_error',
      turnId: 'turn-1',
      conversationId: CONVERSATION,
    })
    expect(state().messages.map((message) => message.kind === 'text' && message.role)).toEqual([
      'user',
    ])
  })

  it('停止的轮留下说了一半的回复并记为已停止，刷新读回来还是同一个样子', async () => {
    turnResponse = () =>
      turnStream(
        TURN_START,
        ASSISTANT_START,
        { type: 'textDelta', messageId: 'assistant-1', delta: '好的，我先' },
        { type: 'turnEnd', turnId: 'turn-1', durationMs: 900, stopReason: 'aborted', usage: null },
      )

    await state().send('画一只猫')

    const live = { messages: state().messages, turns: state().turns }
    expect(state().turn).toBe('idle')
    expect(state().error).toBeNull()
    expect(live.messages.map((message) => message.kind === 'text' && message.text)).toEqual([
      '画一只猫',
      '好的，我先',
    ])
    expect(live.turns['turn-1']).toMatchObject({ stopReason: 'aborted' })

    messagesResponse = () =>
      Response.json({
        messages: [
          {
            id: 'user-1',
            turnId: 'turn-1',
            role: 'user',
            content: [{ type: 'text', text: '画一只猫' }],
            createdAt: 1,
          },
          {
            id: 'assistant-1',
            turnId: 'turn-1',
            role: 'assistant',
            content: [{ type: 'text', text: '好的，我先' }],
            createdAt: 2,
          },
        ],
        activeTurn: null,
        turns: [{ turnId: 'turn-1', durationMs: 900, stopReason: 'aborted' }],
      })
    await state().selectConversation(CONVERSATION)

    expect(state().messages).toEqual(live.messages)
    expect(state().turns).toEqual(live.turns)
  })

  it('断线续播期间标出正在重连，接上后撤掉', async () => {
    // 起轮那条流读完 turnStart 就被掐断；续播请求由用例决定何时接上。
    const dropped = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frames(TURN_START)))
      },
      pull(controller) {
        controller.error(new Error('network dropped'))
      },
    })
    let reconnect!: (response: Response) => void
    const resumed = new Promise<Response>((resolve) => {
      reconnect = resolve
    })
    let calls = 0
    turnResponse = () => {
      calls += 1
      return calls === 1 ? new Response(dropped) : resumed
    }

    const sending = state().send('把背景换成浅木色')
    await vi.waitFor(() => expect(state().reconnecting).toBe(true))
    expect(state().turn).toBe('running')

    reconnect(turnStream(TURN_START, TURN_END))
    await sending

    expect(state().reconnecting).toBe(false)
    expect(state().turn).toBe('idle')
  })

  it('断线中途被重置的旧轮留下的重连标记，不会挂到下一轮上', async () => {
    // 旧跟随者被重置后它的收尾不再写回，面板上残留着 reconnecting=true。
    useAgentStore.setState({ reconnecting: true })
    let finish!: (response: Response) => void
    turnResponse = () =>
      new Promise<Response>((resolve) => {
        finish = resolve
      })

    const sending = state().send('把背景换成浅木色')
    expect(state().turn).toBe('running')
    expect(state().reconnecting).toBe(false)

    await vi.waitFor(() => expect(finish).toBeDefined())
    finish(turnStream(TURN_START, TURN_END))
    await sending
    expect(state().reconnecting).toBe(false)
  })

  it('空白消息不发', async () => {
    await state().send('   ')

    expect(fetchMock).not.toHaveBeenCalled()
    expect(state().turn).toBe('idle')
  })

  it('受理后的消息保留已确认媒体身份，不再依赖会被清理的本机附件', async () => {
    const references: AgentTurnReference[] = [
      { imageId: 'photo', dataUrl: `aip-local:${crypto.randomUUID()}`, name: '产品图' },
    ]
    const prepared: AgentTurnReference[] = [
      { imageId: 'photo', mediaId: crypto.randomUUID(), name: '产品图' },
    ]
    const capture = turnSubmission.captureTurnSubmission
    vi.spyOn(turnSubmission, 'captureTurnSubmission').mockImplementationOnce((input) => {
      const captured = capture(input)
      return { ...captured, prepare: async () => ({ ...captured.snapshot, references: prepared }) }
    })
    turnResponse = () => turnStream(TURN_START, TURN_END)

    await state().send('加背景', references)

    expect(state().messages.find((message) => message.id === 'user-1')).toMatchObject({
      references: prepared,
    })
  })

  it('参考图准备失败时退出发送中，保留原消息和参考图供重试', async () => {
    const capture = turnSubmission.captureTurnSubmission
    vi.spyOn(turnSubmission, 'captureTurnSubmission').mockImplementationOnce((input) => ({
      ...capture(input),
      prepare: async () => {
        throw new Error('media_upload_failed')
      },
    }))
    const references = [{ imageId: 'fabric', dataUrl: 'data:image/png;base64,aGk=' }]
    const session = new DraftSession(`prepare-failure:${crypto.randomUUID()}`)
    await session.ready
    session.update({
      prompt: '改这块面料',
      references: references.map(({ imageId, ...reference }) => ({ id: imageId, ...reference })),
      submission: {
        id: 'client-1',
        text: '改这块面料',
        references,
        mode: 'image',
        clarificationAnswer: false,
      },
    })
    await state().submitDraft({
      session,
      snapshot: session.getSnapshot().draft,
      mode: 'image',
      onConsumed: () => {},
      onNotice: () => {},
    })

    expect(state().turn).toBe('failed')
    expect(agentActivityPhase(state())).toBeNull()
    expect(state().messages).toEqual([])
    expect(state().error).toBe('有几张图还没能上传到云端，这一轮没有发出。请重试，草稿已保留。')
    expect(state().errorDiagnostic).toMatchObject({ message: 'media_upload_failed' })
    expect(session.getSnapshot().submitting).toBe(false)
    expect(session.getSnapshot().draft.submission).toMatchObject({
      id: 'client-1',
      text: '改这块面料',
      references,
    })
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/turns'))).toBe(false)

    turnResponse = () => turnStream(TURN_START, TURN_END)
    await state().send('改这块面料', references)
    expect(state().turn).toBe('idle')
  })

  it('等待参考图时中止，随后上传失败也按已中止收尾', async () => {
    const capture = turnSubmission.captureTurnSubmission
    let rejectUpload!: (error: Error) => void
    vi.spyOn(turnSubmission, 'captureTurnSubmission').mockImplementationOnce((input) => ({
      ...capture(input),
      prepare: () =>
        new Promise((_, reject) => {
          rejectUpload = reject
        }),
    }))
    const sending = state().send('修改面料')
    await vi.waitFor(() => expect(rejectUpload).toBeDefined())
    await state().abort()
    rejectUpload(new Error('media_upload_failed'))

    expect(await sending).toBe('cancelled')
    expect(state().turn).toBe('idle')
    expect(state().stopping).toBe(false)
    expect(state().error).toBeNull()
  })

  it('云端媒体换不上、只能内联的张数超过上限时当场打回，不发注定被拒的请求', async () => {
    // 画布上圈了几十张，发送前媒体上传没成（422、离线……）：它们只能内联，服务端只收
    // AGENT_TURN_MAX_INLINE_REFERENCES 张。照发就是几十 MB 传几分钟再被 4xx 打回。
    // 这一轮若真被发出去，服务端会当场打回；流给全，免得失败表现成用例超时。
    turnResponse = () => turnStream(TURN_START, TURN_END)
    const references = Array.from(
      { length: AGENT_TURN_MAX_INLINE_REFERENCES + 1 },
      (_, at): AgentTurnReference => ({
        imageId: `canvas-${at}`,
        dataUrl: 'data:image/png;base64,aGk=',
      }),
    )

    await state().send('都换成夜景', references)

    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/turns'))).toBe(false)
    expect(state().turn).toBe('failed')
    expect(state().error).toBe('有几张图还没能上传到云端，这一轮没有发出。请重试，草稿已保留。')
    expect(state().messages).toEqual([])
  })
})

describe('读回历史', () => {
  it('刷新后读回上次会话的全部消息', async () => {
    localStorage.setItem(scopedStorageName('image-playground.agent_conversation_id'), CONVERSATION)
    messagesResponse = () =>
      Response.json({
        activeTurn: null,
        turns: [],
        messages: [
          {
            id: 'user-1',
            turnId: 'turn-1',
            role: 'user',
            content: [{ type: 'text', text: '第一句' }],
            createdAt: 1,
          },
          {
            id: 'assistant-1',
            turnId: 'turn-1',
            role: 'assistant',
            content: [{ type: 'text', text: '好的' }],
            createdAt: 2,
          },
        ],
      })

    await state().load()

    expect(state().conversationId).toBe(CONVERSATION)
    expect(state().messages).toEqual([
      {
        kind: 'text',
        id: 'user-1',
        turnId: 'turn-1',
        role: 'user',
        text: '第一句',
        streaming: false,
      },
      {
        kind: 'text',
        id: 'assistant-1',
        turnId: 'turn-1',
        role: 'assistant',
        text: '好的',
        streaming: false,
      },
    ])
  })

  it('会话已经不在时忘掉它', async () => {
    localStorage.setItem(scopedStorageName('image-playground.agent_conversation_id'), CONVERSATION)
    messagesResponse = () => new Response('{}', { status: 404 })

    await state().load()

    expect(state().conversationId).toBeNull()
    expect(
      localStorage.getItem(scopedStorageName('image-playground.agent_conversation_id')),
    ).toBeNull()
  })

  it('身份对不上时也忘掉它', async () => {
    localStorage.setItem(scopedStorageName('image-playground.agent_conversation_id'), CONVERSATION)
    messagesResponse = () => new Response('{}', { status: 403 })

    await state().load()

    expect(state().conversationId).toBeNull()
    expect(
      localStorage.getItem(scopedStorageName('image-playground.agent_conversation_id')),
    ).toBeNull()
  })

  it('读不回来但会话还在时留着它并报错', async () => {
    localStorage.setItem(scopedStorageName('image-playground.agent_conversation_id'), CONVERSATION)
    messagesResponse = () => new Response('{}', { status: 400 })

    await state().load()

    expect(state().conversationId).toBe(CONVERSATION)
    expect(localStorage.getItem(scopedStorageName('image-playground.agent_conversation_id'))).toBe(
      CONVERSATION,
    )
    expect(state().error).toBe('对话暂时未能加载，请重新加载。')
  })

  it('网络断了同样留着会话', async () => {
    localStorage.setItem(scopedStorageName('image-playground.agent_conversation_id'), CONVERSATION)
    messagesResponse = () => {
      throw new TypeError('Failed to fetch')
    }

    await state().load()

    expect(state().conversationId).toBe(CONVERSATION)
    expect(state().error).toBe('对话暂时未能加载，请重新加载。')
  })
})

describe('发送反馈', () => {
  it('创建会话期间中止，不提交模型任务且让输入框恢复草稿', async () => {
    let release!: (response: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    )
    const accepted = vi.fn()
    const sending = state().send('还没发出的草稿', [], accepted)
    await state().abort()
    release(Response.json({ conversation: conversation(CONVERSATION, '') }))
    expect(await sending).toBe('cancelled')
    expect(accepted).not.toHaveBeenCalled()
    expect(state().turn).toBe('idle')
    expect(state().stopping).toBe(false)
    expect(state().messages).toEqual([])
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/turns'))).toBe(false)
  })

  it('连续中止只提交一次；网络失败后可再次中止', async () => {
    useAgentStore.setState({
      conversationId: CONVERSATION,
      turn: 'running',
      activeTurn: { turnId: 'turn-1' },
    })
    let reject!: (error: Error) => void
    turnResponse = () =>
      new Promise<Response>((_, fail) => {
        reject = fail
      })
    const stopping = state().abort()
    await state().abort()
    // The durable stop identity commits before the HTTP request is allowed to leave.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    // 没拿到响应的停止会重发同一个请求；一直断网，重发也失败，才报停止失败。
    turnResponse = () => Promise.reject(new TypeError('offline'))
    reject(new TypeError('offline'))
    await stopping
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(state().stopping).toBe(false)
    turnResponse = () => Response.json({ aborted: true })
    await state().abort()
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(state().error).toBeNull()
  })

  it('中止还在路上时发出的那一句静默等它落定，起的是新的一轮', async () => {
    useAgentStore.setState({
      conversationId: CONVERSATION,
      turn: 'running',
      activeTurn: { turnId: 'turn-1' },
    })
    let settleAbort!: (response: Response) => void
    const aborting = new Promise<Response>((resolve) => {
      settleAbort = resolve
    })
    let turnCalls = 0
    turnResponse = () => {
      turnCalls += 1
      return turnCalls === 1 ? aborting : turnStream(TURN_START, TURN_END)
    }
    const stopping = state().abort()
    const sending = state().send('那换成夜景')
    // 中止还没回来：这一句不报错、也不抢跑。
    await vi.waitFor(() => expect(turnCalls).toBe(1))
    settleAbort(Response.json({ aborted: true, returned: [] }))
    await stopping
    // 终帧由流带来；这里直接摆出它落地后的状态。
    useAgentStore.setState({ turn: 'idle', stopping: false, activeTurn: null })
    await sending
    expect(turnCalls).toBe(2)
    expect(state().queue).toEqual([])
    expect(state().error).toBeNull()
  })

  it('中止遇到已结束的轮，按历史恢复结束状态', async () => {
    useAgentStore.setState({
      conversationId: CONVERSATION,
      turn: 'running',
      activeTurn: { turnId: 'turn-1' },
    })
    turnResponse = () => Response.json({ error: 'turn_not_found' }, { status: 404 })
    await state().abort()
    expect(state().turn).toBe('idle')
    expect(state().stopping).toBe(false)
    expect(state().error).toBeNull()
  })

  it('中止遇到已结束的轮时一并撤掉重连提示', async () => {
    useAgentStore.setState({
      conversationId: CONVERSATION,
      turn: 'running',
      reconnecting: true,
      activeTurn: { turnId: 'turn-1' },
    })
    turnResponse = () => Response.json({ error: 'turn_not_found' }, { status: 404 })
    await state().abort()
    expect(state().reconnecting).toBe(false)
  })

  it('发送准备完成前中止，不再向服务端发起轮', async () => {
    useAgentStore.setState({ conversationId: CONVERSATION })
    const sending = state().send('画一只橘猫')
    await state().abort()
    expect(await sending).toBe('cancelled')
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/turns'))).toBe(false)
  })

  it('发送响应尚未到达时保存中止身份，不阻塞退出并取消回执对应的轮', async () => {
    useAgentStore.setState({ conversationId: CONVERSATION })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    withdrawalResponse = () =>
      Response.json({
        receipt: {
          state: 'consumed',
          turnId: 'turn-1',
          queued: { id: 'user-1', text: '', createdAt: 1 },
        },
      })
    let calls = 0
    turnResponse = async () => {
      if (++calls > 1) return Response.json({ aborted: true, returned: [] })
      await gate
      return turnStream(TURN_START, TURN_END)
    }
    const sending = state().send('画一只橘猫')
    await vi.waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/turns'))).toBe(true),
    )
    await state().abort()
    const phaseAfterClick = agentActivityPhase(state())
    release()
    await sending
    expect(phaseAfterClick).toBeNull()
    expect(state().turn).toBe('idle')
    await vi.waitFor(() => expect(state().returnedMessagesPending).toBe(false))
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/turn-1/abort')),
    ).toHaveLength(1)
  })

  it('服务端拒绝中止时保留运行状态并提供重试提示', async () => {
    useAgentStore.setState({
      conversationId: CONVERSATION,
      turn: 'running',
      activeTurn: { turnId: 'turn-1' },
    })
    turnResponse = () => Response.json({ error: 'unavailable' }, { status: 503 })
    await state().abort()
    expect(state().turn).toBe('running')
    expect(state().error).toContain('中止未成功')
    expect(state().returnedMessagesError).toBe('stop_failed')
  })

  it('先上屏的那条就算会话开始了；起轮失败时撤掉它，欢迎页回来', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    turnResponse = async () => {
      await gate
      return new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 })
    }

    const sending = state().send('画一只橘猫')
    await Promise.resolve()
    expect(conversationStarted(state().messages)).toBe(true)

    release()
    await sending
    expect(state().turn).toBe('failed')
    expect(state().messages).toEqual([])
    expect(conversationStarted(state().messages)).toBe(false)
  })

  it('自动速度重试不受之后手动改档影响', async () => {
    const previous = state().thinkingDepth
    try {
      useAgentStore.setState({ thinkingDepth: 'auto' })
      turnResponse = () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 })
      await state().send('先规划画面再写分镜')
      useAgentStore.setState({ thinkingDepth: 'fast' })
      turnResponse = () => turnStream(TURN_START, TURN_END)
      retryUnsent()
      await vi.waitFor(() => {
        const sent = fetchMock.mock.calls.filter(
          ([url, init]) => /\/turns$/.test(String(url)) && init?.method === 'POST',
        )
        expect(sent).toHaveLength(2)
        for (const [, init] of sent) {
          const { params } = JSON.parse(String(init?.body))
          expect(params.autoThinking).toBe(true)
          expect(params.thinkingDepth).toBeUndefined()
        }
      })
    } finally {
      useAgentStore.setState({ thinkingDepth: previous })
    }
  })

  it('没收下的那条点「重试」沿用原来的消息 id，服务端其实收下过也认得出是同一条', async () => {
    turnResponse = () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 })
    await state().send('画一只橘猫')
    expect(unsentRetryAvailable(state().error)).toBe(true)

    // 失败后用户改了思考深度：重试的仍是没发出去的那一条，参数不跟着变。
    const before = state().thinkingDepth
    useAgentStore.setState({ thinkingDepth: before === 'deep' ? 'fast' : 'deep' })
    turnResponse = () => turnStream(TURN_START, TURN_END)
    retryUnsent()
    const turnBodies = () =>
      fetchMock.mock.calls
        .filter(([url, init]) => /\/turns$/.test(String(url)) && init?.method === 'POST')
        .map(
          ([, init]) =>
            JSON.parse(String(init?.body)) as {
              clientMessageId?: string
              params?: { thinkingDepth?: string }
            },
        )
    await vi.waitFor(() => expect(turnBodies()).toHaveLength(2))
    const [first, second] = turnBodies()
    expect(first?.clientMessageId).toEqual(expect.any(String))
    expect(second?.clientMessageId).toBe(first?.clientMessageId)
    expect(first?.params?.thinkingDepth).toBe(before)
    expect(second?.params).toEqual(first?.params)
  })

  it('敲下回车消息立刻上屏，turnStart 到了换成服务端的 id', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    turnResponse = async () => {
      await gate
      return turnStream(TURN_START, TURN_END)
    }

    const references = [{ imageId: 'outfit', dataUrl: 'data:image/png;base64,AQID' }]
    const sending = state().send('[image 1]把背景换成浅木色', references)
    await Promise.resolve()
    expect(state().turn).toBe('running')
    expect(state().activeTurn).toBeNull()
    expect(agentActivityPhase(state())).toBe('sending')
    const pending = state().messages.filter((one) => one.kind === 'text' && one.pending)
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      role: 'user',
      text: '[image 1]把背景换成浅木色',
      references,
    })

    release()
    await sending
    expect(state().messages.map((one) => one.id)).toEqual(['user-1'])
    expect(state().messages.some((one) => one.kind === 'text' && one.pending)).toBe(false)
    expect(state().messages[0]).toMatchObject({ references })
  })
})

describe('面板宽度', () => {
  it('拖过的宽度夹在最窄与视口六成之间并记进 localStorage', () => {
    vi.stubGlobal('innerWidth', 1000)
    state().setPanelWidth(100)
    expect(state().panelWidth).toBe(PANEL_MIN_WIDTH)
    state().setPanelWidth(5000)
    expect(state().panelWidth).toBe(600)
    state().setPanelWidth(420.4)
    expect(state().panelWidth).toBe(420)
    expect(localStorage.getItem('image-playground.agent_panel_width')).toBe('420')
  })
})

describe('会话列表', () => {
  it('读回当前身份名下的会话', async () => {
    conversationsResponse = () =>
      Response.json({
        conversations: [conversation('c-2', '第二件事'), conversation('c-1', '第一件事')],
      })

    await state().load()

    expect(state().conversations.map((one) => one.title)).toEqual(['第二件事', '第一件事'])
  })

  it('切到另一个会话时读它的消息并记住它', async () => {
    messagesResponse = () =>
      Response.json({
        activeTurn: null,
        turns: [],
        messages: [
          {
            id: 'user-9',
            turnId: 'turn-9',
            role: 'user',
            content: [{ type: 'text', text: '上周那套图' }],
            createdAt: 1,
          },
        ],
      })

    await state().selectConversation('c-2')

    expect(state().conversationId).toBe('c-2')
    expect(state().messages.map((message) => message.kind === 'text' && message.text)).toEqual([
      '上周那套图',
    ])
    expect(localStorage.getItem(scopedStorageName('image-playground.agent_conversation_id'))).toBe(
      'c-2',
    )
  })

  it('删掉当前会话后回到空白的新会话', async () => {
    useAgentStore.setState({
      conversationId: 'c-1',
      conversations: [conversation('c-1', '试错的一轮'), conversation('c-2', '留着的')],
      messages: [
        {
          kind: 'text',
          id: 'user-1',
          turnId: 'turn-1',
          role: 'user',
          text: '试试',
          streaming: false,
        },
      ],
    })
    localStorage.setItem(scopedStorageName('image-playground.agent_conversation_id'), 'c-1')

    await state().deleteConversation('c-1')

    expect(state().conversations.map((one) => one.id)).toEqual(['c-2'])
    expect(state().conversationId).toBeNull()
    expect(state().messages).toEqual([])
    expect(
      localStorage.getItem(scopedStorageName('image-playground.agent_conversation_id')),
    ).toBeNull()
  })

  it('删掉别的会话不动当前这个', async () => {
    useAgentStore.setState({
      conversationId: 'c-1',
      conversations: [conversation('c-1', '当前'), conversation('c-2', '另一个')],
      messages: [
        {
          kind: 'text',
          id: 'user-1',
          turnId: 'turn-1',
          role: 'user',
          text: '试试',
          streaming: false,
        },
      ],
    })

    await state().deleteConversation('c-2')

    expect(state().conversations.map((one) => one.id)).toEqual(['c-1'])
    expect(state().conversationId).toBe('c-1')
    expect(state().messages).toHaveLength(1)
  })

  it('第二轮之后不再重拉列表', async () => {
    turnResponse = () => turnStream(TURN_START, TURN_END)
    await state().send('第一句')
    const afterFirst = fetchMock.mock.calls.length

    await state().send('第二句')

    const listCalls = fetchMock.mock.calls
      .slice(afterFirst)
      .filter(([input]) => String(input).endsWith('/api/agent/conversations'))
    expect(listCalls).toEqual([])
  })

  it('开新会话只清空当前，不建空会话', async () => {
    useAgentStore.setState({
      conversationId: 'c-1',
      messages: [
        {
          kind: 'text',
          id: 'user-1',
          turnId: 'turn-1',
          role: 'user',
          text: '试试',
          streaming: false,
        },
      ],
    })
    localStorage.setItem(scopedStorageName('image-playground.agent_conversation_id'), 'c-1')

    state().startNewConversation()

    expect(state().conversationId).toBeNull()
    expect(state().messages).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('下一句', () => {
  it('这一轮说完后把句子写到这一轮上', async () => {
    setFollowUpReaderForTesting(async () => ['再出一版夜景。', '换成方形。'])
    turnResponse = () =>
      turnStream(
        TURN_START,
        ASSISTANT_START,
        { type: 'textDelta', messageId: 'assistant-1', delta: '好' },
        TURN_END,
      )

    await state().send('画一张海报')

    await vi.waitFor(() =>
      expect(state().turns['turn-1']?.followUps).toEqual(['再出一版夜景。', '换成方形。']),
    )
  })

  it('澄清收尾不问下一句', async () => {
    const read = vi.fn(async () => ['不该出现'])
    setFollowUpReaderForTesting(read)
    turnResponse = () =>
      turnStream(
        TURN_START,
        {
          type: 'clarification',
          messageId: 'clarify-1',
          question: '要哪种？',
          options: ['夜景'],
        },
        TURN_END,
      )

    await state().send('画一张')

    expect(state().turn).toBe('idle')
    expect(read).not.toHaveBeenCalled()
  })
})

describe('限流', () => {
  it('被拦下时给一句可读提示', async () => {
    turnResponse = () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 })

    await state().send('再来一张')

    expect(state().turn).toBe('failed')
    expect(state().error).toBe('发送太频繁，稍后再试')
  })
})

describe('澄清', () => {
  const CLARIFICATION: AgentTurnEvent = {
    type: 'clarification',
    messageId: 'clarify-1',
    question: '要哪种风格？',
    options: ['写实照片', '扁平插画'],
  }

  const CARD = {
    kind: 'clarification',
    id: 'clarify-1',
    turnId: 'turn-1',
    question: '要哪种风格？',
    options: ['写实照片', '扁平插画'],
  }

  it('这一轮以单选收尾，用户选的那一项开启下一轮', async () => {
    turnResponse = () => turnStream(TURN_START, CLARIFICATION, TURN_END)

    await state().send('给我画个杯子')

    expect(state().turn).toBe('idle')
    expect(state().messages).toEqual([
      {
        kind: 'text',
        id: 'user-1',
        turnId: 'turn-1',
        role: 'user',
        text: '给我画个杯子',
        streaming: false,
      },
      CARD,
    ])
    expect(answerableClarificationId(state().messages)).toBe('clarify-1')

    turnResponse = () =>
      turnStream(
        { type: 'turnStart', turnId: 'turn-2', userMessageId: 'user-2' },
        { type: 'assistantStart', messageId: 'assistant-2' },
        { type: 'textDelta', messageId: 'assistant-2', delta: '好的' },
        { type: 'turnEnd', turnId: 'turn-2', durationMs: 5, stopReason: 'completed', usage: null },
      )

    await state().send('写实照片')

    expect(state().messages).toEqual([
      {
        kind: 'text',
        id: 'user-1',
        turnId: 'turn-1',
        role: 'user',
        text: '给我画个杯子',
        streaming: false,
      },
      CARD,
      {
        kind: 'text',
        id: 'user-2',
        turnId: 'turn-2',
        role: 'user',
        text: '写实照片',
        streaming: false,
      },
      {
        kind: 'text',
        id: 'assistant-2',
        turnId: 'turn-2',
        role: 'assistant',
        text: '好的',
        streaming: false,
      },
    ])
    // 后面已经有用户消息了，这条澄清作过答。
    expect(answerableClarificationId(state().messages)).toBeNull()
  })
})

describe('发送确认', () => {
  it('忙时发送携带引用，拒收时不清草稿也不结束正在运行的轮', async () => {
    useAgentStore.setState({
      conversationId: CONVERSATION,
      turn: 'running',
      activeTurn: { turnId: 'turn-1' },
    })
    turnResponse = () => new Response(null, { status: 409 })
    const accepted = vi.fn()
    const references = [{ imageId: 'new-image', dataUrl: 'data:image/png;base64,aGk=' }]
    await state().send('修改这张', references, accepted)
    expect(accepted).not.toHaveBeenCalled()
    expect(state().turn).toBe('running')
    expect(state().error).toContain('草稿已保留')
    const request = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]!
    expect(JSON.parse(String(request[1]?.body)).references).toEqual(references)
    turnResponse = () =>
      Response.json(
        {
          queued: {
            id: 'queue-1',
            clientMessageId: 'client-1',
            text: '修改这张',
            referenceCount: 1,
            createdAt: 1,
          },
          state: 'pending',
          turnId: 'turn-1',
        },
        { status: 202 },
      )
    await state().send('修改这张', references, accepted)
    expect(accepted).toHaveBeenCalledOnce()
  })
  it('起轮失败时不确认发送，成功响应后才确认', async () => {
    turnResponse = () => new Response(null, { status: 429 })
    const accepted = vi.fn()
    await state().send('画一只猫', [], accepted)
    expect(accepted).not.toHaveBeenCalled()
    turnResponse = () => turnStream(TURN_START, TURN_END)
    await state().send('画一只猫', [], accepted)
    expect(accepted).toHaveBeenCalledOnce()
  })
})

describe('历史读取重试', () => {
  it('失败后仅重读当前会话，期间禁止发送，不新建会话或发起轮', async () => {
    localStorage.setItem(scopedStorageName('image-playground.agent_conversation_id'), CONVERSATION)
    messagesResponse = () => new Response('{}', { status: 503 })
    await state().load()
    expect(state().historyFailed).toBe(true)
    expect(state().conversationId).toBe(CONVERSATION)
    const calls = fetchMock.mock.calls.length
    await state().send('草稿不能误发')
    expect(fetchMock).toHaveBeenCalledTimes(calls)
    messagesResponse = () => Response.json({ messages: [], activeTurn: null, turns: [] })
    await state().retryHistory()
    expect(state().historyFailed).toBe(false)
    expect(state().historyLoading).toBe(false)
    expect(state().error).toBeNull()
    expect(state().conversationId).toBe(CONVERSATION)
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })
})

describe('本地对话缓存', () => {
  const cached = {
    messages: [
      {
        kind: 'text' as const,
        id: 'cached',
        turnId: 'old',
        role: 'assistant' as const,
        text: '已缓存的回复',
        streaming: false,
      },
    ],
    turns: {},
  }
  const remote = () =>
    Response.json({
      messages: [
        {
          id: 'latest',
          turnId: 'new',
          role: 'assistant',
          content: [{ type: 'text', text: '服务器最新回复' }],
        },
      ],
      activeTurn: null,
      turns: [],
    })

  it('opens local history before a delayed server response, then replaces it without duplicates', async () => {
    await conversationCache(CONVERSATION).write(cached)
    let finish!: (response: Response) => void
    messagesResponse = () =>
      new Promise((resolve) => {
        finish = resolve
      })
    const opening = state().selectConversation(CONVERSATION)
    await vi.waitFor(() => expect(state().messages).toEqual(cached.messages))
    expect(state().historyCached).toBe(true)
    expect(state().historyLoading).toBe(true)
    const calls = fetchMock.mock.calls.length
    await state().send('不要在同步之前发送')
    await state().confirmPrompt('cached', '不要生成')
    expect(await state().retry('cached')).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(calls)
    finish(remote())
    await opening
    expect(state().historyCached).toBe(false)
    expect(state().historyLoading).toBe(false)
    expect(state().messages).toHaveLength(1)
    expect(state().messages[0]).toMatchObject({ text: '服务器最新回复' })
    await vi.waitFor(async () =>
      expect((await conversationCache(CONVERSATION).read())?.messages).toEqual(state().messages),
    )
  })

  it('keeps cached history readable on network failure and refreshes it on retry', async () => {
    await conversationCache(CONVERSATION).write(cached)
    messagesResponse = () => Promise.reject(new TypeError('offline'))
    await state().selectConversation(CONVERSATION)
    await vi.waitFor(() => expect(state().messages).toEqual(cached.messages))
    expect(state().historyFailed).toBe(true)
    expect(state().historyCached).toBe(true)
    messagesResponse = remote
    await state().retryHistory()
    expect(state().historyFailed).toBe(false)
    expect(state().historyCached).toBe(false)
    expect(state().messages[0]).toMatchObject({ text: '服务器最新回复' })
  })

  it.each([
    403, 404,
  ])('removes a cached conversation when the server returns %s', async (status) => {
    await conversationCache(CONVERSATION).write(cached)
    messagesResponse = () => new Response('{}', { status })
    await state().selectConversation(CONVERSATION)
    await vi.waitFor(async () => expect(await conversationCache(CONVERSATION).read()).toBeNull())
    expect(state().messages).toEqual([])
    expect(state().historyCached).toBe(false)
  })

  it('ignores a delayed reply from a conversation that has been switched away', async () => {
    await conversationCache(CONVERSATION).write(cached)
    let finish!: (response: Response) => void
    messagesResponse = () =>
      new Promise((resolve) => {
        finish = resolve
      })
    const opening = state().selectConversation(CONVERSATION)
    await vi.waitFor(() => expect(state().historyCached).toBe(true))
    messagesResponse = remote
    await state().selectConversation('second')
    finish(Response.json({ messages: [], turns: [], activeTurn: null }))
    await opening
    expect(state().conversationId).toBe('second')
    expect(state().messages[0]).toMatchObject({ text: '服务器最新回复' })
  })

  it('does not restore history into another account while the request is pending', async () => {
    let finish!: (response: Response) => void
    messagesResponse = () =>
      new Promise((resolve) => {
        finish = resolve
      })
    const opening = state().selectConversation(CONVERSATION)
    setClientStorageScope('new-account')
    finish(remote())
    await opening
    expect(state().messages).toEqual([])
    expect(await conversationCache(CONVERSATION).read()).toBeNull()
  })

  it('never lets a late disk read overwrite a faster network response', async () => {
    const owner = conversationCache(CONVERSATION)
    let read!: (value: typeof cached) => void
    vi.spyOn(historyCache, 'conversationCache').mockReturnValue({
      ...owner,
      read: () =>
        new Promise((resolve) => {
          read = resolve
        }),
    })
    messagesResponse = remote
    await state().selectConversation(CONVERSATION)
    read(cached)
    await Promise.resolve()
    expect(state().historyCached).toBe(false)
    expect(state().messages[0]).toMatchObject({ text: '服务器最新回复' })
  })

  it('does not wait for an unresponsive local database before showing server history', async () => {
    const owner = conversationCache(CONVERSATION)
    vi.spyOn(historyCache, 'conversationCache').mockReturnValue({
      ...owner,
      read: () => new Promise(() => {}),
    })
    messagesResponse = remote
    await state().selectConversation(CONVERSATION)
    expect(state().historyLoading).toBe(false)
    expect(state().messages[0]).toMatchObject({ text: '服务器最新回复' })
  })

  it('uses server tool state instead of preserving a cached confirmation or delivery state', async () => {
    await conversationCache(CONVERSATION).write({
      messages: [
        {
          kind: 'tool',
          id: 'tool',
          turnId: 'old',
          toolCallId: 'call',
          title: '旧结果',
          status: 'succeeded',
          delivery: 'placed',
          artifacts: [],
        },
      ],
      turns: {},
    })
    let finish!: (response: Response) => void
    messagesResponse = () =>
      new Promise((resolve) => {
        finish = resolve
      })
    const opening = state().selectConversation(CONVERSATION)
    await vi.waitFor(() => expect(state().historyCached).toBe(true))
    finish(
      Response.json({
        messages: [
          {
            id: 'tool',
            turnId: 'old',
            role: 'tool',
            content: [
              {
                type: 'toolResult',
                toolCallId: 'call',
                title: '当前草稿',
                status: 'awaiting_confirmation',
                prompt: '最新提示词',
              },
            ],
          },
        ],
        turns: [],
        activeTurn: null,
      }),
    )
    await opening
    expect(state().messages[0]).toMatchObject({
      title: '当前草稿',
      status: 'awaiting_confirmation',
    })
    expect(state().messages[0]).not.toHaveProperty('delivery', 'placed')
  })

  it('saves replies received over the live stream for the next visit', async () => {
    turnResponse = () =>
      turnStream(
        TURN_START,
        ASSISTANT_START,
        { type: 'textDelta', messageId: 'assistant-1', delta: '实时回复也要保存' },
        TURN_END,
      )
    await state().send('你好')
    await vi.waitFor(async () =>
      expect((await conversationCache(CONVERSATION).read())?.messages).toEqual(state().messages),
    )
  })
})

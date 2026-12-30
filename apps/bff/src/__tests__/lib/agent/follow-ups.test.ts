import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { resetTestDatabase } from '@image-playground/db/testing'
import type { AgentMessageView } from '@image-playground/shared'
import { settleAgentBackgroundWorkForTesting } from '../../../modules/agent/contracts'

process.env.DATABASE_URL = await resetTestDatabase('bff_agent_follow_ups')
process.env.PORT = '0'
process.env.AGENT_FOLLOWUP_MODEL = 'fixture-follow-up-model'

const {
  followUpLimitsForTesting,
  followUpSource,
  normalizeFollowUpLines,
  readAgentFollowUps,
  recordAgentFollowUps,
  scheduleAgentFollowUps,
  setFollowUpRetryDelayForTesting,
  suggestFollowUps,
} = await import('../../../lib/agent/follow-ups')
const { ChatTimeoutError, ChatUpstreamError, setChatFetchForTesting } = await import(
  '../../../lib/chatCompletion'
)
const { listAgentTurnSummaries, recordAgentTurnSummary } = await import('../../../modules/agent')
const { appendAgentMessage, createAgentConversation } = await import('../../../modules/agent')
const { close: closeDb, db, schema } = await import('../../../db/client')
const { canvasAdviceQuestion, previousCanvasRun } = await import(
  '../../../lib/agent/canvas-follow-up'
)

function message(role: 'user' | 'assistant', text: string, createdAt: number): AgentMessageView {
  return {
    id: `${role}-${createdAt}`,
    turnId: 'turn-1',
    role,
    content: text ? [{ type: 'text', text }] : [],
    createdAt,
  }
}

async function conversation(): Promise<string> {
  const view = await createAgentConversation({ kind: 'device', deviceId: 'device-abcdefgh' }, '')
  return view.id
}

beforeEach(async () => {
  setFollowUpRetryDelayForTesting(0)
  await db.delete(schema.agent_conversations)
})

afterAll(async () => {
  await closeDb()
})

afterEach(() => setChatFetchForTesting())

it.each([
  '把这张图变成黑白的，可以吗？',
  '帮我给第三格补一只松鼠，可以吗？',
  'Can you turn this image into a watercolor?',
  '把这张图裁剪一下好吗？',
  '把这张图旋转一下好吗？',
  '这张图缩放到一半好吗？',
  '调整这张图的亮度好吗？',
  '第三格里松鼠在哪里？然后把它移到左边。',
  '删除图中背景再告诉我角色在哪里？',
  '第三格裁剪后松鼠在哪？',
  '生成的这张图删掉松鼠后角色在哪？',
  '请放大图中角色再告诉我松鼠在哪？',
  '图中松鼠在哪里？请根据实际画面核对一下并去掉背景。',
  'Where is the squirrel in panel three and can we remove it?',
  '图中有没有需要修改的地方？请删除背景。',
  '这张图' + '很'.repeat(180) + '像什么颜色？',
])('keeps creative tools available for %s', (text) => {
  expect(canvasAdviceQuestion(text)).toBe(false)
})

it.each([
  'Where is the squirrel in panel three?',
  '图中有没有松鼠？',
  '生成的这张图里有几只松鼠？',
  '放大后的图中角色在哪里？',
  '图中松鼠在哪里？请根据实际画面核对一下。',
  '角色在哪？',
  '这张图是什么？',
  '第三格里水淹到松鼠身体的什么位置？请根据实际画面核对你刚才的建议。',
])('recognizes a visual observation: %s', (text) => {
  expect(canvasAdviceQuestion(text)).toBe(true)
})

describe('下一句的句子', () => {
  it('在真实 chat 请求接缝要求 JSON，保留句子校验与原有预算', async () => {
    const requests: Record<string, unknown>[] = []
    setChatFetchForTesting(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      requests.push(body)
      // 线上复现：没有响应格式约束时，正常结束的回答也可能只是纯文本。
      const content =
        body.response_format?.type === 'json_object'
          ? '{"lines":["请把生成的海报发给我看看。"]}'
          : '请把生成的海报发给我看看。'
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }),
      )
    })
    const lines = await suggestFollowUps({
      userText: '把八个产品替换成浴缸，保留编号，改成黑五促销海报。',
      assistantText: '本批次已完成 1 项任务。',
      recentContext: '用户：把八个产品替换成浴缸，保留编号，改成黑五促销海报。',
    })
    expect(lines).toEqual(['请把生成的海报发给我看看。'])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      model: 'fixture-follow-up-model',
      max_tokens: 400,
      response_format: { type: 'json_object' },
    })
  })

  it('丢掉空句、重复、超长和用户刚说的那句，只留第一句预测', () => {
    const user = '画一张秋日海报'
    expect(
      normalizeFollowUpLines({ lines: ['  再出一版夜景。  ', user, '', '再出一版夜景。'] }, user),
    ).toEqual(['再出一版夜景。'])
    const long = '字'.repeat(81)
    expect(
      normalizeFollowUpLines(
        { lines: ['换成暖光。', long, '标题改成英文 Autumn Blend。', '再出一张方形。'] },
        user,
      ),
    ).toEqual(['换成暖光。'])
    expect(normalizeFollowUpLines({ lines: [user, '', long] }, user)).toEqual([])
    expect(normalizeFollowUpLines({ lines: ['刚好八十个字。'] }, '')).toEqual(['刚好八十个字。'])
    expect(normalizeFollowUpLines('不是对象')).toEqual([])
  })

  it('建议句与喂给模型的回复都不带批次项 key 和产物 id（BUG-56）', async () => {
    const prompts: string[] = []
    setChatFetchForTesting(async (_url, init) => {
      prompts.push(String(init?.body))
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: '{"lines":["补做兔子图（animal-03-rabbit）"]}' },
            },
          ],
        }),
      )
    })
    const lines = await suggestFollowUps({
      userText: '还缺哪张？',
      assistantText:
        '还缺兔子图（`animal-03-rabbit`），小猫 agent_a174c2bd-5f3b-4b50-889e-acc7f8bb69af_0 已完成。',
      hiddenKeys: ['animal-03-rabbit'],
    })
    expect(lines).toEqual(['补做兔子图'])
    expect(prompts.join('')).not.toContain('animal-03-rabbit')
    expect(prompts.join('')).not.toContain('agent_a174c2bd')
    expect(normalizeFollowUpLines({ lines: ['补做 `cat`'] }, '', ['cat'])).toEqual(['补做'])
  })

  it('模型明确没有下一句时正常结束，不把空建议当作故障重试', async () => {
    for (const lines of [[], [''], ['  ', '\n']]) {
      let requests = 0
      setChatFetchForTesting(async () => {
        requests += 1
        return new Response(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ lines }) } }],
          }),
        )
      })
      expect(
        await suggestFollowUps({
          userText: '验收完成，请一句话确认并结束。',
          assistantText: '验收已完成。',
          recentContext: '用户：验收完成，请一句话确认并结束。',
        }),
      ).toEqual([])
      expect(requests).toBe(1)
    }
  })

  it('坏格式、超长或重复的建议仍会重试，不能伪装成没有下一句', async () => {
    const userText = '画一张秋日海报'
    for (const invalid of [
      {},
      { lines: null },
      { lines: '换成暖光。' },
      { lines: [null, ''] },
      { lines: ['字'.repeat(81)] },
      { lines: [userText] },
    ]) {
      let requests = 0
      setChatFetchForTesting(async () => {
        requests += 1
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify(requests === 1 ? invalid : { lines: ['换成暖光。'] }),
                },
              },
            ],
          }),
        )
      })
      expect(await suggestFollowUps({ userText, assistantText: '已完成。' })).toEqual([
        '换成暖光。',
      ])
      expect(requests).toBe(2)
    }
  })

  it('取这一轮最后一句用户的话和最后一段助手文字', () => {
    expect(
      followUpSource([
        message('assistant', '先看见的回复', 2),
        message('user', '后发的那句', 3),
        message('user', '先发的那句', 1),
        message('assistant', '', 4),
      ]),
    ).toEqual({
      userText: '后发的那句',
      assistantText: '先看见的回复',
      recentContext: '用户：先发的那句\n用户：后发的那句',
    })
    expect(followUpSource([message('assistant', '只有回复', 1)])).toBeNull()
  })

  it('按用户口吻预测一句，失败或答不出就当没有', async () => {
    const seen: string[] = []
    const lines = await suggestFollowUps(
      {
        userText: 'Make an autumn poster',
        assistantText: 'What title and ratio should I use?',
        recentContext: '用户：Make an autumn poster',
      },
      async (prompt) => {
        seen.push(prompt)
        return { lines: ['Use the title Autumn Blend at 3:4.', 'Set the title to Autumn Blend.'] }
      },
    )
    expect(lines).toEqual(['Use the title Autumn Blend at 3:4.'])
    expect(seen[0]).toContain('Make an autumn poster')
    expect(seen[0]).toContain('What title and ratio should I use?')
    expect(seen[0]).toContain('用用户的口吻、第一人称')
    expect(seen[0]).toContain('只写一句')
    expect(seen[0]).toContain('用合理的具体取值直接回答，不要反问')
    expect(seen[0]).toContain('用用户上一条消息的语言写')
    expect(seen[0]).not.toContain('分别碰画面')

    const asked = viAsk()
    expect(await suggestFollowUps({ userText: '   ', assistantText: '有回复' }, asked.ask)).toEqual(
      [],
    )
    expect(asked.calls).toBe(0)
    const down = countedAsk(() => {
      throw new Error('upstream down')
    })
    expect(await suggestFollowUps({ userText: '画一张', assistantText: '好' }, down.ask)).toEqual(
      [],
    )
    expect(down.calls).toBe(1)
  })

  it('单次 30 秒，超时不重试；瞬时故障只再试一次', async () => {
    expect(followUpLimitsForTesting()).toEqual({ timeoutMs: 30_000, attempts: 2 })

    const timeout = countedAsk((call) => {
      if (call === 1) throw new ChatTimeoutError(30_000)
      return { lines: ['换成夜景。', '出一张方形。'] }
    })
    expect(
      await suggestFollowUps({ userText: '画一张', assistantText: '好' }, timeout.ask),
    ).toEqual([])
    expect(timeout.calls).toBe(1)

    const hung = countedAsk(() => {
      throw new ChatTimeoutError(30_000)
    })
    expect(await suggestFollowUps({ userText: '画一张', assistantText: '好' }, hung.ask)).toEqual(
      [],
    )
    expect(hung.calls).toBe(1)

    const gateway = countedAsk((call) => {
      if (call === 1) throw new ChatUpstreamError(502, 'bad gateway')
      return { lines: ['灯光暖一点。', '再出一张方形。'] }
    })
    expect(
      await suggestFollowUps({ userText: '画一张', assistantText: '好' }, gateway.ask),
    ).toEqual(['灯光暖一点。'])
    expect(gateway.calls).toBe(2)

    const quota = countedAsk(() => {
      throw new ChatUpstreamError(429, 'insufficient_quota')
    })
    expect(await suggestFollowUps({ userText: '画一张', assistantText: '好' }, quota.ask)).toEqual(
      [],
    )
    expect(quota.calls).toBe(1)
  })
})

describe('下一句落库', () => {
  it('页脚重写不会清掉已经写上的句子，空数组表示问过', async () => {
    const conversationId = await conversation()
    await recordAgentTurnSummary({
      conversationId,
      turnId: 'turn-1',
      durationMs: 20,
      stopReason: 'completed',
    })
    expect(await readAgentFollowUps(conversationId, 'turn-1')).toBeNull()
    expect(await readAgentFollowUps(conversationId, 'missing')).toEqual([])

    await recordAgentFollowUps(conversationId, 'turn-1', ['换成夜景。', '出一张方形。'])
    await recordAgentTurnSummary({
      conversationId,
      turnId: 'turn-1',
      durationMs: 40,
      stopReason: 'completed',
      cost: { chat: 1, image: 0, video: 0 },
    })
    expect(await readAgentFollowUps(conversationId, 'turn-1')).toEqual([
      '换成夜景。',
      '出一张方形。',
    ])
    expect(await listAgentTurnSummaries(conversationId)).toEqual([
      {
        turnId: 'turn-1',
        durationMs: 40,
        stopReason: 'completed',
        cost: { chat: 1, image: 0, video: 0 },
        followUps: ['换成夜景。', '出一张方形。'],
      },
    ])

    await recordAgentFollowUps(conversationId, 'turn-1', [])
    expect(await readAgentFollowUps(conversationId, 'turn-1')).toEqual([])
    expect(await listAgentTurnSummaries(conversationId)).toEqual([
      {
        turnId: 'turn-1',
        durationMs: 40,
        stopReason: 'completed',
        cost: { chat: 1, image: 0, video: 0 },
      },
    ])
  })

  it('没有用户原话就记空数组，有原话就把模型的句子写上', async () => {
    const conversationId = await conversation()
    await recordAgentTurnSummary({
      conversationId,
      turnId: 'turn-1',
      durationMs: 10,
      stopReason: 'completed',
    })
    scheduleAgentFollowUps({
      conversationId,
      turnId: 'turn-1',
      messages: [message('assistant', '只有回复', 1)],
    })
    await settled(conversationId, 'turn-1')
    expect(await readAgentFollowUps(conversationId, 'turn-1')).toEqual([])

    await recordAgentTurnSummary({
      conversationId,
      turnId: 'turn-2',
      durationMs: 10,
      stopReason: 'completed',
    })
    scheduleAgentFollowUps(
      {
        conversationId,
        turnId: 'turn-2',
        messages: [message('user', '画一张海报', 1), message('assistant', '画好了', 2)],
      },
      async () => ({ lines: ['背景改成夜晚。', '再出一张方形。'] }),
    )
    await settled(conversationId, 'turn-2')
    expect(await readAgentFollowUps(conversationId, 'turn-2')).toEqual(['背景改成夜晚。'])
  })

  it('超时一次失败就写成空数组，请求还没结束时仍是 pending', async () => {
    const conversationId = await conversation()
    await recordAgentTurnSummary({
      conversationId,
      turnId: 'turn-1',
      durationMs: 10,
      stopReason: 'completed',
    })
    let calls = 0
    let release = () => {}
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const { promise: firstStarted, resolve: markFirst } = Promise.withResolvers<void>()
    scheduleAgentFollowUps(
      {
        conversationId,
        turnId: 'turn-1',
        messages: [message('user', '画一张海报', 1), message('assistant', '画好了', 2)],
      },
      async () => {
        calls += 1
        markFirst()
        await hold
        throw new ChatTimeoutError(30_000)
      },
    )
    await firstStarted
    expect(calls).toBe(1)
    expect(await readAgentFollowUps(conversationId, 'turn-1')).toBeNull()
    release()
    await settled(conversationId, 'turn-1')
    expect(await readAgentFollowUps(conversationId, 'turn-1')).toEqual([])
    expect(calls).toBe(1)
  })

  it('画布生成后的短追问保留创作目标和完成通知，不把工具参数送去预测', async () => {
    const conversationId = await conversation()
    const turnId = 'turn-1'
    await recordAgentTurnSummary({
      conversationId,
      turnId,
      durationMs: 10,
      stopReason: 'completed',
    })
    const prompts: string[] = []
    scheduleAgentFollowUps(
      {
        conversationId,
        turnId,
        canvasHistory: [
          message('user', '更早的无关请求', 1),
          message('user', '做一本小马过河六格绘本', 2),
          {
            ...message('assistant', '', 3),
            content: [
              {
                type: 'toolResult',
                title: '阶段授权',
                toolName: 'runNodes',
                toolCallId: 'private-call',
                status: 'succeeded',
                canvasRun: { projectId: 'private-project', nodeIds: ['private-node'] },
              },
            ],
          },
          message('assistant', '六格连续分镜图已生成', 4),
        ],
        messages: [message('user', '然后呢', 5), message('assistant', '小马过了河。', 6)],
      },
      async (prompt) => {
        prompts.push(prompt)
        return { lines: ['继续讲吧'] }
      },
    )
    await settled(conversationId, turnId)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('做一本小马过河六格绘本')
    expect(prompts[0]).toContain('六格连续分镜图已生成')
    expect(prompts[0]).toContain('用户：然后呢')
    expect(prompts[0]).not.toMatch(/private-|更早的无关请求/)
    expect(await readAgentFollowUps(conversationId, turnId)).toEqual([])
  })

  it('单独唤醒和连续追问保留画布进度，换任务后停止回溯', async () => {
    const conversationId = await conversation()
    const canvasHistory: AgentMessageView[] = [
      message('user', '做六格绘本', 1),
      {
        ...message('assistant', '', 2),
        content: [
          {
            type: 'toolResult',
            title: '阶段授权',
            toolName: 'runNodes',
            toolCallId: 'run',
            status: 'succeeded',
            canvasRun: { projectId: 'project', nodeIds: ['node'] },
          },
        ],
      },
      message('assistant', '角色已定稿', 3),
    ]
    const predict = async (turnId: string, messages: AgentMessageView[]) => {
      await recordAgentTurnSummary({
        conversationId,
        turnId,
        durationMs: 10,
        stopReason: 'completed',
      })
      let seen = ''
      scheduleAgentFollowUps(
        { conversationId, turnId, canvasHistory, messages },
        async (prompt) => {
          seen = prompt
          return { lines: ['继续讲吧'] }
        },
      )
      await settled(conversationId, turnId)
      return seen
    }
    const wake = await predict('wake', [message('assistant', '封面已完成', 4)])
    expect(wake).toContain('角色已定稿')
    expect(wake).toContain('封面已完成')
    expect(wake).toContain('做六格绘本')
    canvasHistory.push(message('user', '然后呢？', 5), message('assistant', '可以配对白', 6))
    const ask = [message('user', '接下来呢', 7), message('assistant', '先看第一格', 8)]
    const repeated = await predict('again', ask)
    expect(repeated).toContain('做六格绘本')
    expect(repeated).toContain('角色已定稿')
    expect(await readAgentFollowUps(conversationId, 'again')).toEqual([])
    expect(
      previousCanvasRun([
        ...canvasHistory,
        message('user', '删除图中背景再告诉我角色在哪里？', 7),
        message('assistant', '操作已取消。', 8),
        message('user', '角色在哪？', 9),
      ]),
    ).toBeNull()
    const withUpload: AgentMessageView = {
      ...message('user', '', 8),
      content: [
        {
          type: 'text',
          text: '这张图里有几只兔子？',
          references: [{ imageId: 'rabbit', mediaId: 'new-art' }],
        },
      ],
    }
    expect(
      previousCanvasRun([
        ...canvasHistory,
        withUpload,
        message('assistant', '两只。', 9),
        message('user', '这张图里的角色在哪里？', 10),
      ]),
    ).toBeNull()
    canvasHistory.push(message('user', '另讲个故事', 9), message('assistant', '从前', 10))
    const changed = await predict('changed', [message('user', '然后呢', 11)])
    expect(changed).not.toContain('做六格绘本')
    expect(await readAgentFollowUps(conversationId, 'changed')).toEqual(['继续讲吧'])
  })

  it('画布复查后不替用户验收作品或同意花费', async () => {
    const source = { userText: '然后呢', assistantText: '还缺每格的对白。', afterCanvasRun: true }
    for (const line of [
      '画面我满意，开始排版',
      '确认付费重画',
      'Looks good, go ahead',
      '我已经选中六格绘本节点了，请检查画面并配旁白。',
      '已选中，请继续',
      "I've selected the image, please continue.",
    ]) {
      expect(await suggestFollowUps(source, async () => ({ lines: [line] }))).toEqual([])
    }
  })
  it('出图后仍保留具体的下一步，普通故事对话允许接着讲', async () => {
    const source = { userText: '然后呢', assistantText: '下一步可以给每格加上对白。' }
    expect(
      await suggestFollowUps({ ...source, afterCanvasRun: true }, async () => ({
        lines: ['给每格配一句对白'],
      })),
    ).toEqual(['给每格配一句对白'])
    expect(
      await suggestFollowUps(
        { userText: '给我讲个故事', assistantText: '从前有一匹小马。' },
        async () => ({ lines: ['继续讲吧'] }),
      ),
    ).toEqual(['继续讲吧'])
  })
  it('出图后的复查没有新的用户原话时，沿用会话里上一句', async () => {
    const conversationId = await conversation()
    await appendAgentMessage(db, {
      conversationId,
      turnId: 'turn-prev',
      role: 'user',
      content: [{ type: 'text', text: '先出男主设定图' }],
    })
    await recordAgentTurnSummary({
      conversationId,
      turnId: 'turn-review',
      durationMs: 10,
      stopReason: 'completed',
    })
    const seen: string[] = []
    scheduleAgentFollowUps(
      {
        conversationId,
        turnId: 'turn-review',
        messages: [message('assistant', '设定图出好了，可以作为基准。', 2)],
      },
      async (prompt) => {
        seen.push(prompt)
        return { lines: ['把这张存成素材。', '出第一场分镜。'] }
      },
    )
    await settled(conversationId, 'turn-review')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('先出男主设定图')
    expect(seen[0]).toContain('设定图出好了，可以作为基准。')
    expect(seen[0]).toContain('用户：先出男主设定图')
    expect(await readAgentFollowUps(conversationId, 'turn-review')).toEqual(['把这张存成素材。'])
  })
})

function viAsk(): { ask: () => Promise<unknown>; calls: number } {
  const state = { calls: 0, ask: async () => ((state.calls += 1), null) }
  return state
}

function countedAsk(run: (call: number) => unknown): {
  ask: () => Promise<unknown>
  calls: number
} {
  const state = {
    calls: 0,
    ask: async () => {
      state.calls += 1
      return run(state.calls)
    },
  }
  return state
}

/** 等「下一句」这件后台工作跑完再读：它落没落库只看结果，不靠轮询的时间预算。 */
async function settled(conversationId: string, turnId: string): Promise<void> {
  await settleAgentBackgroundWorkForTesting()
  if ((await readAgentFollowUps(conversationId, turnId)) === null)
    throw new Error(`${turnId} follow-ups stayed pending`)
}

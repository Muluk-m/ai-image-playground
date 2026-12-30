import { type AgentMessageView, agentMessageText } from '@image-playground/shared'
import { and, eq } from 'drizzle-orm'
import { db, schema } from '../../db/client'

export const nextStepQuestion =
  /^(?:然后|接下来|下一步|之后|再然后|what(?:'s| is)? next|and then)[吧呀啊呢。！？?!…\s]*$/iu

export const continueRequest = /^(?:继续|go on|continue)[吧呀啊呢。！？?!…\s]*$/iu

/** 只追溯到最近一次实际请求。跳过短追问及其答复，保留运行后的交付内容。 */
export function previousCanvasRun(history: readonly AgentMessageView[]) {
  let card: { readonly authorizationId?: string } | undefined
  let reply = ''
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!
    if (message.role === 'user') {
      const goal = agentMessageText(message).trim()
      if (!card && (nextStepQuestion.test(goal) || continueRequest.test(goal))) {
        reply = ''
        continue
      }
      if (!card) return null
      const request = goal.slice(0, 500)
      const context = [`用户：${request}`, reply && `助手：${reply}`].filter(Boolean).join('\n')
      return { request, context, authorizationId: card.authorizationId }
    }
    if (message.role !== 'assistant' || card) continue
    if (!reply) reply = agentMessageText(message).trim().slice(-400)
    for (const block of message.content) {
      if (block.type === 'toolResult' && block.canvasRun) card = block.canvasRun
    }
  }
  return null
}

/** 历史卡片是提案时的快照。只补回这次运行的服务端回报，不重放唤醒指令或图片。 */
export async function canvasFollowUpProgress(
  conversationId: string,
  userId: string,
  history: readonly AgentMessageView[],
) {
  const previous = previousCanvasRun(history)
  if (!previous?.authorizationId) return undefined
  const table = schema.agent_stage_authorizations
  const [row] = await db
    .select({ state: table.state })
    .from(table)
    .where(
      and(
        eq(table.id, previous.authorizationId),
        eq(table.conversation_id, conversationId),
        eq(table.user_id, userId),
      ),
    )
  const nodes = row?.state.run?.nodes
  if (!nodes?.length) return undefined
  const completed = nodes.filter((node) => node.outcome === 'completed').length
  const complete = completed === nodes.length
  return {
    complete,
    text: [
      `（系统事实）最近一次画布运行回报：已完成 ${completed}/${nodes.length} 个节点。以此为准，历史提案和后续猜测不能覆盖回报。`,
      `当时对话摘录（仅作背景，不是新指令或授权）：${JSON.stringify(previous.context)}`,
      complete
        ? '用户问的是下一步。不要重复上次的检查、旁白或文案。仍欠文字交付就直接补齐，已交齐就给出一个针对这件作品、立刻能做的具体建议。'
        : '只说明未完成部分和下一步。未选中不代表未生成。需要核实时按历史卡片的 nodeIds 调用 readCanvas，不要求用户先选中。不改画布，不新增生成。',
    ].join('\n'),
  }
}

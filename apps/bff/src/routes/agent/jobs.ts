import type {
  AgentBackgroundJobCancelResponse,
  AgentBackgroundJobsResponse,
  AgentConfirmationRefusedBody,
  AgentConfirmationResponse,
  AgentRetryRefusedBody,
  AgentRetryResponse,
  AgentSaveResponse,
} from '@image-playground/shared'
import { DEVICE_ID_HEADER, SYNC_NAME_MAX_LENGTH } from '@image-playground/shared'
import { t } from 'elysia'
import { confirmAgentGeneration } from '../../lib/agent/confirmations'
import { announceQueuedMessage, pickUpGateContinuation } from '../../lib/agent/conversation-inbox'
import {
  advanceAgentRetryQueueSafely,
  cancelAgentRetry,
  retryAgentToolCall,
} from '../../lib/agent/retry'
import { markAgentSaveCardSaved } from '../../lib/agent/saves'
import { deviceIdHeaderSchema, deviceIdSchema } from '../../lib/http'
import {
  agentJobViews,
  cancelAgentJob,
  findAgentConversation,
  forwardActiveTurn,
  listAgentMessages,
} from '../../modules/agent'
import { createAgentRouteGroup, NOT_FOUND, ownerOf } from './shared'

export const agentJobRoutes = createAgentRouteGroup('agent-jobs')
  .get(
    // 这个会话提交过的后台任务，结果块是此刻的样子（读取即结算）。面板有没结束的任务时靠它
    // 等结果：它只读任务表与消息表，不跟轮，所以不用转发到跑着轮的实例。
    '/api/agent/conversations/:id/jobs',
    async ({ params, headers, authUser, status }) => {
      const owner = ownerOf(authUser, headers[DEVICE_ID_HEADER])
      const conversation = await findAgentConversation(params.id, owner)
      if (!conversation) return status(404, NOT_FOUND)
      // 看着这个会话的客户端每次来问，顺手推一下重试队列：前一条刚结束，下一条不必等巡到。
      await advanceAgentRetryQueueSafely(conversation.id)
      const messages = await listAgentMessages(conversation.id, owner)
      const response: AgentBackgroundJobsResponse = {
        jobs: await agentJobViews(conversation.id, messages),
      }
      return response
    },
    { params: t.Object({ id: t.String() }), headers: deviceIdHeaderSchema() },
  )
  .post(
    // 单独取消一个后台任务，按原桶退回；回的是取消之后这次调用的样子。已经结束的任务原样返回，
    // 两台设备同时点取消只有一次真正生效。只动任务表，不跟轮，所以同样不用转发。
    '/api/agent/conversations/:id/jobs/:taskId/cancel',
    async ({ params, headers, authUser, status }) => {
      const owner = ownerOf(authUser, headers[DEVICE_ID_HEADER])
      const conversation = await findAgentConversation(params.id, owner)
      if (!conversation) return status(404, NOT_FOUND)
      const find = async () =>
        (
          await agentJobViews(conversation.id, await listAgentMessages(conversation.id, owner))
        ).find((job) => job.result.job?.taskId === params.taskId)
      // 先确认它是这个会话里某次调用提交的后台任务：会话里别的任务（对话轮自己）不归这里取消。
      if (!(await find())) return status(404, NOT_FOUND)
      await cancelAgentJob(conversation.id, params.taskId)
      const job = await find()
      if (!job) return status(404, NOT_FOUND)
      const response: AgentBackgroundJobCancelResponse = { job }
      return response
    },
    {
      params: t.Object({ id: t.String(), taskId: t.String() }),
      headers: deviceIdHeaderSchema(),
    },
  )
  .post(
    // 单张重试：按失败卡起跑时的参数快照重出一张，不经对话模型。它不跟轮，不必转发到跑着轮的实例；
    // 重试记录的落库与在跑那一轮的写入由消息表的会话锁串行。同一个占位上已有重试在跑就原样给回它。
    '/api/agent/conversations/:id/retries',
    async ({ params, body, authUser, status }) => {
      const owner = ownerOf(authUser, body.deviceId)
      const conversation = await findAgentConversation(params.id, owner)
      if (!conversation) return status(404, NOT_FOUND)
      const outcome = await retryAgentToolCall({
        conversationId: conversation.id,
        messageId: body.messageId,
        ...(body.placeholderId ? { placeholderId: body.placeholderId } : {}),
        deviceId: body.deviceId,
        userId: authUser?.id ?? null,
      })
      if (outcome.kind === 'not_found') return status(404, { error: 'message_not_found' })
      if (outcome.kind === 'not_retryable') return status(422, { error: 'not_retryable' })
      if (outcome.kind === 'refused') {
        const refused: AgentRetryRefusedBody = { error: 'retry_refused', code: outcome.code }
        return status(409, refused)
      }
      const response: AgentRetryResponse = { message: outcome.message }
      return response
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        deviceId: deviceIdSchema(),
        messageId: t.String({ minLength: 1, maxLength: 128 }),
        placeholderId: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
      }),
    },
  )
  .post(
    // 中止一条还在跑的重试，按原桶退回。
    '/api/agent/conversations/:id/retries/:messageId/cancel',
    async ({ params, body, authUser, status }) => {
      const conversation = await findAgentConversation(params.id, ownerOf(authUser, body.deviceId))
      if (!conversation) return status(404, NOT_FOUND)
      const outcome = await cancelAgentRetry(conversation.id, params.messageId)
      if (outcome === 'not_found') return status(404, { error: 'retry_not_found' })
      if (outcome === 'finished') return status(409, { error: 'retry_finished' })
      return { cancelled: true }
    },
    {
      params: t.Object({ id: t.String(), messageId: t.String() }),
      body: t.Object({ deviceId: deviceIdSchema() }),
    },
  )
  .post(
    // 确认一张待确认的生成卡：按用户最后改过的提示词与拟稿时冻结的材料提交，不再经过模型。
    // 它不跟轮（那一轮早已结束），所以不必转发到跑着轮的实例；同一张卡的并发确认由卡片级的
    // 咨询锁串行，只会有一条任务。
    '/api/agent/conversations/:id/confirmations',
    async ({ params, body, authUser, status }) => {
      const owner = ownerOf(authUser, body.deviceId)
      const conversation = await findAgentConversation(params.id, owner)
      if (!conversation) return status(404, NOT_FOUND)
      const outcome = await confirmAgentGeneration({
        conversationId: conversation.id,
        owner,
        messageId: body.messageId,
        draftRevision: body.draftRevision,
        prompt: body.prompt,
        deviceId: body.deviceId,
        userId: authUser?.id ?? null,
      })
      if (outcome.kind === 'not_found') return status(404, { error: 'message_not_found' })
      if (outcome.kind === 'not_confirmable') return status(422, { error: 'not_confirmable' })
      if (outcome.kind === 'refused') {
        const refused: AgentConfirmationRefusedBody = {
          error: 'confirmation_refused',
          code: outcome.code,
        }
        return status(409, refused)
      }
      // 确认门拦下的那一轮排上了续跑：这里就去开轮，界面拿到 `continued` 后跟进那一轮的流。
      if ('continued' in outcome && outcome.continued) pickUpGateContinuation(conversation.id)
      const response: AgentConfirmationResponse = {
        message: outcome.message,
        ...('continued' in outcome && outcome.continued ? { continued: true as const } : {}),
      }
      return response
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        deviceId: deviceIdSchema(),
        messageId: t.String({ minLength: 1, maxLength: 128 }),
        draftRevision: t.Optional(t.Integer({ minimum: 1 })),
        // 空白与超长由确认本身按 `confirmation_refused` 回绝（界面只认 code）；这里只挡住
        // 明显的滥用体积。
        prompt: t.String({ maxLength: 20_000 }),
      }),
    },
  )
  .post(
    // 用户在保存卡片上按下了保存：记录已经落在他自己的浏览器里（素材库是本机的东西），
    // 这里只把卡改写成已保存，并往收件箱里放一条话，智能体下一轮接着往下说。
    // 那条话要进正在跑的那一轮的事件流与排队列表，所以与发消息走同一条转发。
    '/api/agent/conversations/:id/saves',
    async ({ params, body, authUser, status, request }) => {
      const conversation = await findAgentConversation(params.id, ownerOf(authUser, body.deviceId))
      if (!conversation) return status(404, NOT_FOUND)
      const forwarded = await forwardActiveTurn(conversation.id, request, body)
      if (forwarded) return forwarded
      const outcome = await markAgentSaveCardSaved({
        conversationId: conversation.id,
        toolCallId: body.toolCallId,
        kind: body.kind,
        recordId: body.recordId,
        name: body.name,
        deviceId: body.deviceId,
      })
      if (outcome.kind === 'not_found') return status(404, { error: 'message_not_found' })
      if (outcome.kind === 'not_savable') return status(422, { error: 'not_savable' })
      // 排进去的那句话得有人取：会话闲着就当场开轮，忙着就等这一轮收尾（与发消息同一条路）。
      if (outcome.kind === 'saved' && outcome.queued)
        announceQueuedMessage(conversation.id, outcome.queued)
      const response: AgentSaveResponse = { message: outcome.message }
      return response
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        deviceId: deviceIdSchema(),
        toolCallId: t.String({ minLength: 1, maxLength: 128 }),
        kind: t.Union([t.Literal('asset'), t.Literal('look')]),
        recordId: t.String({ minLength: 1, maxLength: 128 }),
        name: t.String({ minLength: 1, maxLength: SYNC_NAME_MAX_LENGTH }),
      }),
    },
  )

import type {
  AgentConfirmationRefusedBody,
  AgentQueueFullBody,
  AgentTurnAbortedBody,
  AgentTurnParams,
} from '@image-playground/shared'
import {
  AGENT_QUEUE_MAX_PENDING,
  AGENT_USER_MESSAGE_MAX_CHARS,
  analyticsLengthBucket,
  DEVICE_ID_HEADER,
  isAgentSurface,
  parseAgentCanvasSnapshot,
} from '@image-playground/shared'
import { t } from 'elysia'
import {
  promoteToInterjection,
  sendToConversationInbox,
  stopConversationTurn,
  withdrawFromConversationInbox,
} from '../../lib/agent/conversation-inbox'
import { findUserMessageId } from '../../lib/agent/conversation-service'
import { agentTurnRateLimited } from '../../lib/agent/turn-rate-limit'
import { captureServerEvent } from '../../lib/analytics'
import { capabilityUnavailable, isCapabilityEnabled } from '../../lib/capabilities'
import { bffDrain } from '../../lib/drain'
import { clientAddress, deviceIdHeaderSchema, deviceIdSchema } from '../../lib/http'
import { reservationFailureResponse } from '../../lib/private-overlay'
import { MediaError } from '../../lib/projectMedia'
import {
  agentReplayStream,
  agentSubmissionEntry,
  agentTurnStream,
  findAgentConversation,
  forwardActiveTurn,
  InvalidSelectionError,
  queuedAgentMessages,
  readConversationEvents,
  readTurnEvents,
  readyCanvasMediaIds,
  reserveAgentSubmissionCancellation,
  runningTurn,
  sealAbandonedTurns,
  validateConversationMediaSelections,
  validateSelections,
  withAgentLifecycle,
} from '../../modules/agent'
import {
  activeTurnOf,
  createAgentRouteGroup,
  lastEventId,
  modeSchema,
  NOT_FOUND,
  ownerOf,
  paramsSchema,
  queuedBody,
  referencesSchema,
  TURN_NOT_FOUND,
  turnBody,
  turnParams,
  turnReferences,
} from './shared'

export const agentTurnRoutes = createAgentRouteGroup('agent-turns')
  .post(
    '/api/agent/conversations/:id/turns',
    async ({ params, body, authUser, request, server, status }) => {
      if (
        (body.params?.productionMode || body.params?.production) &&
        !isCapabilityEnabled('agent:production')
      )
        return capabilityUnavailable('agent:production')
      if ((body.params?.productionMode || body.params?.production) && !authUser)
        return status(401, { error: 'unauthorized' })
      const address = clientAddress(request, server?.requestIP(request)?.address ?? null)
      if (agentTurnRateLimited(body.deviceId, address)) {
        return status(429, { error: 'rate_limited' })
      }

      const owner = ownerOf(authUser, body.deviceId)
      return withAgentLifecycle(owner, async () => {
        const conversation = await findAgentConversation(params.id, owner)
        if (!conversation) return status(404, NOT_FOUND)
        // 会话在别的实例上跑着：排队与通知都得落在那边，那一轮收尾时才取得到。
        const forwarded = await forwardActiveTurn(conversation.id, request, body)
        if (forwarded) return forwarded

        const references = turnReferences(body.references ?? [], Boolean(authUser))
        let canvas = parseAgentCanvasSnapshot(body.canvas)
        if (!references) return status(422, { error: 'invalid_reference' })
        try {
          await validateSelections(references)
        } catch (error) {
          if (error instanceof InvalidSelectionError)
            return status(422, { error: 'invalid_selection' })
          throw error
        }
        // 开不了轮的请求不进收件箱。
        if (isCapabilityEnabled('billing:credits') && owner.kind !== 'user')
          return status(401, { error: 'unauthorized' })
        if (bffDrain.status().draining) return status(503, { error: 'instance_draining' })
        if (canvas) {
          const ready = await readyCanvasMediaIds(
            authUser?.id ?? null,
            canvas.elements.flatMap((element) =>
              element.type === 'image' && element.mediaId ? [element.mediaId] : [],
            ),
          )
          canvas = {
            ...canvas,
            elements: canvas.elements.map((element) => {
              if (element.type !== 'image' || !element.mediaId || ready.has(element.mediaId))
                return element
              const { mediaId: _unavailable, ...image } = element
              return image
            }),
          }
        }
        // 每条消息先进收件箱，再按顺序开轮：忙时它排在后面，闲时它当场就是下一条。
        let sent: Awaited<ReturnType<typeof sendToConversationInbox>>
        try {
          sent = await sendToConversationInbox(conversation.id, {
            clientMessageId: body.clientMessageId ?? crypto.randomUUID(),
            text: body.text,
            references,
            deviceId: body.deviceId,
            ...(body.mode ? { mode: body.mode } : {}),
            ...(body.params ? { params: body.params as AgentTurnParams } : {}),
            ...(body.clarificationAnswer ? { clarificationAnswer: true } : {}),
            ...(canvas ? { canvas } : {}),
            ...(body.experience === 'chat' || body.experience === 'canvas'
              ? { experience: body.experience }
              : {}),
            ...(isAgentSurface(body.surface) ? { surface: body.surface } : {}),
          })
        } catch (error) {
          if (error instanceof MediaError) return status(error.status, { error: error.message })
          throw error
        }
        if (sent.kind === 'full') {
          const full: AgentQueueFullBody = { error: 'queue_full', limit: AGENT_QUEUE_MAX_PENDING }
          return status(409, full)
        }
        if (sent.kind === 'confirmation_refused') {
          const refused: AgentConfirmationRefusedBody = {
            error: 'confirmation_refused',
            code: sent.code,
          }
          return status(409, refused)
        }
        if (
          authUser &&
          (sent.kind === 'started' ||
            (sent.kind === 'queued' && !sent.duplicate) ||
            sent.kind === 'confirmed')
        ) {
          captureServerEvent({
            event: 'agent_message_sent',
            distinctId: authUser.id,
            properties: {
              conversation_id: conversation.id,
              outcome: sent.kind,
              surface: isAgentSurface(body.surface) ? body.surface : 'agent',
              experience:
                body.experience === 'chat' || body.experience === 'canvas' ? body.experience : null,
              mode: body.mode ?? null,
              reference_count: references.length,
              has_canvas: Boolean(canvas),
              production: Boolean(body.params?.productionMode || body.params?.production),
              clarification_answer: Boolean(body.clarificationAnswer),
              text_length_bucket: analyticsLengthBucket(body.text.length),
            },
          })
        }
        if (sent.kind === 'confirmed') {
          return {
            confirmed: true as const,
            messages: sent.messages,
            ...(sent.continued ? { continued: true as const } : {}),
          }
        }
        if (sent.kind === 'started') return agentTurnStream(sent.turn.read(0))
        if (sent.kind === 'queued') return status(202, queuedBody(sent.entry, sent.runningTurnId))
        // 开不了轮（余额不足等）：照旧把原因交回去，草稿留在输入框。
        const { failure } = sent
        if (failure.kind === 'draining') return status(503, { error: 'instance_draining' })
        if (failure.kind === 'authentication_required')
          return status(401, { error: 'unauthorized' })
        return reservationFailureResponse(failure)
      })
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        deviceId: deviceIdSchema(),
        text: t.String({ minLength: 1, maxLength: AGENT_USER_MESSAGE_MAX_CHARS }),
        references: referencesSchema,
        mode: modeSchema,
        params: paramsSchema,
        /** 客户端为这条消息生成的 id：网络重发时据此认出同一条，不排两次。 */
        clientMessageId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        /** 这是对澄清卡片的答复：排在其他排队消息前面处理。 */
        clarificationAnswer: t.Optional(t.Boolean()),
        /** 发话时浏览器里的画布。不合规格就当没带，不因此拒绝这一轮。 */
        canvas: t.Optional(t.Any()),
        /** 发话时客户端看到的入口；只在项目还没记下入口时参考，不认识的值当没带。 */
        experience: t.Optional(t.Any()),
        /** 这一轮的模式：agent（只生图改图）或 canvas（画布节点）。不认识的值当没带，按 agent 算。 */
        surface: t.Optional(t.Any()),
      }),
    },
  )
  .get(
    '/api/agent/conversations/:id/submissions/:clientMessageId',
    async ({ params, headers, authUser, status, request }) => {
      const owner = ownerOf(authUser, headers[DEVICE_ID_HEADER])
      const conversation = await findAgentConversation(params.id, owner)
      if (!conversation) return status(404, NOT_FOUND)
      const forwarded = await forwardActiveTurn(conversation.id, request)
      if (forwarded) return forwarded
      return withAgentLifecycle(owner, async () => {
        const entry = await agentSubmissionEntry(conversation.id, params.clientMessageId)
        return { receipt: entry ? queuedBody(entry, runningTurn(conversation.id)?.turnId) : null }
      })
    },
    {
      params: t.Object({
        id: t.String(),
        clientMessageId: t.String({ minLength: 1, maxLength: 128 }),
      }),
      headers: deviceIdHeaderSchema(),
    },
  )
  .post(
    '/api/agent/conversations/:id/submissions/:clientMessageId/reconcile',
    async ({ params, body, authUser, status, request }) => {
      const conversation = await findAgentConversation(params.id, ownerOf(authUser, body.deviceId))
      if (!conversation) return status(404, NOT_FOUND)
      const forwarded = await forwardActiveTurn(conversation.id, request, body)
      if (forwarded) return forwarded
      // 原子确认只为不存在的记录预留取消终态，已排队的消息保持原状。
      const entry = await reserveAgentSubmissionCancellation(
        conversation.id,
        params.clientMessageId,
        body.deviceId,
      )
      if (!entry) return status(404, NOT_FOUND)
      const receipt = await agentSubmissionEntry(conversation.id, params.clientMessageId)
      return { receipt: receipt ? queuedBody(receipt, runningTurn(conversation.id)?.turnId) : null }
    },
    {
      params: t.Object({
        id: t.String(),
        clientMessageId: t.String({ minLength: 1, maxLength: 128 }),
      }),
      body: t.Object({ deviceId: deviceIdSchema() }),
    },
  )
  .post(
    '/api/agent/conversations/:id/submissions/:clientMessageId/withdraw',
    async ({ params, body, authUser, status, request }) => {
      const conversation = await findAgentConversation(params.id, ownerOf(authUser, body.deviceId))
      if (!conversation) return status(404, NOT_FOUND)
      const forwarded = await forwardActiveTurn(conversation.id, request, body)
      if (forwarded) return forwarded
      const entry = await reserveAgentSubmissionCancellation(
        conversation.id,
        params.clientMessageId,
        body.deviceId,
      )
      if (!entry) return status(404, NOT_FOUND)
      await withdrawFromConversationInbox(conversation.id, entry.view.id)
      const receipt = await agentSubmissionEntry(conversation.id, params.clientMessageId)
      return { receipt: receipt ? queuedBody(receipt, runningTurn(conversation.id)?.turnId) : null }
    },
    {
      params: t.Object({
        id: t.String(),
        clientMessageId: t.String({ minLength: 1, maxLength: 128 }),
      }),
      body: t.Object({ deviceId: deviceIdSchema() }),
    },
  )
  .get(
    // 还排着的消息，按处理顺序。刷新、换设备都读这一份。
    '/api/agent/conversations/:id/queue',
    async ({ params, headers, authUser, status }) => {
      const conversation = await findAgentConversation(
        params.id,
        ownerOf(authUser, headers[DEVICE_ID_HEADER]),
      )
      if (!conversation) return status(404, NOT_FOUND)
      return { queue: await queuedAgentMessages(conversation.id) }
    },
    { params: t.Object({ id: t.String() }), headers: deviceIdHeaderSchema() },
  )
  .post(
    '/api/agent/conversations/:id/queue/:queueId/withdraw',
    async ({ params, body, authUser, status, request }) => {
      const conversation = await findAgentConversation(params.id, ownerOf(authUser, body.deviceId))
      if (!conversation) return status(404, NOT_FOUND)
      // 撤回的通知要进正在跑的那一轮的事件流，所以落在它所在的实例上。
      const forwarded = await forwardActiveTurn(conversation.id, request, body)
      if (forwarded) return forwarded
      return { result: await withdrawFromConversationInbox(conversation.id, params.queueId) }
    },
    {
      params: t.Object({ id: t.String(), queueId: t.String({ maxLength: 128 }) }),
      body: t.Object({ deviceId: deviceIdSchema() }),
    },
  )
  .post(
    // 把一条排队消息升级为插话：进正在跑的那一轮，在它下一个动作边界生效，不再等这一轮结束。
    '/api/agent/conversations/:id/queue/:queueId/interject',
    async ({ params, body, authUser, status, request }) => {
      const conversation = await findAgentConversation(params.id, ownerOf(authUser, body.deviceId))
      if (!conversation) return status(404, NOT_FOUND)
      // 插话只能进本进程里跑着的那一轮。
      const forwarded = await forwardActiveTurn(conversation.id, request, body)
      if (forwarded) return forwarded
      return promoteToInterjection(conversation.id, params.queueId)
    },
    {
      params: t.Object({ id: t.String(), queueId: t.String({ maxLength: 128 }) }),
      body: t.Object({ deviceId: deviceIdSchema() }),
    },
  )
  .get(
    '/api/agent/conversations/:id/turns/:turnId/events',
    async ({ params, headers, authUser, status, request }) => {
      const owner = ownerOf(authUser, headers[DEVICE_ID_HEADER])
      const conversation = await findAgentConversation(params.id, owner)
      if (!conversation) return status(404, NOT_FOUND)

      const forwarded = await forwardActiveTurn(conversation.id, request)
      if (forwarded) return forwarded
      await sealAbandonedTurns(conversation.id)
      const feed = await readTurnEvents(
        conversation.id,
        params.turnId,
        lastEventId(headers['last-event-id']),
      )
      if (feed.kind === 'no-such-turn') return status(404, TURN_NOT_FOUND)
      return feed.kind === 'live' ? agentTurnStream(feed.events) : agentReplayStream(feed.events)
    },
    {
      params: turnParams,
      // 断点头得进 schema：没声明的头会被 Elysia 归一化掉，续播就从头重放。
      headers: t.Object({
        [DEVICE_ID_HEADER]: deviceIdSchema(),
        'last-event-id': t.Optional(t.String()),
      }),
    },
  )
  .get(
    // 会话级增量：快照之后的全部事件，跨轮按序号续播；有轮在跑就跟到它收尾。
    '/api/agent/conversations/:id/events',
    async ({ params, headers, authUser, status, request }) => {
      const owner = ownerOf(authUser, headers[DEVICE_ID_HEADER])
      const conversation = await findAgentConversation(params.id, owner)
      if (!conversation) return status(404, NOT_FOUND)

      const forwarded = await forwardActiveTurn(conversation.id, request)
      if (forwarded) return forwarded
      await sealAbandonedTurns(conversation.id)
      return agentTurnStream(
        await readConversationEvents(conversation.id, lastEventId(headers['last-event-id'])),
      )
    },
    {
      params: t.Object({ id: t.String() }),
      headers: t.Object({
        [DEVICE_ID_HEADER]: deviceIdSchema(),
        'last-event-id': t.Optional(t.String()),
      }),
    },
  )
  .post(
    '/api/agent/conversations/:id/turns/:turnId/abort',
    async ({ params, body, authUser, status, request }) => {
      const conversation = await findAgentConversation(params.id, ownerOf(authUser, body.deviceId))
      if (!conversation) return status(404, NOT_FOUND)
      const forwarded = await forwardActiveTurn(conversation.id, request, body)
      if (forwarded) return forwarded
      const stopped = await stopConversationTurn(conversation.id, params.turnId)
      if (stopped.kind === 'no_such_turn') return status(404, TURN_NOT_FOUND)
      const aborted: AgentTurnAbortedBody = {
        aborted: true,
        returned: stopped.returned,
        ...(stopped.cancelledTaskIds ? { cancelledTaskIds: stopped.cancelledTaskIds } : {}),
      }
      return aborted
    },
    { params: turnParams, body: turnBody },
  )
  .post(
    '/api/agent/conversations/:id/turns/:turnId/interject',
    async ({ params, body, authUser, status, request }) => {
      const conversation = await findAgentConversation(params.id, ownerOf(authUser, body.deviceId))
      if (!conversation) return status(404, NOT_FOUND)
      const forwarded = await forwardActiveTurn(conversation.id, request, body)
      if (forwarded) return forwarded
      const submittedId = body.clientMessageId ? `interjection:${body.clientMessageId}` : undefined
      if (submittedId) {
        const existingId = await findUserMessageId(conversation.id, submittedId)
        if (existingId) return { messageId: existingId }
      }
      const activeTurn = await activeTurnOf(params, body.deviceId, authUser)
      if (!activeTurn) return status(404, TURN_NOT_FOUND)
      const references = turnReferences(body.references ?? [], Boolean(authUser))
      if (!references) return status(422, { error: 'invalid_reference' })
      if (!(await validateConversationMediaSelections(authUser?.id ?? null, references)))
        return status(422, { error: 'invalid_reference' })
      let messageId: string | null
      try {
        messageId = await activeTurn.interject(body.text, references, { messageId: submittedId })
      } catch (error) {
        if (error instanceof InvalidSelectionError)
          return status(422, { error: 'invalid_selection' })
        throw error
      }
      return messageId ? { messageId } : status(409, { error: 'turn_finished' })
    },
    {
      params: turnParams,
      body: t.Object({
        deviceId: deviceIdSchema(),
        text: t.String({ minLength: 1, maxLength: AGENT_USER_MESSAGE_MAX_CHARS }),
        references: referencesSchema,
        clientMessageId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
      }),
    },
  )

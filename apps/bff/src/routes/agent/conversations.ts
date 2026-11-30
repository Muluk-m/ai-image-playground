import type { AgentConversationSnapshot, AgentMarkedRegion } from '@image-playground/shared'
import { DEVICE_ID_HEADER } from '@image-playground/shared'
import { t } from 'elysia'
import sharp from 'sharp'
import { discardConversationDraftInputs } from '../../lib/agent/confirmations'
import { pickUpIdleConversation } from '../../lib/agent/conversation-inbox'
import {
  deleteAgentConversationCascade,
  isConversationBoundToCanvasProject,
  readUserMessageContent,
} from '../../lib/agent/conversation-service'
import { readAgentFollowUps } from '../../lib/agent/follow-ups'
import { durableMediaStore } from '../../lib/durableMediaStore'
import { deviceIdHeaderSchema, deviceIdSchema } from '../../lib/http'
import { objectStore } from '../../lib/objectStore'
import { BULK_ATTACHMENT_MAX_REFERENCES } from '../../lib/operator-config'
import {
  AGENT_CONVERSATIONS_MAX_LIMIT,
  AGENT_MESSAGES_MAX_LIMIT,
  agentInstance,
  conversationExecution,
  createAgentConversation,
  findAgentConversation,
  forwardActiveTurn,
  isSealLease,
  lastConversationEventSeq,
  listAgentConversationsPage,
  listAgentMessagesPage,
  listAgentTurnSummaries,
  openTurnEventBase,
  parseAgentConversationCursor,
  queuedAgentMessages,
  readConversationMedia,
  removeAgentConversationReferences,
  runningTurn,
  sealAbandonedTurns,
  selectionPreview,
  withAgentLifecycle,
} from '../../modules/agent'
import {
  conversationBusy,
  createAgentRouteGroup,
  MAX_PG_INT4,
  NOT_FOUND,
  ownerOf,
  parsePositiveIntQuery,
} from './shared'

/** 历史引用的回显字节。它按 id 不可变，可以长缓存；但只对这一个人成立，所以是 private。 */
function referenceHeaders(contentType: string): Record<string, string> {
  return {
    'content-type': contentType,
    'cache-control': 'private, max-age=31536000, immutable',
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff',
    vary: `Cookie, ${DEVICE_ID_HEADER}`,
  }
}

/** The history preview paints a mark without changing the separately served original. */
async function renderReferenceImage(
  image: { readonly bytes: Uint8Array; readonly contentType: string },
  original: boolean,
  marked?: { readonly bytes: Uint8Array; readonly contentType: string },
  regions?: readonly AgentMarkedRegion[],
): Promise<Response> {
  let visibleBytes = image.bytes
  if (marked) {
    let mask = marked.bytes
    let source = image.bytes
    if (!original) {
      const resized = await sharp(source)
        .rotate()
        .resize({ width: 96, height: 96, fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer({ resolveWithObject: true })
      source = resized.data
      mask = await sharp(mask).resize(resized.info.width, resized.info.height).png().toBuffer()
    }
    if (!original && (await sharp(mask).stats()).channels.at(-1)?.min === 255) {
      // A valid tiny mark may vanish when quantized to thumbnail pixels.
      visibleBytes = source
    } else {
      const annotated = await selectionPreview({
        dataUrl: `data:${image.contentType};base64,${Buffer.from(source).toString('base64')}`,
        maskDataUrl: `data:${marked.contentType};base64,${Buffer.from(mask).toString('base64')}`,
        regions,
      })
      visibleBytes = Buffer.from(annotated.data, 'base64')
    }
  }
  const bytes = original
    ? visibleBytes
    : await sharp(visibleBytes)
        .rotate()
        .resize({ width: 96, height: 96, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer()
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    headers: referenceHeaders(original ? (marked ? 'image/png' : image.contentType) : 'image/webp'),
  })
}

export const agentConversationRoutes = createAgentRouteGroup('agent-conversations')
  .post(
    '/api/agent/conversations',
    async ({ body, authUser }) => ({
      conversation: await createAgentConversation(ownerOf(authUser, body.deviceId), ''),
    }),
    { body: t.Object({ deviceId: deviceIdSchema() }) },
  )
  .get(
    '/api/agent/conversations',
    async ({ headers, query, authUser, status }) => {
      const limit = parsePositiveIntQuery(query.limit, AGENT_CONVERSATIONS_MAX_LIMIT)
      const cursor =
        query.cursor === undefined ? undefined : parseAgentConversationCursor(query.cursor)
      if (limit === null || cursor === null) {
        return status(400, { error: 'invalid_pagination' })
      }
      return listAgentConversationsPage(ownerOf(authUser, headers[DEVICE_ID_HEADER]), {
        limit,
        cursor,
      })
    },
    {
      headers: deviceIdHeaderSchema(),
      query: t.Object({
        limit: t.Optional(t.String({ maxLength: 16 })),
        cursor: t.Optional(t.String({ maxLength: 160 })),
      }),
    },
  )
  .delete(
    '/api/agent/conversations/:id',
    async ({ params, body, authUser, status, request }) => {
      const owner = ownerOf(authUser, body.deviceId)
      const conversation = await findAgentConversation(params.id, owner)
      if (!conversation) return status(404, NOT_FOUND)
      const forwarded = await forwardActiveTurn(conversation.id, request, body)
      if (forwarded) return forwarded
      return withAgentLifecycle(owner, async () => {
        if (await conversationBusy(conversation.id))
          return status(409, { error: 'conversation_busy' })
        if (
          owner.kind === 'user' &&
          (await isConversationBoundToCanvasProject(owner.userId, conversation.id))
        ) {
          return status(409, { error: 'project_conversation_bound' })
        }
        await deleteAgentConversationCascade(conversation.id, owner)
        // 字节在事务之外清：删对象不可回滚，放进事务只会让「墓碑已提交、对象删失败」
        // 变成「整笔回滚但对象已经没了」。两个前缀都清——参考图按会话存，
        // 草稿输入图按草稿存，会话没了两者都再没有读路径。
        await removeAgentConversationReferences(conversation.id)
        await discardConversationDraftInputs(conversation.id)
        return { ok: true }
      })
    },
    { params: t.Object({ id: t.String() }), body: t.Object({ deviceId: deviceIdSchema() }) },
  )
  .get(
    '/api/agent/conversations/:id/messages',
    async ({ params, headers, query, authUser, status, request }) => {
      const limit = parsePositiveIntQuery(query.limit, AGENT_MESSAGES_MAX_LIMIT)
      const beforeSeq = parsePositiveIntQuery(query.beforeSeq, MAX_PG_INT4)
      if (limit === null || beforeSeq === null) {
        return status(400, { error: 'invalid_pagination' })
      }
      const owner = ownerOf(authUser, headers[DEVICE_ID_HEADER])
      const conversation = await findAgentConversation(params.id, owner)
      if (!conversation) return status(404, NOT_FOUND)
      // 向前翻历史页只需单次按 (conversation_id, seq) 索引拉取老消息，不重查整份轮摘要/队列/执行态，避免长会话翻页总成本退化为平方级。
      if (beforeSeq !== undefined) {
        const page = await listAgentMessagesPage(conversation.id, owner, { limit, beforeSeq })
        const snapshot: AgentConversationSnapshot = {
          messages: page.messages,
          turns: [],
          activeTurn: null,
          nextBeforeSeq: page.nextBeforeSeq,
        }
        return snapshot
      }
      const forwarded = await forwardActiveTurn(conversation.id, request)
      if (forwarded) return forwarded
      const local = runningTurn(conversation.id)
      // 被打断的轮先补上终帧，快照里的页脚与之后的增量才对得上。
      if (!local) await sealAbandonedTurns(conversation.id)
      const execution = await conversationExecution(conversation.id)
      const remote =
        execution && execution.instance !== agentInstance && !isSealLease(execution.turn_id)
          ? { turnId: execution.turn_id }
          : undefined
      const active = local ?? remote
      // 游标先于消息读：两次读取之间新落的东西会在增量里再来一遍（按 id 幂等），而不是漏掉。
      // 别的实例刚起的轮不给游标：它的开头可能已经落库、序号已经算进最大序号，
      // 从那之后接会把这一轮的开头整段漏掉；没有游标，客户端就按轮从头重放。
      const liveBase = local ? openTurnEventBase(conversation.id, local.turnId) : undefined
      const cursor = remote
        ? undefined
        : (liveBase ?? (await lastConversationEventSeq(conversation.id)))
      const [page, turns, queue] = await Promise.all([
        listAgentMessagesPage(conversation.id, owner, { limit }),
        listAgentTurnSummaries(conversation.id),
        queuedAgentMessages(conversation.id),
      ])
      // 没有谁在跑：队里还有人等着就接着开轮，客户端再看一次快照就挂得上。
      if (!execution) await pickUpIdleConversation(conversation.id, queue)
      const snapshot: AgentConversationSnapshot = {
        messages: page.messages,
        turns,
        // 刷新后的页面据此挂回仍在进行的那一轮。
        activeTurn: active ? { turnId: active.turnId } : null,
        ...(cursor === undefined ? {} : { cursor }),
        queue,
        nextBeforeSeq: page.nextBeforeSeq,
      }
      return snapshot
    },
    {
      params: t.Object({ id: t.String() }),
      headers: deviceIdHeaderSchema(),
      query: t.Object({
        limit: t.Optional(t.String({ maxLength: 16 })),
        beforeSeq: t.Optional(t.String({ maxLength: 24 })),
      }),
    },
  )
  .get(
    '/api/agent/conversations/:id/follow-ups/:turnId',
    async ({ params, headers, authUser, status }) => {
      const conversation = await findAgentConversation(
        params.id,
        ownerOf(authUser, headers[DEVICE_ID_HEADER]),
      )
      if (!conversation) return status(404, NOT_FOUND)
      // 终帧已经把事件流关上了，句子落在轮的事实表上，这里单独读。
      return { followUps: await readAgentFollowUps(conversation.id, params.turnId) }
    },
    {
      params: t.Object({ id: t.String(), turnId: t.String() }),
      headers: deviceIdHeaderSchema(),
    },
  )
  .get(
    '/api/agent/conversations/:id/messages/:messageId/references/:index',
    async ({ params, query, headers, authUser, status }) => {
      const conversation = await findAgentConversation(
        params.id,
        ownerOf(authUser, headers[DEVICE_ID_HEADER]),
      )
      if (!conversation) return status(404, NOT_FOUND)
      const content = await readUserMessageContent(conversation.id, params.messageId)
      const references = content?.flatMap((block) =>
        block.type === 'text' ? (block.references ?? []) : [],
      )
      const reference = references?.[params.index]
      if (!reference) return status(404, { error: 'reference_not_found' })
      const original = query.variant === 'original' || query.variant === 'annotated'
      try {
        if ('mediaId' in reference) {
          const masked = query.variant !== 'original' && reference.maskMediaId
          const media = await readConversationMedia(
            reference.mediaId,
            conversation.id,
            authUser?.id ?? null,
            original || masked ? 'original' : 'preview',
          )
          if (!media) return status(404, { error: 'reference_not_found' })
          // Ordinary media retain their stored preview; selections render against original pixels.
          if (!masked)
            return new Response(media.bytes as Uint8Array<ArrayBuffer>, {
              headers: referenceHeaders(media.contentType),
            })
          const mask = await readConversationMedia(
            masked,
            conversation.id,
            authUser?.id ?? null,
            'original',
          )
          if (!mask) return status(404, { error: 'reference_not_found' })
          return await renderReferenceImage(media, original, mask, reference.regions)
        }
        const store = reference.image.store === 'durable' ? durableMediaStore() : objectStore()
        const bytes = await store.read(reference.image.object)
        const marked = query.variant !== 'original' ? reference.mask : undefined
        const maskStore = marked?.store === 'durable' ? durableMediaStore() : objectStore()
        return await renderReferenceImage(
          { bytes, contentType: reference.image.mime },
          original,
          marked
            ? { bytes: await maskStore.read(marked.object), contentType: marked.mime }
            : undefined,
          reference.regions,
        )
      } catch {
        return status(502, { error: 'object_storage_error' })
      }
    },
    {
      params: t.Object({
        id: t.String(),
        messageId: t.String(),
        index: t.Integer({ minimum: 0, maximum: BULK_ATTACHMENT_MAX_REFERENCES - 1 }),
      }),
      query: t.Object({
        variant: t.Optional(
          t.Union([t.Literal('thumbnail'), t.Literal('original'), t.Literal('annotated')]),
        ),
      }),
      headers: deviceIdHeaderSchema(),
    },
  )

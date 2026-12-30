import type {
  AgentImageEditAction,
  AgentMessageQueuedBody,
  AgentTurnReference,
  AuthUserView,
} from '@image-playground/shared'
import {
  AGENT_IMAGE_MAX_N,
  AGENT_REGION_NOTE_MAX_CHARS,
  AGENT_TURN_MAX_INLINE_REFERENCES,
  AGENT_TURN_MAX_REFERENCES,
  GPT_IMAGE_26_GIF_DURATION_MAX_MS,
  GPT_IMAGE_26_GIF_DURATION_MIN_MS,
  GPT_IMAGE_26_GIF_DURATION_STEP_MS,
  GPT_IMAGE_26_GIF_FRAME_MAX,
  GPT_IMAGE_26_GIF_FRAME_MIN,
} from '@image-playground/shared'
import { Elysia, t } from 'elysia'
import { config } from '../../config'
import { capabilityUnavailable, isCapabilityEnabled } from '../../lib/capabilities'
import { badRequestOnValidation, deviceIdSchema, imageDataUrlSchema } from '../../lib/http'
import { attachmentLimits, BULK_ATTACHMENT_MAX_REFERENCES } from '../../lib/operator-config'
import { resolveAuthUser } from '../../lib/user-auth'
import {
  type AgentOwner,
  agentTurnSettled,
  conversationExecution,
  findAgentConversation,
  type InboxEntry,
  type RunningTurn,
  runningTurn,
} from '../../modules/agent'

/** 归属不依赖登录能力：有会话 cookie 就挂用户，否则挂设备。 */
export function ownerOf(authUser: AuthUserView | null, deviceId: string): AgentOwner {
  return authUser ? { kind: 'user', userId: authUser.id } : { kind: 'device', deviceId }
}

export const NOT_FOUND = { error: 'conversation_not_found' }
export const TURN_NOT_FOUND = { error: 'turn_not_found' }

/** 统一创建带参数校验、能力开关与会话解析的智能体子路由组。 */
export function createAgentRouteGroup(name: string) {
  return new Elysia({ name })
    .use(badRequestOnValidation())
    .onBeforeHandle(() => {
      if (!isCapabilityEnabled('agent:chat')) return capabilityUnavailable('agent:chat')
    })
    .use(resolveAuthUser)
}

/**
 * 参数浮层里选的生成参数。全部可选：没选的项由部署默认补齐，选了坏值也不该让整轮失败——
 * 映射那一步会把认不得的值丢掉（见 `modules/agent/tools/generation/queue-params.ts`）。
 */
export const paramsSchema = t.Optional(
  t.Object({
    productionMode: t.Optional(t.Literal(true)),
    production: t.Optional(
      t.Object({
        documentId: t.String({ minLength: 1, maxLength: 128 }),
        revision: t.Integer({ minimum: 1 }),
        target: t.String({ pattern: '^(setting|outline|scene|shots|shot|look|location|clip)$' }),
        sceneId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        lookId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        locationId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        clipId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        shotId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        quote: t.Optional(
          t.Object({
            start: t.Integer({ minimum: 0 }),
            end: t.Integer({ minimum: 1 }),
            text: t.String({ minLength: 1, maxLength: 100000 }),
          }),
        ),
      }),
    ),
    video: t.Optional(
      t.Object({
        model: t.String({ minLength: 1, maxLength: 128 }),
        durationSeconds: t.Number({ minimum: 1, maximum: 60 }),
        aspectRatio: t.Union([t.Literal('16:9'), t.Literal('9:16'), t.Literal('1:1')]),
        resolution: t.Union([
          t.Literal('480p'),
          t.Literal('720p'),
          t.Literal('1080p'),
          t.Literal('2k'),
        ]),
        voiceIds: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 16 })),
      }),
    ),
    thinkingDepth: t.Optional(t.Union([t.Literal('fast'), t.Literal('medium'), t.Literal('deep')])),
    autoThinking: t.Optional(t.Literal(true)),
    model: t.Optional(t.String({ maxLength: 128 })),
    /** 原标签页工作台的出图模型。只用于阶段授权报价，不改变对话模型。 */
    canvasImageModel: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
    /** 原标签页工作台的出图张数。只用于阶段授权报价，不改变对话生图张数。 */
    canvasImageCount: t.Optional(t.Integer({ minimum: 1, maximum: AGENT_IMAGE_MAX_N })),
    /**
     * 直接出图偏好。对话生图只认 true。画布 runNodes 缺席按默认开，只有 false 弹确认卡。
     */
    autoSubmit: t.Optional(t.Boolean()),
    /** 图片生成：原话出图，不改写。只认显式 true。 */
    directImage: t.Optional(t.Literal(true)),
    size: t.Optional(t.String({ maxLength: 32 })),
    quality: t.Optional(t.String({ maxLength: 16 })),
    output_format: t.Optional(t.String({ maxLength: 16 })),
    output_compression: t.Optional(t.Integer({ minimum: 0, maximum: 100 })),
    frame_count: t.Optional(
      t.Integer({ minimum: GPT_IMAGE_26_GIF_FRAME_MIN, maximum: GPT_IMAGE_26_GIF_FRAME_MAX }),
    ),
    frame_duration_ms: t.Optional(
      t.Integer({
        minimum: GPT_IMAGE_26_GIF_DURATION_MIN_MS,
        maximum: GPT_IMAGE_26_GIF_DURATION_MAX_MS,
        multipleOf: GPT_IMAGE_26_GIF_DURATION_STEP_MS,
      }),
    ),
    gemini_aspect_ratio: t.Optional(t.String({ maxLength: 16 })),
    gemini_image_size: t.Optional(t.String({ maxLength: 16 })),
    gemini_thinking_level: t.Optional(t.String({ maxLength: 16 })),
    n: t.Optional(t.Integer({ minimum: 1, maximum: AGENT_IMAGE_MAX_N })),
  }),
)

/**
 * 一张参考图。字节只在浏览器里的内联发过来；已经在云媒体里的（画布上选中的原图）
 * 只发 id——八张原图内联一次就是几十 MB 的请求体，传几分钟还白占一遍出站带宽。
 *
 * 两路合成一个对象、由 `turnReferences` 分辨，而不是写成 `t.Union`：exact-mirror 没有
 * TypeCompiler 时不支持 Union，路由一编译就是一条启动期告警，而且那条路由从此不再做
 * 请求体裁剪。原件与遮罩分别携带内联字节或已就绪的媒体身份。
 */
export const referencesSchema = t.Optional(
  t.Array(
    t.Object({
      imageId: t.String({ minLength: 1, maxLength: 128 }),
      dataUrl: t.Optional(imageDataUrlSchema()),
      mediaId: t.Optional(t.String({ format: 'uuid' })),
      maskMediaId: t.Optional(t.String({ format: 'uuid' })),
      name: t.Optional(t.String({ maxLength: 200 })),
      maskDataUrl: t.Optional(imageDataUrlSchema()),
      editAction: t.Optional(t.String({ pattern: '^(inpaint|erase|crop|outpaint)$' })),
      regions: t.Optional(
        t.Array(
          t.Object({
            number: t.Optional(t.Integer({ minimum: 1, maximum: 1000000 })),
            x: t.Number({ minimum: 0, maximum: 1 }),
            y: t.Number({ minimum: 0, maximum: 1 }),
            width: t.Number({ exclusiveMinimum: 0, maximum: 1 }),
            height: t.Number({ exclusiveMinimum: 0, maximum: 1 }),
            note: t.Optional(t.String({ minLength: 1, maxLength: AGENT_REGION_NOTE_MAX_CHARS })),
            arrow: t.Optional(
              t.Object({
                x: t.Number({ minimum: 0, maximum: 1 }),
                y: t.Number({ minimum: 0, maximum: 1 }),
              }),
            ),
          }),
          { maxItems: 32 },
        ),
      ),
    }),
    { maxItems: BULK_ATTACHMENT_MAX_REFERENCES },
  ),
)

type ReferenceBody = NonNullable<(typeof referencesSchema)['static']>[number]

/**
 * 两路只能二选一：都给或都不给都是坏请求，分不清该拿哪一份字节。
 *
 * 内联那一路另有硬上限（{@link AGENT_TURN_MAX_INLINE_REFERENCES}）：一轮的总张数放宽到几十张
 * 靠的是「按 id 发、字节不进请求体」，真带字节的那几张一多，请求体还是几十 MB，传几分钟
 * 再白占一遍出站带宽。超了当坏请求打回，用户的话还在输入框里。
 */
function isEditAction(value: string): value is AgentImageEditAction {
  return value === 'inpaint' || value === 'erase' || value === 'crop' || value === 'outpaint'
}

export function turnReferences(
  raw: readonly ReferenceBody[],
  authenticated: boolean,
): AgentTurnReference[] | null {
  const maximum = authenticated
    ? (attachmentLimits(config.operator)?.logicalReferences ?? AGENT_TURN_MAX_REFERENCES)
    : AGENT_TURN_MAX_REFERENCES
  if (raw.length > maximum) return null
  const references: AgentTurnReference[] = []
  let inline = 0
  for (const one of raw) {
    const editAction = one.editAction && isEditAction(one.editAction) ? one.editAction : undefined
    if (one.editAction && !editAction) return null
    if ((one.mediaId && one.maskDataUrl) || (one.dataUrl && one.maskMediaId)) return null
    if (
      one.regions?.some(
        (region) => region.x + region.width > 1 + 1e-9 || region.y + region.height > 1 + 1e-9,
      )
    )
      return null
    const name = one.name ? { name: one.name } : {}
    if (one.mediaId && !one.dataUrl)
      references.push({
        imageId: one.imageId,
        ...name,
        mediaId: one.mediaId,
        ...(one.maskMediaId ? { maskMediaId: one.maskMediaId } : {}),
        ...(one.regions ? { regions: one.regions } : {}),
        ...(editAction ? { editAction } : {}),
      })
    else if (one.dataUrl && !one.mediaId) {
      inline += 1
      references.push({
        imageId: one.imageId,
        ...name,
        dataUrl: one.dataUrl,
        ...(one.maskDataUrl ? { maskDataUrl: one.maskDataUrl } : {}),
        ...(one.regions ? { regions: one.regions } : {}),
        ...(editAction ? { editAction } : {}),
      })
    } else return null
  }
  return inline > AGENT_TURN_MAX_INLINE_REFERENCES ? null : references
}

/** 创作类型。缺席即图片：老客户端不发这一项，它们要的从来都是图。 */
export const modeSchema = t.Optional(t.Union([t.Literal('image'), t.Literal('video')]))

export const turnParams = t.Object({ id: t.String(), turnId: t.String() })
export const turnBody = t.Object({ deviceId: deviceIdSchema() })

/** 轮级端点共用这段：归属查会话、会话查在跑的轮，两级查不到都是同一个 404。 */
export async function activeTurnOf(
  params: { id: string; turnId: string },
  deviceId: string,
  authUser: AuthUserView | null,
): Promise<RunningTurn | null> {
  const conversation = await findAgentConversation(params.id, ownerOf(authUser, deviceId))
  const active = conversation ? runningTurn(conversation.id) : undefined
  return active?.turnId === params.turnId ? active : null
}

/**
 * 202 响应体按记录此刻的状态写：`consumed` 带处理它的那一轮，`pending` 带正在跑的那一轮。
 * 入队之后它可能已经被并发的收尾取走、被别的设备撤回，拿入队那一刻的状态会报错情况。
 */
export function queuedBody(entry: InboxEntry, runningTurnId?: string): AgentMessageQueuedBody {
  const turnId =
    entry.state === 'consumed'
      ? (entry.consumedTurnId ?? undefined)
      : entry.state === 'pending'
        ? runningTurnId
        : undefined
  return { queued: entry.view, state: entry.state, ...(turnId ? { turnId } : {}) }
}

export function lastEventId(raw: string | undefined): number {
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/**
 * 这个会话此刻是不是真有一轮在跑。
 *
 * 不能只看租约行：轮收尾时**先**落页脚、发终帧、关流，**再**异步把租约还回去，所以客户端看见
 * 这一轮结束之后的那一小段时间里，租约行仍然是 running。把它当「忙」，用户刚看完一轮就删不掉
 * 会话——2026-09-22 main 上 `agent-confirmations` 那格红灯正是撞进了这个窗口。
 * 落过页脚的那一轮按定义已经结束；没落页脚的（崩掉的执行者、封印租约）仍然算忙，由恢复扫描收尾。
 */
export async function conversationBusy(conversationId: string): Promise<boolean> {
  if (runningTurn(conversationId)) return true
  const execution = await conversationExecution(conversationId)
  if (!execution) return false
  return !(await agentTurnSettled(conversationId, execution.turn_id))
}

export const MAX_PG_INT4 = 2_147_483_647

export function parsePositiveIntQuery(
  raw: string | undefined,
  max?: number,
): number | undefined | null {
  if (raw === undefined) return undefined
  if (!/^[1-9]\d*$/.test(raw)) return null
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) return null
  if (max !== undefined && value > max) return null
  return value
}

import { t } from 'elysia'
import { deviceIdSchema } from '../../lib/http'
import { findAgentConversation } from '../../modules/agent'
import {
  MASK_PROMPT_POINTS_MAX,
  refineEditRegion,
  segmenterStatus,
} from '../../modules/agent/orchestration'
import { segmentRateLimiter } from '../../modules/agent/orchestration/masked/pure'
import { createAgentRouteGroup, modeSchema, NOT_FOUND, ownerOf } from './shared'

export const agentSkillsAndRegionRoutes = createAgentRouteGroup('agent-skills-and-region')
  // 自建分割服务的状态（部署后核对用）；`?probe=1` 再量一次真实往返，至多每 30 秒一次。
  .get(
    '/api/agent/edit-region/segmenter',
    async ({ query, set }) => {
      set.headers['cache-control'] = 'no-store'
      return segmenterStatus(query.probe === '1')
    },
    { query: t.Object({ probe: t.Optional(t.String({ maxLength: 1 })) }) },
  )
  // 范围确认卡上点一下（包含 / 排除）：在提议的区域上重新分割，回一张编辑格式的 PNG 蒙版。
  // 只给登录用户：原图按会话认领读，提议必须是这个会话里的那一张。
  .post(
    '/api/agent/conversations/:id/edit-region/:proposalId/segment',
    async ({ params, body, authUser, status, request, set }) => {
      if (!authUser) return status(404, NOT_FOUND)
      const conversation = await findAgentConversation(params.id, ownerOf(authUser, body.deviceId))
      if (!conversation) return status(404, NOT_FOUND)
      // 分割服务由各部署共用、单并发：每个用户限次数，且同时只跑一个。
      const release = segmentRateLimiter.begin(authUser.id)
      if (!release) return status(429, { error: 'segmentation_rate_limited' })
      let result: Awaited<ReturnType<typeof refineEditRegion>>
      try {
        result = await refineEditRegion({
          conversationId: conversation.id,
          userId: authUser.id,
          proposalId: params.proposalId,
          ...(body.region === undefined ? {} : { region: body.region }),
          ...(body.area ? { area: body.area } : {}),
          points: body.points,
          signal: request.signal,
        })
      } finally {
        release()
      }
      if (result.kind === 'not_found') return status(404, NOT_FOUND)
      if (result.kind === 'unavailable') return status(503, { error: 'segmentation_unavailable' })
      if (result.kind === 'failed') return status(502, { error: 'segmentation_failed' })
      set.headers['cache-control'] = 'no-store'
      return {
        mask: `data:image/png;base64,${result.mask.toString('base64')}`,
        provider: result.provider,
        elapsedMs: result.elapsedMs,
      }
    },
    {
      params: t.Object({ id: t.String(), proposalId: t.String({ maxLength: 64 }) }),
      body: t.Object({
        deviceId: deviceIdSchema(),
        region: t.Optional(t.Integer({ minimum: 1, maximum: 99 })),
        area: t.Optional(t.Literal('added')),
        points: t.Array(
          t.Object({
            x: t.Number({ minimum: 0, maximum: 1 }),
            y: t.Number({ minimum: 0, maximum: 1 }),
            include: t.Boolean(),
          }),
          { minItems: 1, maxItems: MASK_PROMPT_POINTS_MAX },
        ),
      }),
    },
  )
  .get(
    // 输入框打 `/` 时的候选，也是模板页的清单。只有名字与「何时用」：正文是给模型读的，
    // 不是给这个弹层读的；预置模板另带封面与钉死的参数，那几项只给界面。
    '/api/agent/skills',
    async ({ query, authUser }) => {
      // 动态引入：`skills` 与 `tools` 静态依赖 pi，模块图不该因为一条清单端点被提到路由加载时。
      const [
        { listAgentSkillSummaries, ensureAgentSkills },
        { resolveAgentMode, resolveAgentModel },
      ] = await Promise.all([import('../../lib/agent/skills'), import('../../modules/agent/tools')])
      await ensureAgentSkills()
      // 做不了视频的部署里没有视频轮，所以也没有只有视频轮看得见的技能。
      // 非模板技能的「已验证」跟部署默认的出图模型比（ADR 0020）。
      return {
        skills: await listAgentSkillSummaries(
          resolveAgentMode(query.mode ?? 'image'),
          authUser?.id ?? null,
          resolveAgentModel('image')?.model,
          // 画布技能只进画布视图的 `/` 菜单；不带 surface 的旧客户端按 Agent 模式。
          query.surface === 'canvas' ? 'canvas' : 'chat',
        ),
      }
    },
    { query: t.Object({ mode: modeSchema, surface: t.Optional(t.String()) }) },
  )
  .get(
    // 预置模板的封面与参考图。图片随技能目录发布，所以取法也跟着技能走：认技能名与文件名，
    // 路径守卫与读正文那一路同一份。不认证——这些字节随镜像发给所有人，本来就不是谁的私物。
    '/api/agent/skills/:name/files/:file',
    async ({ params, query, status }) => {
      const [{ readAgentSkillFileBytes, ensureAgentSkills }, { resolveAgentMode }] =
        await Promise.all([import('../../lib/agent/skills'), import('../../modules/agent/tools')])
      await ensureAgentSkills()
      const result = await readAgentSkillFileBytes(
        resolveAgentMode(query.mode ?? 'image'),
        params.name,
        params.file,
      )
      if (result.kind !== 'ok') return status(404, { error: 'skill_file_not_found' })
      return new Response(result.bytes, {
        headers: {
          'content-type': result.contentType,
          // 随镜像发的静态字节：同一个部署里它不会变，变了也是换了一版镜像。
          'cache-control': 'public, max-age=3600, immutable',
        },
      })
    },
    {
      params: t.Object({
        name: t.String({ maxLength: 128 }),
        file: t.String({ maxLength: 128 }),
      }),
      query: t.Object({ mode: modeSchema }),
    },
  )

import { eq } from 'drizzle-orm'
import { Elysia, t } from 'elysia'
import { config } from '../config'
import { getDbHandle as getHandle } from '../lib/db'
import { requireAuth } from '../lib/middleware'
import { createTaskMetaCache, type TaskMetaCache } from '../lib/task-meta-cache'

interface TaskMeta {
  id: string
}

const _caches = new Map<string, TaskMetaCache<TaskMeta>>()
function getTaskMetaCache() {
  const url = process.env.DATABASE_URL?.trim() || config.databaseUrl
  let c = _caches.get(url)
  if (!c) {
    c = createTaskMetaCache<TaskMeta>({
      maxEntries: 200,
      ttlMs: 30_000,
      load: async (taskId) => {
        const { db, schema } = getHandle()
        const rows = await db
          .select({ id: schema.queue_tasks.id })
          .from(schema.queue_tasks)
          .where(eq(schema.queue_tasks.id, taskId))
          .limit(1)
        return rows[0] ?? null
      },
    })
    _caches.set(url, c)
  }
  return c
}

async function proxyTaskImage(
  taskId: string,
  imageType: 'image' | 'input-image',
  index: string,
  range: string | null,
): Promise<Response> {
  const meta = await getTaskMetaCache().get(taskId)
  if (!meta) {
    return Response.json({ error_code: 'task_not_found' }, { status: 404 })
  }

  const bffBase = (process.env.BFF_INTERNAL_URL?.trim() || config.bffInternalUrl).replace(
    /\/+$/,
    '',
  )
  const internalApiToken = config.auth.internalApiToken
  const upstream = `${bffBase}/v1/queue/requests/${taskId}/${imageType}/${index}`
  const upstreamHeaders: Record<string, string> = {}
  if (internalApiToken) upstreamHeaders.authorization = `Bearer ${internalApiToken}`
  // 视频靠 Range 起播和拖进度条（Safari 没有 206 就不播）；Range 原样转给 BFF。
  if (range) upstreamHeaders.range = range
  const res = await fetch(upstream, { headers: upstreamHeaders })
  if (!res.ok && res.status !== 416) {
    return Response.json(
      { error_code: 'upstream_failed', upstream_status: res.status },
      { status: res.status },
    )
  }

  const headers: Record<string, string> = {
    'content-type': res.headers.get('content-type') ?? 'application/octet-stream',
    'cache-control': 'private, max-age=600',
  }
  // BFF 给 SVG 加的沙箱头必须跟着透传，否则直接打开这个地址时 SVG 会在后台域名下当文档执行。
  // 定位头跟着 body 一起走，客户端才不会把一段字节当成整份。
  const passthrough = ['content-security-policy', 'x-content-type-options', 'content-disposition']
  if (!res.headers.has('content-encoding')) {
    passthrough.push('accept-ranges', 'content-range', 'content-length')
  }
  for (const name of passthrough) {
    const value = res.headers.get(name)
    if (value !== null) headers[name] = value
  }
  if (res.status === 416) return new Response(null, { status: 416, headers })
  return new Response(res.body, { status: res.status === 206 ? 206 : 200, headers })
}

export const imagesRoutes = new Elysia()
  .use(requireAuth)
  .get(
    '/api/tasks/:id/image',
    ({ params, query, request }) =>
      proxyTaskImage(params.id, 'image', query.idx ?? '0', request.headers.get('range')),
    {
      params: t.Object({ id: t.String() }),
      query: t.Object({ idx: t.Optional(t.String()) }),
    },
  )
  .get(
    '/api/tasks/:id/input-image',
    ({ params, query, request }) =>
      proxyTaskImage(params.id, 'input-image', query.idx ?? '0', request.headers.get('range')),
    {
      params: t.Object({ id: t.String() }),
      query: t.Object({ idx: t.Optional(t.String()) }),
    },
  )

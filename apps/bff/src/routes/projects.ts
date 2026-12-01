import {
  isProjectWrite,
  PROJECT_BATCH_DELETE_MAX,
  PROJECT_DOCUMENT_MAX_BYTES,
  PROJECT_PAGE_MAX_SIZE,
  PROJECT_PAGE_SIZE,
} from '@image-playground/shared'
import { Elysia, t } from 'elysia'
import { config } from '../config'
import { capabilityUnavailable, isCapabilityEnabled } from '../lib/capabilities'
import { ensureProjectConversation } from '../lib/projectConversations'
import {
  decodeRecentProjectCursor,
  listProjects,
  listRecentProjects,
  listRecycledProjects,
  readProject,
  recycleProject,
  recycleProjectsBatch,
  writeProject,
} from '../lib/projects'
import { resolveAuthUser } from '../lib/user-auth'

const id = t.String({ format: 'uuid' })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function readWrite(request: Request): Promise<unknown> {
  const budget =
    Math.min(PROJECT_DOCUMENT_MAX_BYTES, config.operator.quotas['sync:project-document-bytes']) +
    2048
  if (Number(request.headers.get('content-length')) > budget) return null
  const reader = request.body?.getReader()
  if (!reader) return null
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > budget) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
}
export const projectRoutes = new Elysia()
  .onError({ as: 'scoped' }, ({ code, set }) => {
    if (code === 'VALIDATION') {
      set.status = 400
      return { error: 'invalid_project_request' }
    }
  })
  .use(resolveAuthUser)
  .onBeforeHandle(({ set }) => {
    set.headers['cache-control'] = 'private, no-store'
    if (!isCapabilityEnabled('accounts:sync')) return capabilityUnavailable('accounts:sync')
  })
  .get(
    '/api/projects',
    async ({ authUser, query, status }) => {
      if (!authUser) return status(401, { error: 'unauthorized' })
      const limit = query.limit ?? PROJECT_PAGE_SIZE
      // 旧客户端不带 order，仍按 id 翻页；新客户端按最近更新翻，游标是不透明串。
      if (query.order !== 'recent') {
        if (query.cursor !== undefined && !UUID.test(query.cursor))
          return status(400, { error: 'invalid_project_request' })
        return listProjects(authUser.id, limit, query.cursor)
      }
      const cursor =
        query.cursor === undefined ? undefined : decodeRecentProjectCursor(query.cursor)
      if (cursor === null) return status(400, { error: 'invalid_project_request' })
      return listRecentProjects(authUser.id, limit, cursor, query.deletedSince)
    },
    {
      query: t.Object({
        limit: t.Optional(t.Numeric({ minimum: 1, maximum: PROJECT_PAGE_MAX_SIZE, multipleOf: 1 })),
        cursor: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        order: t.Optional(t.Literal('recent')),
        deletedSince: t.Optional(t.Numeric({ minimum: 0, multipleOf: 1 })),
      }),
    },
  )
  .get(
    '/api/projects/trash',
    async ({ authUser, query, status }) => {
      if (!authUser) return status(401, { error: 'unauthorized' })
      return listRecycledProjects(authUser.id, query.limit ?? PROJECT_PAGE_SIZE, query.cursor)
    },
    {
      query: t.Object({
        limit: t.Optional(t.Numeric({ minimum: 1, maximum: PROJECT_PAGE_MAX_SIZE, multipleOf: 1 })),
        cursor: t.Optional(id),
      }),
    },
  )
  .post(
    '/api/projects/batch-delete',
    async ({ authUser, body, status }) => {
      if (!authUser) return status(401, { error: 'unauthorized' })
      return recycleProjectsBatch(authUser.id, body.ids)
    },
    { body: t.Object({ ids: t.Array(id, { minItems: 1, maxItems: PROJECT_BATCH_DELETE_MAX }) }) },
  )
  .delete(
    '/api/projects/:id',
    async ({ authUser, params, status }) => {
      if (!authUser) return status(401, { error: 'unauthorized' })
      const result = await recycleProject(authUser.id, params.id)
      return result.ok ? result : status(result.status, { error: result.error })
    },
    { params: t.Object({ id }) },
  )
  .post(
    '/api/projects/:id/restore',
    async ({ authUser, params, status }) => {
      if (!authUser) return status(401, { error: 'unauthorized' })
      const result = await recycleProject(authUser.id, params.id, true)
      return result.ok
        ? result
        : status(result.status, {
            error: result.error,
            ...('count' in result ? { count: result.count, limit: result.limit } : {}),
          })
    },
    { params: t.Object({ id }) },
  )
  .get(
    '/api/projects/:id',
    async ({ authUser, params, request, status }) => {
      if (!authUser) return status(401, { error: 'unauthorized' })
      const project = await readProject(authUser.id, params.id)
      if (!project) return status(404, { error: 'project_not_found' })
      if (project.deletedAt != null) return status(410, { error: 'project_deleted' })
      const { deletedAt: _, ...active } = project
      // 老前端对文档字段严格校验；只给显式请求的新前端发送新增的身份字段。
      if (new URL(request.url).searchParams.get('identity') === '1') return active
      const {
        experience: _experience,
        sourceProjectId: _sourceProjectId,
        ...legacyDocument
      } = active.document
      return { ...active, document: legacyDocument }
    },
    { params: t.Object({ id }) },
  )
  .put(
    '/api/projects/:id/conversation',
    async ({ authUser, params, body, status }) => {
      if (!authUser) return status(401, { error: 'unauthorized' })
      if (!isCapabilityEnabled('agent:chat')) return capabilityUnavailable('agent:chat')
      const result = await ensureProjectConversation(authUser.id, params.id, body.conversationId)
      return result.ok
        ? { conversation: result.conversation }
        : status(result.status, { error: result.error })
    },
    { params: t.Object({ id }), body: t.Object({ conversationId: t.Optional(id) }) },
  )
  .put(
    '/api/projects/:id',
    async ({ authUser, params, request, status }) => {
      if (!authUser) return status(401, { error: 'unauthorized' })
      const body = await readWrite(request)
      if (!isProjectWrite(body)) return status(400, { error: 'invalid_project_document' })
      if (
        Buffer.byteLength(JSON.stringify(body.document)) >
          config.operator.quotas['sync:project-document-bytes'] ||
        body.document.elements.length > config.operator.quotas['sync:project-elements']
      )
        return status(413, { error: 'project_document_too_large' })
      const result = await writeProject(authUser.id, params.id, body)
      return result.ok
        ? result.project
        : status(result.status, {
            error: result.error,
            ...('revision' in result ? { revision: result.revision } : {}),
            ...('count' in result ? { count: result.count, limit: result.limit } : {}),
          })
    },
    { params: t.Object({ id }), parse: 'none' },
  )

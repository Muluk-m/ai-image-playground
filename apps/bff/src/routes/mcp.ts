import { Elysia } from 'elysia'
import * as Y from 'yjs'
import { agentSkills, ensureAgentSkills } from '../lib/agent/skills'
import { captureServerEvent } from '../lib/analytics'
import { appVersion } from '../lib/app-version'
import type { CliScope } from '../lib/cli/auth'
import { cliBoundary } from '../lib/cli/boundary'
import { availableImageModels } from '../lib/cli/images'
import { availableVideoModels } from '../lib/cli/videos'
import { log } from '../lib/logger'
import { handleMcpJsonRpc } from '../lib/mcp/handler'
import { listRecentProjects } from '../lib/projects'
import { loadSkillSopBundle } from '../modules/agent'
import { accessCanvasDocument, CanvasSyncError, executeCanvasCommand } from '../modules/canvas'

const MCP_MAX_BODY_BYTES = 512 * 1024

type ReadJsonBodyResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly reason: 'too_large' | 'parse_error' }

async function readJsonBody(request: Request): Promise<ReadJsonBodyResult> {
  const contentLengthHeader = request.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader)
    if (Number.isFinite(contentLength) && contentLength > MCP_MAX_BODY_BYTES) {
      return { ok: false, reason: 'too_large' }
    }
  }
  const reader = request.body?.getReader()
  if (!reader) return { ok: false, reason: 'parse_error' }
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MCP_MAX_BODY_BYTES) {
        await reader.cancel()
        return { ok: false, reason: 'too_large' }
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    try {
      return { ok: true, body: JSON.parse(text + decoder.decode()) }
    } catch {
      return { ok: false, reason: 'parse_error' }
    }
  } catch {
    return { ok: false, reason: 'parse_error' }
  } finally {
    reader.releaseLock()
  }
}

/**
 * Streamable HTTP MCP 网关（`/api/mcp`）。
 * 鉴权、能力门禁（`cli:api` + `accounts:sync`）与双层限流 100% 复用 `cliBoundary`，
 * 仅暴露只读诊断、脱敏模板导出、Skill Resources 与零自动扣费的原子模板实例化。
 */
export const mcpRoutes = new Elysia().use(cliBoundary()).post(
  '/api/mcp',
  async ({ request, cli, set }) => {
    set.headers['cache-control'] = 'private, no-store'
    const parsed = await readJsonBody(request)
    if (!parsed.ok) {
      if (parsed.reason === 'too_large') {
        set.status = 413
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Request body too large' },
        }
      }
      set.status = 400
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      }
    }
    const body = parsed.body

    try {
      const response = await handleMcpJsonRpc(body, {
        serverVersion: appVersion(),
        onToolCall: (tool, succeeded, duration_ms) =>
          captureServerEvent({
            event: 'mcp_tool_invoked',
            distinctId: cli.user.id,
            properties: { tool, succeeded, duration_ms },
          }),
        userId: cli.user.id,
        scopes: new Set(cli.scopes as readonly CliScope[]),
        listModels: async () => ({
          image: await availableImageModels(),
          video: await availableVideoModels(),
        }),
        listProjects: async (limit) => {
          const page = await listRecentProjects(cli.user.id, limit)
          return page.projects
        },
        readCanvasDoc: async (projectId) => {
          const state = await accessCanvasDocument(cli.user.id, projectId)
          const doc = new Y.Doc()
          if (state.byteLength > 0) Y.applyUpdate(doc, state)
          return doc
        },
        mutateCanvasDoc: async (projectId, call, mutate) => {
          const result = await executeCanvasCommand(
            cli.user.id,
            projectId,
            {
              turnId: call.callId,
              toolCallId: call.callId,
              label: call.label,
              args: call.args,
            },
            mutate,
          )
          return { commandId: result.commandId }
        },
        listSkills: async () => {
          await ensureAgentSkills()
          return agentSkills('image').map((skill) => ({
            name: skill.name,
            title: skill.title,
            description: skill.description,
          }))
        },
        readSkillSop: async (skillName) => {
          const bundle = await loadSkillSopBundle({
            mode: 'image',
            skillName,
            userId: null,
          })
          return { found: bundle.found, text: bundle.body }
        },
        mapError: (error) =>
          error instanceof CanvasSyncError ? { code: -32004, message: error.message } : null,
        onError: (error) => {
          log.error({ err: error, userId: cli.user.id }, 'MCP request execution failed')
        },
      })

      if (response === null) {
        set.status = 202
        return ''
      }
      return response
    } catch (error) {
      const requestId =
        !Array.isArray(body) &&
        body &&
        typeof body === 'object' &&
        (typeof (body as { id?: unknown }).id === 'string' ||
          typeof (body as { id?: unknown }).id === 'number')
          ? (body as { id: string | number }).id
          : null
      if (error instanceof CanvasSyncError) {
        return {
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32004, message: error.message },
        }
      }
      log.error({ err: error, userId: cli.user.id }, 'MCP request execution failed')
      return {
        jsonrpc: '2.0',
        id: requestId,
        error: { code: -32603, message: 'Internal error' },
      }
    }
  },
  { parse: 'none' },
)

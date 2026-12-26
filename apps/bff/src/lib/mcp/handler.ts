import {
  type CanvasOrigin,
  type CanvasTemplatePackage,
  exportSanitizedCanvasTemplate,
  instantiateCanvasTemplate,
  parseCanvasTemplatePackage,
  readCanvasDocument,
  validateCanvasWiring,
} from '@image-playground/shared'
import type * as Y from 'yjs'
import type { CliScope } from '../cli/auth'

export const MCP_PROTOCOL_VERSION = '2025-03-26'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const KNOWN_TEMPLATE_ERRORS = new Set([
  'invalid_template_package',
  'unsupported_template_version',
  'invalid_template_id',
  'invalid_template_name',
  'invalid_template_description',
  'empty_template_nodes',
  'template_too_many_nodes',
  'invalid_template_edges',
  'template_too_many_edges',
  'invalid_template_node',
  'invalid_template_node_id',
  'invalid_template_node_type',
  'invalid_template_node_geometry',
  'invalid_template_node_name',
  'invalid_template_node_text',
  'invalid_template_embedded_image',
  'invalid_template_edge',
  'invalid_template_edge_ref',
  'template_too_many_slots',
  'invalid_template_slot',
  'invalid_template_slot_field',
  'invalid_template_slot_value',
  'invalid_template_offset',
  'template_id_collision',
])

export interface JsonRpcRequest {
  readonly jsonrpc?: unknown
  readonly id?: string | number | null
  readonly method?: unknown
  readonly params?: unknown
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

export interface McpSkillResourceSummary {
  readonly name: string
  readonly title: string
  readonly description: string
}

export interface McpRuntimeDeps {
  readonly serverVersion: string
  readonly userId: string
  readonly scopes: ReadonlySet<CliScope>
  readonly listModels: () => Promise<{
    readonly image: readonly unknown[]
    readonly video: readonly unknown[]
  }>
  readonly listProjects: (limit: number) => Promise<readonly unknown[]>
  readonly readCanvasDoc: (projectId: string) => Promise<Y.Doc>
  readonly mutateCanvasDoc: (
    projectId: string,
    call: { readonly callId: string; readonly label: string; readonly args: unknown },
    mutate: (doc: Y.Doc, origin: CanvasOrigin) => void,
  ) => Promise<{ readonly commandId?: string }>
  readonly listSkills: () => Promise<readonly McpSkillResourceSummary[]>
  readonly readSkillSop: (
    skillName: string,
  ) => Promise<{ readonly found: boolean; readonly text: string }>
  /** 将底层领域异常（如 CanvasSyncError）映射为安全的 JSON-RPC 错误；返回 null 表示未知异常。 */
  readonly mapError?: (error: unknown) => { readonly code: number; readonly message: string } | null
  readonly onError?: (error: unknown) => void
  readonly onToolCall?: (tool: string, succeeded: boolean, durationMs: number) => void
}

const MCP_TOOLS = [
  {
    name: 'list_models',
    description: '列出当前可用图片与视频模型清单（含成本分层与能力摘要，零扣费）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_projects',
    description: '列出当前用户的云端画布项目（只读）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_canvas',
    description: '只读获取指定云端画布项目的节点与连线快照。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', format: 'uuid' },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'audit_canvas_wiring',
    description: '对指定画布执行发射前静态连线与端口巡检（零模型调用、零扣费）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', format: 'uuid' },
        nodeIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'export_canvas_template',
    description: '将指定画布脱敏导出为可复用的轻量画布模板包（剥离私有媒体与对话）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', format: 'uuid' },
        templateId: { type: 'string', minLength: 1, maxLength: 64 },
        name: { type: 'string', minLength: 1, maxLength: 120 },
        nodeIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['projectId', 'templateId', 'name'],
      additionalProperties: false,
    },
  },
  {
    name: 'instantiate_canvas_template',
    description:
      '将脱敏画布模板包单事务原子批量写入目标画布项目（支持槽位替换与坐标偏移，不触发自动扣费生成）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', format: 'uuid' },
        template: { type: 'object' },
        slotValues: { type: 'object', additionalProperties: { type: 'string' } },
        offset: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y'],
        },
      },
      required: ['projectId', 'template'],
      additionalProperties: false,
    },
  },
] as const

function ok(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result }
}

function err(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function toolResult(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function requireMcpScope(deps: McpRuntimeDeps, scope: CliScope): string | null {
  return deps.scopes.has(scope) ? null : `missing_scope:${scope}`
}

function parseProjectId(args: Record<string, unknown>): string | null {
  const raw = args.projectId
  return typeof raw === 'string' && UUID_RE.test(raw) ? raw : null
}

function parseOptionalStringArray(
  value: unknown,
): { readonly ok: true; readonly value: string[] | undefined } | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (!Array.isArray(value)) return { ok: false }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) return { ok: false }
    out.push(item)
  }
  return { ok: true, value: out }
}

function parseOptionalSlotValues(
  value: unknown,
):
  | { readonly ok: true; readonly value: Record<string, string> | undefined }
  | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (!isRecord(value)) return { ok: false }
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return { ok: false }
    out[key] = item
  }
  return { ok: true, value: out }
}

function parseOptionalOffset(
  value: unknown,
):
  | { readonly ok: true; readonly value: { readonly x: number; readonly y: number } | undefined }
  | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (
    !isRecord(value) ||
    typeof value.x !== 'number' ||
    !Number.isFinite(value.x) ||
    typeof value.y !== 'number' ||
    !Number.isFinite(value.y)
  )
    return { ok: false }
  return { ok: true, value: { x: value.x, y: value.y } }
}

const MCP_MAX_BATCH_SIZE = 20

/**
 * 处理单条或批量（JSON-RPC 2.0 数组）Streamable HTTP MCP 请求。
 * 仅含通知时返回 `null`，由路由回 `202 Accepted`。
 */
export async function handleMcpJsonRpc(
  raw: unknown,
  deps: McpRuntimeDeps,
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(raw)) {
    if (raw.length === 0 || raw.length > MCP_MAX_BATCH_SIZE) {
      return err(null, -32600, 'Invalid JSON-RPC batch size')
    }
    const responses: JsonRpcResponse[] = []
    for (const item of raw) {
      const res = await handleSingleMcpRequest(item, deps)
      if (res !== null) responses.push(res)
    }
    return responses.length > 0 ? responses : null
  }
  return handleSingleMcpRequest(raw, deps)
}

async function handleSingleMcpRequest(
  raw: unknown,
  deps: McpRuntimeDeps,
): Promise<JsonRpcResponse | null> {
  if (!isRecord(raw) || raw.jsonrpc !== '2.0' || typeof raw.method !== 'string') {
    return err(null, -32600, 'Invalid JSON-RPC 2.0 request')
  }
  const hasId = Object.prototype.hasOwnProperty.call(raw, 'id') && raw.id !== undefined
  if (hasId && typeof raw.id !== 'string' && typeof raw.id !== 'number' && raw.id !== null) {
    return err(null, -32600, 'Invalid JSON-RPC request id')
  }
  const id = hasId ? (raw.id as string | number | null) : null
  const method = raw.method
  const params = isRecord(raw.params) ? raw.params : {}

  // JSON-RPC 2.0：无 id 字段一律视为通知，不返回 JSON-RPC 响应，也不触发任何工具写操作。
  if (!hasId) {
    return null
  }

  if (method === 'notifications/initialized') {
    return err(id, -32600, 'notifications/initialized must be sent as a notification without id')
  }

  const tool =
    method === 'tools/call' && deps.onToolCall
      ? MCP_TOOLS.find((t) => t.name === params.name)
      : undefined
  const start = tool ? performance.now() : 0
  let succeeded = false
  try {
    const result = await dispatchMcpRequest(id, method, params, deps)
    succeeded = !result.error && !(isRecord(result.result) && result.result.isError === true)
    return result
  } catch (error) {
    const mapped = deps.mapError?.(error)
    if (mapped) return err(id, mapped.code, mapped.message)
    deps.onError?.(error)
    return err(id, -32603, 'Internal error')
  } finally {
    if (tool) deps.onToolCall?.(tool.name, succeeded, Math.round(performance.now() - start))
  }
}

async function dispatchMcpRequest(
  id: string | number | null,
  method: string,
  params: Record<string, unknown>,
  deps: McpRuntimeDeps,
): Promise<JsonRpcResponse> {
  if (method === 'initialize') {
    return ok(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: {
        name: 'muvloom-mcp',
        version: deps.serverVersion,
      },
    })
  }

  if (method === 'ping') {
    return ok(id, {})
  }

  if (method === 'tools/list') {
    const scopeErr = requireMcpScope(deps, 'images:read')
    if (scopeErr) return err(id, -32003, scopeErr)
    return ok(id, { tools: MCP_TOOLS })
  }

  if (method === 'resources/list') {
    const scopeErr = requireMcpScope(deps, 'images:read')
    if (scopeErr) return err(id, -32003, scopeErr)
    const skills = await deps.listSkills()
    return ok(id, {
      resources: skills.map((skill) => ({
        uri: `muvloom://skills/${skill.name}`,
        name: skill.title || skill.name,
        description: skill.description,
        mimeType: 'text/markdown',
      })),
    })
  }

  if (method === 'resources/read') {
    const scopeErr = requireMcpScope(deps, 'images:read')
    if (scopeErr) return err(id, -32003, scopeErr)
    const uri = typeof params.uri === 'string' ? params.uri.trim() : ''
    const match = /^muvloom:\/\/skills\/([A-Za-z0-9_-]+)$/.exec(uri)
    if (!match) return err(id, -32602, 'Invalid resource URI; expected muvloom://skills/<name>')
    const sop = await deps.readSkillSop(match[1]!)
    if (!sop.found) return err(id, -32004, `Skill resource not found: ${uri}`)
    return ok(id, {
      contents: [
        {
          uri,
          mimeType: 'text/markdown',
          text: sop.text,
        },
      ],
    })
  }

  if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : ''
    const args = isRecord(params.arguments) ? params.arguments : {}

    switch (name) {
      case 'list_models': {
        const scopeErr = requireMcpScope(deps, 'images:read')
        if (scopeErr) return err(id, -32003, scopeErr)
        return ok(id, toolResult(await deps.listModels()))
      }

      case 'list_projects': {
        const scopeErr = requireMcpScope(deps, 'images:read')
        if (scopeErr) return err(id, -32003, scopeErr)
        const rawLimit =
          typeof args.limit === 'number' && Number.isInteger(args.limit) ? args.limit : 20
        const limit = Math.min(Math.max(rawLimit, 1), 50)
        const projects = await deps.listProjects(limit)
        return ok(id, toolResult({ projects }))
      }

      case 'read_canvas': {
        const scopeErr = requireMcpScope(deps, 'images:read')
        if (scopeErr) return err(id, -32003, scopeErr)
        const projectId = parseProjectId(args)
        if (!projectId) return err(id, -32602, 'projectId must be a valid UUID')
        const doc = await deps.readCanvasDoc(projectId)
        try {
          const snapshot = readCanvasDocument(doc)
          return ok(
            id,
            toolResult({
              projectId,
              nodes: snapshot.nodes,
              edges: snapshot.edges,
            }),
          )
        } finally {
          doc.destroy()
        }
      }

      case 'audit_canvas_wiring': {
        const scopeErr = requireMcpScope(deps, 'images:read')
        if (scopeErr) return err(id, -32003, scopeErr)
        const projectId = parseProjectId(args)
        if (!projectId) return err(id, -32602, 'projectId must be a valid UUID')
        const parsedNodeIds = parseOptionalStringArray(args.nodeIds)
        if (!parsedNodeIds.ok)
          return err(id, -32602, 'nodeIds must be an array of non-empty strings')
        const doc = await deps.readCanvasDoc(projectId)
        try {
          const snapshot = readCanvasDocument(doc)
          const issues = validateCanvasWiring(snapshot, parsedNodeIds.value)
          return ok(
            id,
            toolResult({
              projectId,
              ok: issues.every((issue) => issue.severity !== 'error'),
              issues,
            }),
          )
        } finally {
          doc.destroy()
        }
      }

      case 'export_canvas_template': {
        const scopeErr = requireMcpScope(deps, 'images:read')
        if (scopeErr) return err(id, -32003, scopeErr)
        const projectId = parseProjectId(args)
        const templateId = typeof args.templateId === 'string' ? args.templateId.trim() : ''
        const templateName = typeof args.name === 'string' ? args.name.trim() : ''
        if (
          !projectId ||
          !templateId ||
          templateId.length > 64 ||
          !templateName ||
          templateName.length > 120
        ) {
          return err(
            id,
            -32602,
            'projectId (UUID), templateId (1-64 chars), and name (1-120 chars) are required',
          )
        }
        const parsedNodeIds = parseOptionalStringArray(args.nodeIds)
        if (!parsedNodeIds.ok)
          return err(id, -32602, 'nodeIds must be an array of non-empty strings')
        const doc = await deps.readCanvasDoc(projectId)
        try {
          const pkg = exportSanitizedCanvasTemplate(doc, {
            id: templateId,
            name: templateName,
            ...(parsedNodeIds.value ? { nodeIds: parsedNodeIds.value } : {}),
          })
          return ok(id, toolResult(pkg))
        } catch (error) {
          if (error instanceof Error && KNOWN_TEMPLATE_ERRORS.has(error.message)) {
            return ok(id, toolResult({ error: error.message }, true))
          }
          throw error
        } finally {
          doc.destroy()
        }
      }

      case 'instantiate_canvas_template': {
        const scopeErr = requireMcpScope(deps, 'images:write')
        if (scopeErr) return err(id, -32003, scopeErr)
        const projectId = parseProjectId(args)
        if (!projectId || !isRecord(args.template)) {
          return err(id, -32602, 'projectId and template object are required')
        }
        const parsedSlotValues = parseOptionalSlotValues(args.slotValues)
        if (!parsedSlotValues.ok) {
          return err(id, -32602, 'slotValues must be an object with string values')
        }
        const parsedOffset = parseOptionalOffset(args.offset)
        if (!parsedOffset.ok) {
          return err(id, -32602, 'offset must be an object with finite numeric x and y')
        }
        let parsedTemplate: CanvasTemplatePackage
        try {
          parsedTemplate = parseCanvasTemplatePackage(args.template)
        } catch (error) {
          return ok(
            id,
            toolResult(
              { error: error instanceof Error ? error.message : 'invalid_template_package' },
              true,
            ),
          )
        }
        const slotValues = parsedSlotValues.value
        const offset = parsedOffset.value

        let created: {
          readonly nodeIds: readonly string[]
          readonly idMap: Readonly<Record<string, string>>
        } = { nodeIds: [], idMap: {} }
        const callId = `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        try {
          const outcome = await deps.mutateCanvasDoc(
            projectId,
            {
              callId,
              label: `mcp:instantiate_canvas_template:${parsedTemplate.id}`,
              args: { templateId: parsedTemplate.id, slotValues, offset },
            },
            (doc, origin) => {
              created = instantiateCanvasTemplate(doc, parsedTemplate, {
                origin,
                ...(slotValues ? { slotValues } : {}),
                ...(offset ? { offset } : {}),
              })
            },
          )
          return ok(
            id,
            toolResult({
              projectId,
              saved: true,
              ...outcome,
              ...created,
            }),
          )
        } catch (error) {
          if (error instanceof Error && KNOWN_TEMPLATE_ERRORS.has(error.message)) {
            return ok(id, toolResult({ error: error.message }, true))
          }
          throw error
        }
      }

      default:
        return err(id, -32601, `Unknown MCP tool: ${name}`)
    }
  }

  return err(id, -32601, `Method not found: ${method}`)
}

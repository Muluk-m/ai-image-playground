import { describe, expect, it } from 'bun:test'
import {
  canvasOrigin,
  connectCanvasNodes,
  insertCanvasNode,
  readCanvasDocument,
} from '@image-playground/shared'
import * as Y from 'yjs'
import type { CliScope } from '../../../lib/cli/auth'
import {
  handleMcpJsonRpc,
  MCP_PROTOCOL_VERSION,
  type McpRuntimeDeps,
} from '../../../lib/mcp/handler'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'

it('reports only known MCP calls with an id and distinguishes denied calls in a batch', async () => {
  const { deps } = createDeps(['images:read'])
  const events: [string, boolean][] = []
  const call = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'list_models' } }
  await handleMcpJsonRpc(
    [
      call,
      { ...call, id: 1 },
      { ...call, id: 2, params: { name: 'private text' } },
      { ...call, id: 3, params: { name: 'instantiate_canvas_template' } },
    ],
    { ...deps, onToolCall: (tool, ok) => events.push([tool, ok]) },
  )
  expect(events).toEqual([
    ['list_models', true],
    ['instantiate_canvas_template', false],
  ])
})

it('counts an invalid template as a failed tool even when JSON-RPC succeeded', async () => {
  const { deps } = createDeps()
  const outcomes: boolean[] = []
  const response = await handleMcpJsonRpc(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'instantiate_canvas_template',
        arguments: { projectId: PROJECT_ID, template: {} },
      },
    },
    { ...deps, onToolCall: (_, succeeded) => outcomes.push(succeeded) },
  )
  expect(response).toMatchObject({ result: { isError: true } })
  expect(outcomes).toEqual([false])
})

function createDeps(scopes: readonly CliScope[] = ['images:read', 'images:write']): {
  deps: McpRuntimeDeps
  getDoc: () => Y.Doc
} {
  let doc = new Y.Doc()
  const origin = canvasOrigin('user', 'mcp-test')
  insertCanvasNode(
    doc,
    {
      id: 't1',
      type: 'text',
      x: 0,
      y: 0,
      width: 300,
      height: 200,
      data: { text: '开场脚本', fontSize: 16, fill: '#fff' },
    },
    origin,
  )
  insertCanvasNode(
    doc,
    {
      id: 'v1',
      type: 'image',
      x: 400,
      y: 0,
      width: 360,
      height: 240,
      data: { meta: { nodeKind: 'video', nodeVideoMode: 'first', nodePrompt: '推镜头' } },
    },
    origin,
  )
  connectCanvasNodes(doc, { source: 't1', target: 'v1' }, origin)

  const deps: McpRuntimeDeps = {
    serverVersion: '0.4.0-test',
    userId: 'user-1',
    scopes: new Set(scopes),
    listModels: async () => ({
      image: [{ id: 'gpt-image-2.5-flare', costTier: 'draft' }],
      video: [{ id: 'sora-2' }],
    }),
    listProjects: async () => [{ id: PROJECT_ID, name: 'Demo' }],
    readCanvasDoc: async () => {
      const clone = new Y.Doc()
      Y.applyUpdate(clone, Y.encodeStateAsUpdate(doc))
      return clone
    },
    mutateCanvasDoc: async (_projectId, _call, mutate) => {
      mutate(doc, 'agent:mcp')
      return { commandId: 'cmd-1' }
    },
    listSkills: async () => [
      { name: 'storyboard-director', title: '分镜导演', description: '短剧分镜 SOP' },
    ],
    readSkillSop: async (skillName) =>
      skillName === 'storyboard-director'
        ? { found: true, text: '# 分镜导演 SOP' }
        : { found: false, text: '' },
  }

  return { deps, getDoc: () => doc }
}

describe('MCP JSON-RPC handler', () => {
  it('handles initialize, notifications/initialized, ping, tools/list, and resources', async () => {
    const { deps } = createDeps()

    const init = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize' }, deps)
    expect(Array.isArray(init) ? null : init?.result).toMatchObject({
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: { name: 'muvloom-mcp', version: '0.4.0-test' },
    })

    const notif = await handleMcpJsonRpc(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      deps,
    )
    expect(notif).toBeNull()

    const ping = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 2, method: 'ping' }, deps)
    expect(Array.isArray(ping) ? null : ping?.result).toEqual({})

    const tools = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, deps)
    expect(
      ((Array.isArray(tools) ? null : tools?.result) as { tools: unknown[] }).tools.length,
    ).toBe(6)

    const resources = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 4, method: 'resources/list' },
      deps,
    )
    expect(
      (
        (Array.isArray(resources) ? null : resources?.result) as {
          resources: Array<Record<string, unknown>>
        }
      ).resources,
    ).toEqual([
      {
        uri: 'muvloom://skills/storyboard-director',
        name: '分镜导演',
        description: '短剧分镜 SOP',
        mimeType: 'text/markdown',
      },
    ])

    const readRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'resources/read',
        params: { uri: 'muvloom://skills/storyboard-director' },
      },
      deps,
    )
    expect(
      ((Array.isArray(readRes) ? null : readRes?.result) as { contents: Array<{ text: string }> })
        .contents[0]?.text,
    ).toBe('# 分镜导演 SOP')

    const batch = await handleMcpJsonRpc(
      [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 'b1', method: 'ping' },
      ],
      deps,
    )
    expect(batch).toEqual([{ jsonrpc: '2.0', id: 'b1', result: {} }])

    // 批处理内单项异常应被隔离为带原始 id 的安全错误，不影响其余请求继续执行
    const failingDeps: McpRuntimeDeps = {
      ...deps,
      readCanvasDoc: async () => {
        throw new Error('db connection dropped')
      },
    }
    const partialBatch = await handleMcpJsonRpc(
      [
        { jsonrpc: '2.0', id: 'ok-1', method: 'ping' },
        {
          jsonrpc: '2.0',
          id: 'fail-2',
          method: 'tools/call',
          params: { name: 'read_canvas', arguments: { projectId: PROJECT_ID } },
        },
        { jsonrpc: '2.0', id: 'ok-3', method: 'ping' },
      ],
      failingDeps,
    )
    expect(partialBatch).toEqual([
      { jsonrpc: '2.0', id: 'ok-1', result: {} },
      { jsonrpc: '2.0', id: 'fail-2', error: { code: -32603, message: 'Internal error' } },
      { jsonrpc: '2.0', id: 'ok-3', result: {} },
    ])
  })

  it('audits wiring, exports sanitized template, and atomically instantiates template into canvas', async () => {
    const { deps, getDoc } = createDeps()

    const audit = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'audit_canvas_wiring', arguments: { projectId: PROJECT_ID } },
      },
      deps,
    )
    const auditPayload = JSON.parse(
      ((Array.isArray(audit) ? null : audit?.result) as { content: Array<{ text: string }> })
        .content[0]!.text,
    )
    expect(auditPayload.ok).toBe(false)
    expect(auditPayload.issues).toEqual([
      { code: 'missing_first_frame', severity: 'error', nodeId: 'v1' },
    ])

    const exported = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'export_canvas_template',
          arguments: { projectId: PROJECT_ID, templateId: 't-demo', name: 'Demo Template' },
        },
      },
      deps,
    )
    const templatePkg = JSON.parse(
      ((Array.isArray(exported) ? null : exported?.result) as { content: Array<{ text: string }> })
        .content[0]!.text,
    )
    expect(templatePkg.nodes).toHaveLength(2)

    const inst = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'instantiate_canvas_template',
          arguments: {
            projectId: PROJECT_ID,
            template: templatePkg,
            offset: { x: 600, y: 0 },
          },
        },
      },
      deps,
    )
    const instPayload = JSON.parse(
      ((Array.isArray(inst) ? null : inst?.result) as { content: Array<{ text: string }> })
        .content[0]!.text,
    )
    expect(instPayload.saved).toBe(true)
    expect(instPayload.nodeIds).toHaveLength(2)
    expect(readCanvasDocument(getDoc()).nodes).toHaveLength(4)
  })

  it('enforces CLI scopes and rejects unauthorized writes or malformed requests', async () => {
    const { deps } = createDeps(['images:read'])

    const forbidden = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'instantiate_canvas_template',
          arguments: { projectId: PROJECT_ID, template: {} },
        },
      },
      deps,
    )
    expect(Array.isArray(forbidden) ? null : forbidden?.error).toEqual({
      code: -32003,
      message: 'missing_scope:images:write',
    })

    const invalid = await handleMcpJsonRpc({ method: 'ping' }, deps)
    expect(Array.isArray(invalid) ? null : invalid?.error?.code).toBe(-32600)

    const badNodeIds = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: 'audit_canvas_wiring',
          arguments: { projectId: PROJECT_ID, nodeIds: 'n1' },
        },
      },
      deps,
    )
    expect(Array.isArray(badNodeIds) ? null : badNodeIds?.error?.code).toBe(-32602)

    const badOffset = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: {
          name: 'instantiate_canvas_template',
          arguments: { projectId: PROJECT_ID, template: {}, offset: { x: 100 } },
        },
      },
      createDeps(['images:read', 'images:write']).deps,
    )
    expect(Array.isArray(badOffset) ? null : badOffset?.error?.code).toBe(-32602)

    const unknownTool = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'nonexistent', arguments: {} },
      },
      deps,
    )
    expect(Array.isArray(unknownTool) ? null : unknownTool?.error?.code).toBe(-32601)
  })

  it('lists models and projects, reads a canvas snapshot, and rejects missing scopes or bad params', async () => {
    const { deps } = createDeps()
    let seenLimit: number | undefined
    const tracking: McpRuntimeDeps = {
      ...deps,
      listProjects: async (limit) => {
        seenLimit = limit
        return [{ id: PROJECT_ID, name: 'Demo' }]
      },
    }

    const models = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'list_models', arguments: {} },
      },
      tracking,
    )
    expect(
      JSON.parse(
        ((Array.isArray(models) ? null : models?.result) as { content: Array<{ text: string }> })
          .content[0]!.text,
      ),
    ).toEqual({
      image: [{ id: 'gpt-image-2.5-flare', costTier: 'draft' }],
      video: [{ id: 'sora-2' }],
    })

    const projects = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'list_projects', arguments: { limit: 7 } },
      },
      tracking,
    )
    expect(seenLimit).toBe(7)
    expect(
      JSON.parse(
        (
          (Array.isArray(projects) ? null : projects?.result) as {
            content: Array<{ text: string }>
          }
        ).content[0]!.text,
      ),
    ).toEqual({ projects: [{ id: PROJECT_ID, name: 'Demo' }] })

    const clamped = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'list_projects', arguments: { limit: 999 } },
      },
      tracking,
    )
    expect(seenLimit).toBe(50)
    expect(Array.isArray(clamped) ? null : clamped?.error).toBeUndefined()

    const canvas = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 33,
        method: 'tools/call',
        params: { name: 'read_canvas', arguments: { projectId: PROJECT_ID } },
      },
      tracking,
    )
    const snapshot = JSON.parse(
      ((Array.isArray(canvas) ? null : canvas?.result) as { content: Array<{ text: string }> })
        .content[0]!.text,
    )
    expect(snapshot.projectId).toBe(PROJECT_ID)
    expect(snapshot.nodes.map((node: { id: string }) => node.id).sort()).toEqual(['t1', 'v1'])
    expect(snapshot.edges).toEqual([expect.objectContaining({ source: 't1', target: 'v1' })])

    const badProject = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 34,
        method: 'tools/call',
        params: { name: 'read_canvas', arguments: { projectId: 'not-a-uuid' } },
      },
      tracking,
    )
    expect(Array.isArray(badProject) ? null : badProject?.error).toEqual({
      code: -32602,
      message: 'projectId must be a valid UUID',
    })

    const { deps: readOnly } = createDeps([])
    for (const name of ['list_models', 'list_projects', 'read_canvas'] as const) {
      const denied = await handleMcpJsonRpc(
        {
          jsonrpc: '2.0',
          id: 35,
          method: 'tools/call',
          params: {
            name,
            arguments: name === 'read_canvas' ? { projectId: PROJECT_ID } : {},
          },
        },
        readOnly,
      )
      expect(Array.isArray(denied) ? null : denied?.error).toEqual({
        code: -32003,
        message: 'missing_scope:images:read',
      })
    }
  })

  it('maps known domain errors and hides unknown exceptions behind Internal error', async () => {
    const { deps } = createDeps()
    const seen: unknown[] = []
    const mapped: McpRuntimeDeps = {
      ...deps,
      readCanvasDoc: async () => {
        throw new Error('project_not_found')
      },
      mapError: (error) =>
        error instanceof Error && error.message === 'project_not_found'
          ? { code: -32004, message: error.message }
          : null,
      onError: (error) => {
        seen.push(error)
      },
    }
    const known = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: { name: 'read_canvas', arguments: { projectId: PROJECT_ID } },
      },
      mapped,
    )
    expect(Array.isArray(known) ? null : known?.error).toEqual({
      code: -32004,
      message: 'project_not_found',
    })
    expect(seen).toEqual([])

    const unknown: McpRuntimeDeps = {
      ...mapped,
      readCanvasDoc: async () => {
        throw new Error('secret database dsn')
      },
    }
    const hidden = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: { name: 'read_canvas', arguments: { projectId: PROJECT_ID } },
      },
      unknown,
    )
    expect(Array.isArray(hidden) ? null : hidden?.error).toEqual({
      code: -32603,
      message: 'Internal error',
    })
    expect(seen).toHaveLength(1)
  })
})

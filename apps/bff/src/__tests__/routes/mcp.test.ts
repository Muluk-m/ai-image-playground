import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { resetTestDatabase } from '@image-playground/db/testing'
import { canvasOrigin, insertCanvasNode } from '@image-playground/shared'
import { sql } from 'drizzle-orm'
import * as Y from 'yjs'

const TEST_DB = await resetTestDatabase('bff_mcp_routes')

process.env.PORT = '0'
process.env.DATABASE_URL = TEST_DB
process.env.OPERATOR_CONFIG_FILE = resolve(import.meta.dir, '../mcp-operator-config.json')
process.env.CLIENT_IP_SOURCE = 'cf-connecting-ip'
process.env.CORS_ALLOWED_ORIGINS = 'https://studio.test'

const { app } = await import('../../app')
const { config } = await import('../../config')
const { close: closeDb, db, schema } = await import('../../db/client')
const { hashCliSecret } = await import('../../lib/cli/auth')
const { accessCanvasDocument } = await import('../../lib/canvasSyncStore')

const MCP_MAX_BODY_BYTES = 512 * 1024
const USER_ID = 'mcp-owner'

beforeEach(async () => {
  await db.execute(
    sql`TRUNCATE cli_jobs, cli_reference_media, cli_retired_refresh_tokens, cli_connections, device_authorizations, generation_images, generation_records, generation_commands, tasks, media_objects, user_sessions, operator_audits, canvas_updates, canvas_documents, canvas_projects, agent_conversations, users CASCADE`,
  )
})

afterAll(async () => {
  await closeDb()
})

async function call(
  path: string,
  options: {
    body?: BodyInit | null
    headers?: Record<string, string>
    json?: unknown
  } = {},
) {
  const ip = `198.51.100.${Math.floor(Math.random() * 250) + 1}`
  const headers: Record<string, string> = {
    'cf-connecting-ip': ip,
    origin: 'https://studio.test',
    ...options.headers,
  }
  let body = options.body
  if (options.json !== undefined) {
    headers['content-type'] = headers['content-type'] ?? 'application/json'
    body = JSON.stringify(options.json)
  }
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers,
      body,
      ...(body instanceof ReadableStream ? { duplex: 'half' as const } : {}),
    }),
  )
  const text = await res.text()
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: text ? JSON.parse(text) : null,
  }
}

async function seedCli(scopes = 'images:read images:write media:read media:write') {
  const now = Date.now()
  await db.insert(schema.users).values({
    id: USER_ID,
    username: USER_ID,
    password_hash: 'x',
    status: 'active',
    created_at: now,
    updated_at: now,
  })
  const accessToken = `mcp-access-${crypto.randomUUID()}`
  await db.insert(schema.cli_connections).values({
    id: crypto.randomUUID(),
    user_id: USER_ID,
    client_id: 'muvloom-cli',
    scopes,
    access_token_hash: hashCliSecret(accessToken),
    access_expires_at: now + 60 * 60 * 1000,
    refresh_token_hash: hashCliSecret(`mcp-refresh-${crypto.randomUUID()}`),
    refresh_expires_at: now + 24 * 60 * 60 * 1000,
    created_at: now,
  })
  return accessToken
}

async function seedCanvasProject() {
  const conversationId = crypto.randomUUID()
  const projectId = crypto.randomUUID()
  const now = Date.now()
  await db.insert(schema.agent_conversations).values({
    id: conversationId,
    user_id: USER_ID,
    title: 'MCP',
    created_at: now,
    updated_at: now,
  })
  await db.insert(schema.canvas_projects).values({
    id: projectId,
    user_id: USER_ID,
    conversation_id: conversationId,
    name: 'MCP canvas',
    document: { version: 1, elements: [] },
    revision: 1,
    receipts: [],
    element_count: 0,
    created_at: now,
    updated_at: now,
  })
  await accessCanvasDocument(USER_ID, projectId, async (current) => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(current))
    const vector = Y.encodeStateVector(doc)
    insertCanvasNode(
      doc,
      {
        id: 'note',
        type: 'text',
        x: 0,
        y: 0,
        width: 200,
        height: 80,
        data: { text: 'mcp', fontSize: 16, fill: '#fff' },
      },
      canvasOrigin('user', 'mcp-route'),
    )
    const update = Y.encodeStateAsUpdate(doc, vector)
    doc.destroy()
    return update
  })
  return projectId
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` }
}

function oversizedStream(totalBytes: number) {
  let sent = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close()
        return
      }
      const size = Math.min(64 * 1024, totalBytes - sent)
      controller.enqueue(new Uint8Array(size).fill(0x61))
      sent += size
    },
  })
}

describe('POST /api/mcp', () => {
  it('rejects missing or invalid CLI bearer tokens and the capability gate', async () => {
    const unauthenticated = await call('/api/mcp', {
      json: { jsonrpc: '2.0', id: 1, method: 'ping' },
    })
    expect(unauthenticated.status).toBe(401)
    expect(unauthenticated.json).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHENTICATED' },
    })

    const invalid = await call('/api/mcp', {
      headers: bearer('not-a-real-token'),
      json: { jsonrpc: '2.0', id: 1, method: 'ping' },
    })
    expect(invalid.status).toBe(401)
    expect(invalid.json).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })

    const token = await seedCli()
    Object.assign(config.operator.capabilities, { 'cli:api': false })
    try {
      const gated = await call('/api/mcp', {
        headers: bearer(token),
        json: { jsonrpc: '2.0', id: 1, method: 'ping' },
      })
      expect(gated.status).toBe(404)
      expect(gated.json).toMatchObject({
        ok: false,
        error: { code: 'CAPABILITY_UNAVAILABLE' },
      })
    } finally {
      Object.assign(config.operator.capabilities, { 'cli:api': true })
    }
  })

  it('returns HTTP 413 when Content-Length or a chunked body exceeds 512 KiB', async () => {
    const token = await seedCli()
    const declared = await call('/api/mcp', {
      headers: {
        ...bearer(token),
        'content-type': 'application/json',
        'content-length': String(MCP_MAX_BODY_BYTES + 1),
      },
      body: '{}',
    })
    expect(declared.status).toBe(413)
    expect(declared.json).toMatchObject({
      jsonrpc: '2.0',
      error: { message: 'Request body too large' },
    })

    const chunked = await call('/api/mcp', {
      headers: {
        ...bearer(token),
        'content-type': 'application/json',
      },
      body: oversizedStream(MCP_MAX_BODY_BYTES + 1),
    })
    expect(chunked.status).toBe(413)
    expect(chunked.json).toMatchObject({
      jsonrpc: '2.0',
      error: { message: 'Request body too large' },
    })
  })

  it('returns HTTP 400 and JSON-RPC -32700 for illegal JSON, and -32600 for JSON null', async () => {
    const token = await seedCli()
    const invalid = await call('/api/mcp', {
      headers: { ...bearer(token), 'content-type': 'application/json' },
      body: '{',
    })
    expect(invalid.status).toBe(400)
    expect(invalid.json).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    })

    const nil = await call('/api/mcp', {
      headers: { ...bearer(token), 'content-type': 'application/json' },
      body: 'null',
    })
    expect(nil.status).toBe(200)
    expect(nil.json).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    })
  })

  it('returns HTTP 202 for notifications/initialized and maps CanvasSyncError to -32004', async () => {
    const token = await seedCli()
    const initialized = await call('/api/mcp', {
      headers: bearer(token),
      json: { jsonrpc: '2.0', method: 'notifications/initialized' },
    })
    expect(initialized.status).toBe(202)
    expect(initialized.text).toBe('')

    const missing = await call('/api/mcp', {
      headers: bearer(token),
      json: {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'read_canvas',
          arguments: { projectId: '11111111-1111-4111-8111-111111111111' },
        },
      },
    })
    expect(missing.status).toBe(200)
    expect(missing.json).toEqual({
      jsonrpc: '2.0',
      id: 9,
      error: { code: -32004, message: 'project_not_found' },
    })

    const projectId = await seedCanvasProject()
    const snapshot = await call('/api/mcp', {
      headers: bearer(token),
      json: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'read_canvas', arguments: { projectId } },
      },
    })
    expect(snapshot.status).toBe(200)
    const payload = JSON.parse(snapshot.json.result.content[0].text)
    expect(payload.projectId).toBe(projectId)
    expect(payload.nodes).toEqual([expect.objectContaining({ id: 'note' })])
  })
})

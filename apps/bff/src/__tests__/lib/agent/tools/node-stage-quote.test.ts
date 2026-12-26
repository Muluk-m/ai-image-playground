import { afterAll, beforeAll, beforeEach, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { resetTestDatabase } from '@image-playground/db/testing'
import {
  canvasOrigin,
  connectCanvasNodes,
  insertCanvasNode,
  readCanvasDocument,
} from '@image-playground/shared'
import * as Y from 'yjs'

process.env.DATABASE_URL = await resetTestDatabase('agent_node_stage_quote')
process.env.OPERATOR_CONFIG_FILE = resolve(
  import.meta.dir,
  '../../../agent-node-canvas-operator-config.json',
)

const { db, schema, close } = await import('../../../../db/client')
const { accessCanvasDocument } = await import('../../../../lib/canvasSyncStore')
const { createAgentImageSource } = await import('../../../../modules/agent')
const { stageProposalInput } = await import(
  '../../../../modules/agent/tools/canvas/node-stage-quote'
)
const { _setChannelsForTesting } = await import('../../../../lib/channels')
type InternalChannel = import('../../../../lib/channels').InternalChannel

const FULL: InternalChannel = {
  id: 'video-grok-imagine-video',
  kind: 'openai-queue',
  label: 'grok-imagine-video',
  baseUrl: 'https://gateway.example/v1',
  auth: { type: 'bearer', secretRef: 'VIDEO_API_KEY', secret: 'k' },
  allowedPaths: ['videos/generations'],
  models: [
    {
      id: 'grok-imagine-video',
      label: 'grok-imagine-video',
      media: 'video',
      capabilities: ['generate', 'first_frame', 'last_frame'] as never,
    },
  ],
  defaults: { asyncTasks: true },
}

const userId = 'stage-quote-owner'
const origin = canvasOrigin('user', 'stage-quote')
const videoDraft = JSON.stringify({
  model: 'grok-imagine-video',
  duration: 5,
  resolution: '720p',
  aspectRatio: '16:9',
})

beforeEach(() => _setChannelsForTesting([FULL]))
beforeAll(async () => {
  await db.insert(schema.users).values({
    id: userId,
    username: userId,
    password_hash: 'unused',
    status: 'active',
    created_at: Date.now(),
    updated_at: Date.now(),
  })
})
afterAll(close)

async function fixture() {
  const conversationId = crypto.randomUUID()
  const projectId = crypto.randomUUID()
  const now = Date.now()
  await db.insert(schema.agent_conversations).values({
    id: conversationId,
    user_id: userId,
    title: '阶段报价',
    created_at: now,
    updated_at: now,
  })
  await db.insert(schema.canvas_projects).values({
    id: projectId,
    user_id: userId,
    conversation_id: conversationId,
    name: '阶段报价',
    document: { version: 1, elements: [] },
    revision: 1,
    receipts: [],
    element_count: 0,
    created_at: now,
    updated_at: now,
  })
  const context = {
    mode: 'image' as const,
    experience: 'canvas' as const,
    conversationId,
    turnId: 'turn',
    deviceId: 'device-test',
    userId,
    canvas: { selectedNodeIds: [], elements: [] },
    images: createAgentImageSource({ references: [], history: [], conversationId, userId }),
    params: {
      canvasImageModel: 'workbench-image',
      canvasImageCount: 1,
      video: {
        model: 'grok-imagine-video',
        durationSeconds: 5,
        resolution: '720p' as const,
        aspectRatio: '16:9' as const,
      },
    },
  }
  const write = async (mutate: (doc: Y.Doc) => void) => {
    await accessCanvasDocument(userId, projectId, async (current) => {
      const doc = new Y.Doc()
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(current))
      const vector = Y.encodeStateVector(doc)
      mutate(doc)
      const update = Y.encodeStateAsUpdate(doc, vector)
      doc.destroy()
      return update
    })
  }
  const graph = async () => {
    const doc = new Y.Doc()
    try {
      Y.applyUpdate(doc, await accessCanvasDocument(userId, projectId))
      return readCanvasDocument(doc)
    } finally {
      doc.destroy()
    }
  }
  return { context, write, graph, projectId }
}

function insertImage(doc: Y.Doc, id: string) {
  insertCanvasNode(
    doc,
    {
      id,
      type: 'image',
      x: 0,
      y: 0,
      width: 320,
      height: 240,
      data: { meta: { nodeKind: 'image', nodePrompt: `prompt ${id}` } },
    },
    origin,
  )
}

function insertVideo(doc: Y.Doc, id: string, videoMode: string) {
  insertCanvasNode(
    doc,
    {
      id,
      type: 'image',
      x: 400,
      y: 0,
      width: 360,
      height: 240,
      data: {
        meta: {
          nodeKind: 'video',
          nodePrompt: '推镜头',
          nodeVideoMode: videoMode,
          nodeVideoDraft: videoDraft,
        },
      },
    },
    origin,
  )
}

it('blocks a first-frame video quote when validateCanvasWiring reports a missing first frame', async () => {
  const { context, write, graph, projectId } = await fixture()
  await write((doc) => insertVideo(doc, 'video', 'first'))
  const snapshot = await graph()
  await expect(
    stageProposalInput(
      context,
      'quote-first',
      projectId,
      snapshot,
      snapshot.nodes.filter((node) => node.id === 'video'),
      '视频',
    ),
  ).rejects.toThrow('需要首帧图片')
})

it('blocks a frames-mode video quote when the last frame is missing', async () => {
  const { context, write, graph, projectId } = await fixture()
  await write((doc) => {
    insertImage(doc, 'first')
    insertVideo(doc, 'video', 'frames')
    connectCanvasNodes(doc, { source: 'first', target: 'video' }, origin)
  })
  const snapshot = await graph()
  await expect(
    stageProposalInput(
      context,
      'quote-frames',
      projectId,
      snapshot,
      snapshot.nodes.filter((node) => node.id === 'video'),
      '视频',
    ),
  ).rejects.toThrow('需要连接至少两张上游图片并指定尾帧')
})

it('quotes a first-frame video after the missing frame is wired', async () => {
  const { context, write, graph, projectId } = await fixture()
  await write((doc) => {
    insertImage(doc, 'first')
    insertVideo(doc, 'video', 'first')
    connectCanvasNodes(doc, { source: 'first', target: 'video' }, origin)
  })
  const snapshot = await graph()
  const quoted = await stageProposalInput(
    context,
    'quote-ok',
    projectId,
    snapshot,
    snapshot.nodes.filter((node) => node.id === 'video'),
    '视频',
  )
  expect(quoted.nodeIds).toEqual(['video'])
  expect(quoted.nodes).toEqual([
    expect.objectContaining({ nodeId: 'video', model: 'grok-imagine-video' }),
  ])
})

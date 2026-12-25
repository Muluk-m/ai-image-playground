import { describe, expect, it } from 'bun:test'
import * as Y from 'yjs'
import { validateCloudCanvas } from '../canvas-cloud'
import {
  canvasOrigin,
  connectCanvasNodes,
  insertCanvasNode,
  readCanvasDocument,
} from '../canvas-document'
import {
  CANVAS_TEMPLATE_VERSION,
  exportSanitizedCanvasTemplate,
  instantiateCanvasTemplate,
  parseCanvasTemplatePackage,
} from '../canvas-template'

const origin = canvasOrigin('user', 'template-test')

describe('canvas-template', () => {
  it('exports a sanitized template with anonymized IDs and stripped private media/metadata', () => {
    const doc = new Y.Doc()
    insertCanvasNode(
      doc,
      {
        id: 'agent_secretgen123_0',
        type: 'text',
        x: 100,
        y: 200,
        width: 300,
        height: 220,
        data: { name: '剧本', text: '雨夜霓虹侦探', fontSize: 16, fill: '#fff' },
      },
      origin,
    )
    insertCanvasNode(
      doc,
      {
        id: 'agent_secretgen123_1',
        type: 'image',
        x: 500,
        y: 200,
        width: 360,
        height: 240,
        data: {
          name: '首帧',
          fileId: 'local-secret-file',
          mediaId: '11111111-1111-4111-8111-111111111111',
          meta: {
            nodePrompt: '赛博朋克侦探特写',
            uploadDevice: 'macbook-private',
            uploadStartedAt: '123456',
            contentIdentity: 'sha256-private',
            bffRequestId: 'req-secret',
          },
        },
      },
      origin,
    )
    insertCanvasNode(
      doc,
      {
        id: 'vid1',
        type: 'image',
        x: 920,
        y: 200,
        width: 360,
        height: 240,
        data: {
          name: '镜头一',
          meta: {
            nodeKind: 'video',
            nodePrompt: '镜头缓缓推进',
            nodeVideoMode: 'first',
            videoFirstFrame: 'agent_secretgen123_1',
            videoLastFrame: 'outside-node-id',
            referenceOrder: JSON.stringify(['agent_secretgen123_1', 'outside-node-id']),
          },
        },
      },
      origin,
    )
    connectCanvasNodes(
      doc,
      { source: 'agent_secretgen123_0', target: 'agent_secretgen123_1' },
      origin,
    )
    connectCanvasNodes(doc, { source: 'agent_secretgen123_1', target: 'vid1' }, origin)

    const tpl = exportSanitizedCanvasTemplate(doc, {
      id: 'cyber-detective',
      name: '赛博侦探开场',
      slots: [
        { key: 'protagonist', label: '主角描述', nodeId: 'agent_secretgen123_0', field: 'text' },
        { key: 'shotPrompt', label: '镜头提示词', nodeId: 'vid1', field: 'prompt' },
      ],
    })

    expect(tpl.version).toBe(CANVAS_TEMPLATE_VERSION)
    expect(tpl.nodes.map((n) => n.id)).toEqual(['n1', 'n2', 'n3'])
    expect(tpl.edges).toEqual([
      { source: 'n1', target: 'n2' },
      { source: 'n2', target: 'n3' },
    ])
    expect(tpl.nodes[0]).toMatchObject({ x: 0, y: 0 })
    expect(tpl.nodes[1]).toMatchObject({ x: 400, y: 0 })
    // 私有字段、原任务 ID 与模板外引用全部剥离
    const serialized = JSON.stringify(tpl)
    expect(serialized).not.toContain('agent_secretgen123')
    expect(serialized).not.toContain('outside-node-id')
    expect(serialized).not.toContain('local-secret-file')
    expect(serialized).not.toContain('11111111-1111-4111-8111-111111111111')
    expect(serialized).not.toContain('macbook-private')
    expect(serialized).not.toContain('sha256-private')
    expect(serialized).not.toContain('req-secret')
    doc.destroy()
  })

  it('instantiates a remixable template with remapped IDs, frame references, slot overrides, and cloud validity', () => {
    const srcDoc = new Y.Doc()
    insertCanvasNode(
      srcDoc,
      {
        id: 't1',
        type: 'text',
        x: 0,
        y: 0,
        width: 300,
        height: 220,
        data: { text: '默认故事', fontSize: 16, fill: '#fff' },
      },
      origin,
    )
    insertCanvasNode(
      srcDoc,
      {
        id: 'img1',
        type: 'image',
        x: 400,
        y: 0,
        width: 360,
        height: 240,
        data: { meta: { nodePrompt: '默认首帧' } },
      },
      origin,
    )
    insertCanvasNode(
      srcDoc,
      {
        id: 'vid1',
        type: 'image',
        x: 800,
        y: 0,
        width: 360,
        height: 240,
        data: {
          meta: {
            nodeKind: 'video',
            nodePrompt: '默认镜头',
            nodeVideoMode: 'first',
            videoFirstFrame: 'img1',
            referenceOrder: JSON.stringify(['img1']),
          },
        },
      },
      origin,
    )
    connectCanvasNodes(srcDoc, { source: 't1', target: 'img1' }, origin)
    connectCanvasNodes(srcDoc, { source: 'img1', target: 'vid1' }, origin)

    const tpl = exportSanitizedCanvasTemplate(srcDoc, {
      id: 'remix-demo',
      name: 'Remix 模板',
      slots: [
        { key: 'story', label: '故事', nodeId: 't1', field: 'text' },
        { key: 'shot', label: '镜头', nodeId: 'vid1', field: 'prompt' },
      ],
    })

    const targetDoc = new Y.Doc()
    const result = instantiateCanvasTemplate(targetDoc, tpl, {
      origin,
      offset: { x: 120, y: 80 },
      slotValues: { story: '古风悬疑短剧', shot: '推镜头进入古宅' },
      createId: (oldId) => `new-${oldId}`,
    })

    expect(result.nodeIds).toEqual(['new-n1', 'new-n2', 'new-n3'])
    const snapshot = readCanvasDocument(targetDoc)
    expect(snapshot.edges.map((e) => [e.source, e.target])).toEqual([
      ['new-n1', 'new-n2'],
      ['new-n2', 'new-n3'],
    ])

    const textNode = snapshot.nodes.find((n) => n.id === 'new-n1')
    expect(textNode?.type).toBe('text')
    if (textNode?.type === 'text') {
      expect(textNode.data.text).toBe('古风悬疑短剧')
      expect(textNode.x).toBe(120)
      expect(textNode.y).toBe(80)
    }

    const videoNode = snapshot.nodes.find((n) => n.id === 'new-n3')
    expect(videoNode?.type).toBe('image')
    if (videoNode?.type === 'image') {
      expect(videoNode.data.meta?.nodeKind).toBe('video')
      expect(videoNode.data.meta?.nodePrompt).toBe('推镜头进入古宅')
      expect(videoNode.data.meta?.videoFirstFrame).toBe('new-n2')
      expect(videoNode.data.meta?.referenceOrder).toBe(JSON.stringify(['new-n2']))
    }
    expect(() => validateCloudCanvas(targetDoc, { version: 1, elements: [] })).not.toThrow()

    srcDoc.destroy()
    targetDoc.destroy()
  })

  it('rejects malformed templates, embedded data URLs, and ID collisions', () => {
    expect(() => parseCanvasTemplatePackage(null)).toThrow('invalid_template_package')
    expect(() => parseCanvasTemplatePackage({ version: 2 })).toThrow('unsupported_template_version')
    expect(() =>
      parseCanvasTemplatePackage({
        version: 1,
        id: 'bad',
        name: 'Bad',
        nodes: [{ id: 'n1', type: 'text', x: 0, y: 0, width: 100, height: 100 }],
        edges: [{ source: 'n1', target: 'missing' }],
      }),
    ).toThrow('invalid_template_edge_ref')
    expect(() =>
      parseCanvasTemplatePackage({
        version: 1,
        id: 'bad-img',
        name: 'Bad',
        nodes: [
          {
            id: 'n1',
            type: 'text',
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            text: 'data:image/png;base64,abc',
          },
        ],
        edges: [],
      }),
    ).toThrow('invalid_template_embedded_image')

    const doc = new Y.Doc()
    insertCanvasNode(
      doc,
      {
        id: 'existing',
        type: 'text',
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        data: { text: 'old', fontSize: 16, fill: '#fff' },
      },
      origin,
    )
    const validTpl = parseCanvasTemplatePackage({
      version: 1,
      id: 'ok',
      name: 'Ok',
      slots: [],
      nodes: [{ id: 'n1', type: 'text', x: 0, y: 0, width: 100, height: 100, text: 'hi' }],
      edges: [],
    })
    expect(() =>
      instantiateCanvasTemplate(doc, validTpl, {
        origin,
        createId: () => 'existing',
      }),
    ).toThrow('template_id_collision')
    doc.destroy()
  })

  it('handles prototype slot keys safely, validates slot fields, and preserves video-to-timeline edges', () => {
    const doc = new Y.Doc()
    insertCanvasNode(
      doc,
      {
        id: 'vid',
        type: 'image',
        x: -6_000_000,
        y: 0,
        width: 360,
        height: 240,
        data: { meta: { nodeKind: 'video', nodePrompt: '开场' } },
      },
      origin,
    )
    insertCanvasNode(
      doc,
      {
        id: 'tl',
        type: 'timeline',
        x: 6_000_000,
        y: 0,
        width: 560,
        height: 240,
        data: { clips: [] },
      },
      origin,
    )
    connectCanvasNodes(doc, { source: 'vid', target: 'tl' }, origin)

    const tpl = exportSanitizedCanvasTemplate(doc, {
      id: 'proto-and-tl',
      name: '时间线模板',
      slots: [
        { key: 'toString', label: '提示词', nodeId: 'vid', field: 'prompt', defaultValue: '默认' },
      ],
    })

    const targetDoc = new Y.Doc()
    const res = instantiateCanvasTemplate(targetDoc, tpl, {
      origin,
      slotValues: {},
      createId: (oldId) => `r-${oldId}`,
    })
    expect(res.nodeIds).toEqual(['r-n1', 'r-n2'])
    const snap = readCanvasDocument(targetDoc)
    expect(snap.edges.map((e) => [e.source, e.target])).toEqual([['r-n1', 'r-n2']])
    expect(() => validateCloudCanvas(targetDoc, { version: 1, elements: [] })).not.toThrow()

    expect(() =>
      parseCanvasTemplatePackage({
        version: 1,
        id: 'bad-slot-field',
        name: 'Bad',
        nodes: [{ id: 'n1', type: 'image', x: 0, y: 0, width: 100, height: 100 }],
        edges: [],
        slots: [{ key: 'k', label: 'l', nodeId: 'n1', field: 'text' }],
      }),
    ).toThrow('invalid_template_slot_field')

    doc.destroy()
    targetDoc.destroy()
  })
})

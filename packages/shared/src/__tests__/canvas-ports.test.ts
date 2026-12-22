import { describe, expect, it } from 'bun:test'
import type { CanvasNode } from '../canvas-document'
import {
  CANVAS_CONNECTION_WHITELIST,
  getCanvasNodeInputPorts,
  validateCanvasWiring,
} from '../canvas-ports'
import { canvasNodeRegistry } from '../canvas-registry'

function imageNode(id: string, meta?: Record<string, string>): CanvasNode {
  return {
    id,
    type: 'image',
    x: 0,
    y: 0,
    width: 360,
    height: 240,
    z: 1,
    data: { meta },
  }
}

function textNode(id: string, text = 'hello'): CanvasNode {
  return {
    id,
    type: 'text',
    x: 0,
    y: 0,
    width: 300,
    height: 220,
    z: 1,
    data: { text, fontSize: 16, fill: '#fff' },
  }
}

describe('canvas-ports', () => {
  it('stays in sync with canvasNodeRegistry inputs', () => {
    expect(CANVAS_CONNECTION_WHITELIST.text).toEqual(canvasNodeRegistry.text.inputs)
    expect(CANVAS_CONNECTION_WHITELIST.image).toEqual(canvasNodeRegistry.image.inputs)
    expect(CANVAS_CONNECTION_WHITELIST.video).toEqual(canvasNodeRegistry.video.inputs)
    expect(CANVAS_CONNECTION_WHITELIST.storyboard).toEqual(canvasNodeRegistry.storyboard.inputs)
    expect(CANVAS_CONNECTION_WHITELIST.timeline).toEqual(canvasNodeRegistry.timeline.inputs)
  })

  it('exposes mode-specific input ports for video nodes', () => {
    expect(getCanvasNodeInputPorts('video', 'text').map((p) => p.id)).toEqual(['prompt'])
    expect(getCanvasNodeInputPorts('video', 'first').map((p) => p.id)).toEqual([
      'first_frame',
      'prompt',
    ])
    expect(getCanvasNodeInputPorts('video', 'frames').map((p) => p.id)).toEqual([
      'first_frame',
      'last_frame',
      'prompt',
    ])
    expect(getCanvasNodeInputPorts('video', 'reference').map((p) => p.id)).toEqual([
      'ref_image',
      'prompt',
    ])
  })

  it('flags missing first/last frames and reference images for video nodes', () => {
    const vFirst = imageNode('v1', { nodeKind: 'video', nodeVideoMode: 'first' })
    const vFrames = imageNode('v2', { nodeKind: 'video', nodeVideoMode: 'frames' })
    const vRef = imageNode('v3', { nodeKind: 'video', nodeVideoMode: 'reference' })
    const img1 = imageNode('i1')

    const issues = validateCanvasWiring(
      {
        nodes: [vFirst, vFrames, vRef, img1],
        edges: [{ id: 'e1', source: 'i1', target: 'v2' }],
      },
      ['v1', 'v2', 'v3'],
    )

    expect(issues).toEqual([
      { code: 'missing_first_frame', severity: 'error', nodeId: 'v1' },
      { code: 'missing_last_frame', severity: 'error', nodeId: 'v2' },
      { code: 'missing_reference_image', severity: 'warning', nodeId: 'v3' },
    ])
  })

  it('ignores asset nodes when checking required first/last frames', () => {
    const vFirst = imageNode('v1', { nodeKind: 'video', nodeVideoMode: 'first' })
    const asset = imageNode('a1', { nodeKind: 'asset' })
    const issues = validateCanvasWiring(
      {
        nodes: [vFirst, asset],
        edges: [{ id: 'e1', source: 'a1', target: 'v1' }],
      },
      ['v1'],
    )
    expect(issues).toEqual([{ code: 'missing_first_frame', severity: 'error', nodeId: 'v1' }])
  })

  it('rejects disconnected explicit frame slots and duplicate first/last frame ids', () => {
    const img1 = imageNode('i1')
    const img2 = imageNode('i2')
    const disconnectedSlot = imageNode('v1', {
      nodeKind: 'video',
      nodeVideoMode: 'first',
      videoFirstFrame: 'removed-node',
    })
    const duplicateFrames = imageNode('v2', {
      nodeKind: 'video',
      nodeVideoMode: 'frames',
      videoFirstFrame: 'i1',
      videoLastFrame: 'i1',
    })
    const resolvedDefault = imageNode('v3', { nodeKind: 'video' })

    const issues = validateCanvasWiring(
      {
        nodes: [img1, img2, disconnectedSlot, duplicateFrames, resolvedDefault],
        edges: [
          { id: 'e1', source: 'i1', target: 'v1' },
          { id: 'e2', source: 'i1', target: 'v2' },
          { id: 'e3', source: 'i2', target: 'v2' },
        ],
      },
      ['v1', 'v2', 'v3'],
      { v3: 'first' },
    )

    expect(issues).toEqual([
      { code: 'missing_first_frame', severity: 'error', nodeId: 'v1' },
      { code: 'missing_last_frame', severity: 'error', nodeId: 'v2' },
      { code: 'missing_first_frame', severity: 'error', nodeId: 'v3' },
    ])
  })

  it('respects meta.referenceOrder when auto-selecting the first frame', () => {
    const imgA = imageNode('a')
    const imgB = imageNode('b')
    const vFrames = imageNode('v1', {
      nodeKind: 'video',
      nodeVideoMode: 'frames',
      referenceOrder: JSON.stringify(['a', 'b']),
      videoLastFrame: 'b',
    })

    const issues = validateCanvasWiring(
      {
        nodes: [imgA, imgB, vFrames],
        edges: [
          { id: 'e1', source: 'b', target: 'v1' },
          { id: 'e2', source: 'a', target: 'v1' },
        ],
      },
      ['v1'],
    )
    expect(issues).toEqual([])
  })

  it('warns on aspect ratio mismatch across video nodes in the same scope', () => {
    const v1 = imageNode('v1', {
      nodeKind: 'video',
      nodeVideoMode: 'text',
      nodeVideoDraft: JSON.stringify({
        model: 'sora',
        duration: 5,
        resolution: '720p',
        aspectRatio: '16:9',
      }),
    })
    const v2 = imageNode('v2', {
      nodeKind: 'video',
      nodeVideoMode: 'text',
      nodeVideoDraft: JSON.stringify({
        model: 'sora',
        duration: 5,
        resolution: '720p',
        aspectRatio: '9:16',
      }),
    })

    const issues = validateCanvasWiring({ nodes: [v1, v2], edges: [] }, ['v1', 'v2'])
    expect(issues).toEqual([
      {
        code: 'aspect_ratio_mismatch',
        severity: 'warning',
        nodeId: 'v2',
        detail: '9:16 vs 16:9',
      },
    ])
  })

  it('flags invalid edges against connection whitelist', () => {
    const t = textNode('t1')
    const timeline: CanvasNode = {
      id: 'tl1',
      type: 'timeline',
      x: 0,
      y: 0,
      width: 560,
      height: 240,
      z: 1,
      data: { clips: [] },
    }
    const issues = validateCanvasWiring(
      {
        nodes: [t, timeline],
        edges: [{ id: 'e-bad', source: 't1', target: 'tl1' }],
      },
      ['tl1'],
    )
    expect(issues).toEqual([
      {
        code: 'invalid_edge',
        severity: 'error',
        nodeId: 'tl1',
        edgeId: 'e-bad',
        detail: 'text -> timeline',
      },
    ])
  })
})

import type { CanvasNode, CanvasSnapshot } from './canvas-document'
import {
  type CanvasNodeType,
  canvasConnectionAllowed,
  canvasNodeKind,
  canvasNodeRegistry,
} from './canvas-registry'
import { orderStageReferences } from './stage-execution'
import type { VideoNodeMode } from './video-presets'

export type CanvasPortChannel = 'text' | 'image' | 'video'

export interface CanvasPortSpec {
  readonly id: string
  readonly channel: CanvasPortChannel
  readonly multiple?: boolean
  readonly required?: boolean
}

/** 节点类型间的有向连接白名单（target -> allowed sources），直接派生自 `canvasNodeRegistry`。 */
export const CANVAS_CONNECTION_WHITELIST: Readonly<
  Record<CanvasNodeType, readonly CanvasNodeType[]>
> = {
  text: canvasNodeRegistry.text.inputs,
  image: canvasNodeRegistry.image.inputs,
  video: canvasNodeRegistry.video.inputs,
  storyboard: canvasNodeRegistry.storyboard.inputs,
  timeline: canvasNodeRegistry.timeline.inputs,
}

/**
 * 按节点语义类型与视频输入模式返回输入端口契约。
 * 前端连线、BFF 节点校验与 Agent 建图共用这份定义。
 */
export function getCanvasNodeInputPorts(
  kind: CanvasNodeType,
  videoMode?: VideoNodeMode,
): readonly CanvasPortSpec[] {
  switch (kind) {
    case 'text':
      return [
        { id: 'prompt', channel: 'text', multiple: true },
        { id: 'ref_image', channel: 'image', multiple: true },
      ]
    case 'image':
      return [
        { id: 'prompt', channel: 'text', multiple: true },
        { id: 'ref_image', channel: 'image', multiple: true },
      ]
    case 'storyboard':
      return [
        { id: 'prompt', channel: 'text', multiple: true },
        { id: 'ref_image', channel: 'image', multiple: true },
      ]
    case 'timeline':
      return [{ id: 'clip', channel: 'video', multiple: true }]
    case 'video':
      if (videoMode === 'first') {
        return [
          { id: 'first_frame', channel: 'image', required: true },
          { id: 'prompt', channel: 'text', multiple: true },
        ]
      }
      if (videoMode === 'frames') {
        return [
          { id: 'first_frame', channel: 'image', required: true },
          { id: 'last_frame', channel: 'image', required: true },
          { id: 'prompt', channel: 'text', multiple: true },
        ]
      }
      if (videoMode === 'reference') {
        return [
          { id: 'ref_image', channel: 'image', multiple: true, required: true },
          { id: 'prompt', channel: 'text', multiple: true },
        ]
      }
      return [{ id: 'prompt', channel: 'text', multiple: true }]
  }
}

export type CanvasWiringIssueCode =
  | 'invalid_edge'
  | 'missing_first_frame'
  | 'missing_last_frame'
  | 'missing_reference_image'
  | 'aspect_ratio_mismatch'

export interface CanvasWiringIssue {
  readonly code: CanvasWiringIssueCode
  readonly severity: 'error' | 'warning'
  readonly nodeId: string
  readonly edgeId?: string
  readonly detail?: string
}

function parseAspectRatioFromMeta(
  meta: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (!meta?.nodeVideoDraft) return undefined
  try {
    const parsed = JSON.parse(meta.nodeVideoDraft) as { aspectRatio?: unknown }
    return typeof parsed?.aspectRatio === 'string' && parsed.aspectRatio.trim()
      ? parsed.aspectRatio.trim()
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 静态巡检一组目标节点的连线与端口契约（不触发任何模型调用或计费）。
 * `resolvedVideoModes` 允许调用方传入已按模型与旧版 `role:*` 推导出的实际执行模式。
 */
export function validateCanvasWiring(
  snapshot: Pick<CanvasSnapshot, 'nodes' | 'edges'>,
  targetNodeIds?: readonly string[],
  resolvedVideoModes?: Readonly<Record<string, VideoNodeMode>>,
): CanvasWiringIssue[] {
  const nodesById = new Map(snapshot.nodes.map((node) => [node.id, node]))
  const scope = targetNodeIds ? new Set(targetNodeIds) : new Set(snapshot.nodes.map((n) => n.id))
  const issues: CanvasWiringIssue[] = []
  const incomingByTarget = new Map<string, CanvasNode[]>()

  for (const edge of snapshot.edges) {
    if (!scope.has(edge.target)) continue
    const source = nodesById.get(edge.source)
    const target = nodesById.get(edge.target)
    if (!source || !target) continue
    if (!canvasConnectionAllowed(source, target)) {
      issues.push({
        code: 'invalid_edge',
        severity: 'error',
        nodeId: target.id,
        edgeId: edge.id,
        detail: `${canvasNodeKind(source)} -> ${canvasNodeKind(target)}`,
      })
      continue
    }
    const list = incomingByTarget.get(target.id) ?? []
    list.push(source)
    incomingByTarget.set(target.id, list)
  }

  const videoRatios: { nodeId: string; ratio: string }[] = []

  for (const node of snapshot.nodes) {
    if (!scope.has(node.id)) continue
    if (canvasNodeKind(node) !== 'video') continue
    if (node.type !== 'image' && node.type !== 'video') continue
    const meta = node.data.meta ?? {}
    const incoming = incomingByTarget.get(node.id) ?? []
    const incomingImages = incoming.filter((src) => canvasNodeKind(src) === 'image')
    const incomingFrameImages = orderStageReferences(
      incomingImages.filter((src) => src.type === 'image' && src.data.meta?.nodeKind !== 'asset'),
      meta.referenceOrder,
    )
    const legacyFirst = incomingFrameImages.find((img) => meta[`role:${img.id}`] === 'first')?.id
    const legacyLast = incomingFrameImages.find((img) => meta[`role:${img.id}`] === 'last')?.id
    const mode =
      resolvedVideoModes?.[node.id] ??
      (meta.nodeVideoMode as VideoNodeMode | undefined) ??
      (legacyLast ? 'frames' : legacyFirst ? 'first' : undefined)

    // 与 selectStageVideoReferences 对齐：显式指定槽位必须命中上游非 asset 图片且不自动回退；首尾帧不能指向同一张图。
    const explicitFirstId = meta.videoFirstFrame
    const explicitLastId = meta.videoLastFrame
    const firstImg =
      explicitFirstId !== undefined
        ? incomingFrameImages.find((img) => img.id === explicitFirstId)
        : (incomingFrameImages.find((img) => img.id === legacyFirst) ?? incomingFrameImages[0])
    const lastImg =
      explicitLastId !== undefined
        ? incomingFrameImages.find((img) => img.id === explicitLastId)
        : (incomingFrameImages.find((img) => img.id === legacyLast) ??
          incomingFrameImages.find((img) => img.id !== firstImg?.id))

    if (mode === 'first') {
      if (!firstImg) {
        issues.push({
          code: 'missing_first_frame',
          severity: 'error',
          nodeId: node.id,
        })
      }
    } else if (mode === 'frames') {
      if (!firstImg) {
        issues.push({
          code: 'missing_first_frame',
          severity: 'error',
          nodeId: node.id,
        })
      }
      if (!lastImg || (firstImg && lastImg.id === firstImg.id)) {
        issues.push({
          code: 'missing_last_frame',
          severity: 'error',
          nodeId: node.id,
        })
      }
    } else if (mode === 'reference' && incomingImages.length < 1) {
      issues.push({
        code: 'missing_reference_image',
        severity: 'warning',
        nodeId: node.id,
      })
    }

    const ratio = parseAspectRatioFromMeta(meta)
    if (ratio) videoRatios.push({ nodeId: node.id, ratio })
  }

  const distinctRatios = [...new Set(videoRatios.map((item) => item.ratio))]
  if (distinctRatios.length > 1) {
    const primary = distinctRatios[0]!
    for (const item of videoRatios) {
      if (item.ratio !== primary) {
        issues.push({
          code: 'aspect_ratio_mismatch',
          severity: 'warning',
          nodeId: item.nodeId,
          detail: `${item.ratio} vs ${primary}`,
        })
      }
    }
  }

  return issues
}

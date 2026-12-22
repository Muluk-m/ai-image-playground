import type * as Y from 'yjs'
import {
  type CanvasNode,
  type CanvasOrigin,
  canvasNodeSourceData,
  connectCanvasNodes,
  insertCanvasNode,
  readCanvasDocument,
} from './canvas-document'
import { CANVAS_NODE_TYPES, type CanvasNodeType } from './canvas-registry'

export const CANVAS_TEMPLATE_VERSION = 1
export const CANVAS_TEMPLATE_MAX_NODES = 64
export const CANVAS_TEMPLATE_MAX_EDGES = 128

const MAX_COORD = 10_000_000
const MAX_NODE_ID_LEN = 128
const MAX_NAME_LEN = 500
const MAX_TEXT_LEN = 10_000
const MAX_META_VALUE_LEN = 10_000
const MAX_FONT_SIZE = 4096
const DEFAULT_TEXT_FILL = '#f6f6f4'
const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

/** 允许写入模板包的节点 meta 白名单；严格排除用户私有媒体、上传设备、任务与对话标识。 */
const SAFE_TEMPLATE_META_KEYS = new Set([
  'nodeKind',
  'nodePrompt',
  'nodeVideoMode',
  'nodeVideoDraft',
  'nodeImagePreset',
  'referenceOrder',
  'videoFirstFrame',
  'videoLastFrame',
  'assetDescription',
  'storyboardRole',
])

export type CanvasTemplateSlotField = 'text' | 'prompt' | 'name'

export interface CanvasTemplateSlot {
  readonly key: string
  readonly label: string
  readonly nodeId: string
  readonly field: CanvasTemplateSlotField
  readonly defaultValue?: string
  readonly placeholder?: string
}

export interface CanvasTemplateNode {
  readonly id: string
  readonly type: Extract<CanvasNodeType, 'text' | 'image' | 'video' | 'timeline'>
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly name?: string
  readonly text?: string
  readonly fontSize?: number
  readonly fill?: string
  readonly meta?: Readonly<Record<string, string>>
}

export interface CanvasTemplateEdge {
  readonly source: string
  readonly target: string
}

export interface CanvasTemplatePackage {
  readonly version: typeof CANVAS_TEMPLATE_VERSION
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly slots: readonly CanvasTemplateSlot[]
  readonly nodes: readonly CanvasTemplateNode[]
  readonly edges: readonly CanvasTemplateEdge[]
}

function assertNoEmbeddedImage(value: string, code: string): void {
  if (value.includes('data:image/')) throw new Error(code)
}

function sanitizeMeta(
  raw: Readonly<Record<string, string>> | undefined,
  allowedRefIds?: ReadonlySet<string>,
  remapIds?: ReadonlyMap<string, string>,
): Record<string, string> | undefined {
  if (!raw) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!SAFE_TEMPLATE_META_KEYS.has(key) || typeof value !== 'string') continue
    if (value.length > MAX_META_VALUE_LEN || value.includes('data:image/')) continue

    if (key === 'videoFirstFrame' || key === 'videoLastFrame') {
      if (allowedRefIds && !allowedRefIds.has(value)) continue
      out[key] = remapIds?.get(value) ?? value
      continue
    }
    if (key === 'referenceOrder') {
      try {
        const parsed = JSON.parse(value)
        if (!Array.isArray(parsed)) continue
        const filtered = parsed
          .filter((item): item is string => typeof item === 'string')
          .filter((id) => !allowedRefIds || allowedRefIds.has(id))
          .map((id) => remapIds?.get(id) ?? id)
        if (filtered.length > 0) out[key] = JSON.stringify(filtered)
      } catch {
        // 丢弃非法 JSON
      }
      continue
    }
    out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * 从当前 Y.Doc 脱敏导出轻量画布模板包。
 * - 显式剥离 Agent 对话历史、私有媒体引用（fileId/mediaId）、进行中任务（pending）与设备/任务元数据；
 * - 将源画布节点 ID 统一匿名重编号（n1, n2, ...），不泄露 agent_<generationId> 等内部任务 ID；
 * - 过滤并重映射模板范围外的 videoFirstFrame / videoLastFrame / referenceOrder 引用。
 */
export function exportSanitizedCanvasTemplate(
  doc: Y.Doc,
  meta: {
    readonly id: string
    readonly name: string
    readonly description?: string
    readonly nodeIds?: readonly string[]
    readonly slots?: readonly CanvasTemplateSlot[]
  },
): CanvasTemplatePackage {
  const snapshot = readCanvasDocument(doc)
  const scope = meta.nodeIds ? new Set(meta.nodeIds) : undefined
  const rawNodes = snapshot.nodes.filter(
    (node) => (!scope || scope.has(node.id)) && node.type !== 'storyboard',
  )
  if (rawNodes.length === 0) throw new Error('empty_template_nodes')
  if (rawNodes.length > CANVAS_TEMPLATE_MAX_NODES) throw new Error('template_too_many_nodes')

  const minX = Math.min(...rawNodes.map((n) => n.x))
  const minY = Math.min(...rawNodes.map((n) => n.y))
  const includedIds = new Set(rawNodes.map((n) => n.id))
  const anonIdMap = new Map<string, string>()
  rawNodes.forEach((node, index) => {
    anonIdMap.set(node.id, `n${index + 1}`)
  })

  const nodes: CanvasTemplateNode[] = rawNodes.map((node) => {
    const anonId = anonIdMap.get(node.id)!
    const sourceData = canvasNodeSourceData(doc, node.id)
    const x = Math.round(node.x - minX)
    const y = Math.round(node.y - minY)
    const nodeName =
      'name' in node.data && typeof node.data.name === 'string' && node.data.name
        ? node.data.name.slice(0, MAX_NAME_LEN)
        : undefined
    if (node.type === 'text') {
      return {
        id: anonId,
        type: 'text',
        x,
        y,
        width: node.width,
        height: node.height,
        ...(nodeName ? { name: nodeName } : {}),
        text: node.data.text.slice(0, MAX_TEXT_LEN),
        fontSize: Math.min(Math.max(node.data.fontSize, 1), MAX_FONT_SIZE),
        fill: HEX_COLOR_RE.test(node.data.fill) ? node.data.fill : DEFAULT_TEXT_FILL,
      }
    }
    if (node.type === 'timeline') {
      return {
        id: anonId,
        type: 'timeline',
        x,
        y,
        width: node.width,
        height: node.height,
      }
    }
    const rawMeta =
      sourceData && 'meta' in sourceData
        ? sourceData.meta
        : 'meta' in node.data
          ? node.data.meta
          : undefined
    const safeMeta = sanitizeMeta(rawMeta, includedIds, anonIdMap)
    const semanticType = node.type === 'video' || safeMeta?.nodeKind === 'video' ? 'video' : 'image'
    const normalizedMeta =
      semanticType === 'video' ? { ...(safeMeta ?? {}), nodeKind: 'video' } : safeMeta
    return {
      id: anonId,
      type: semanticType,
      x,
      y,
      width: node.width,
      height: node.height,
      ...(nodeName ? { name: nodeName } : {}),
      ...(normalizedMeta ? { meta: normalizedMeta } : {}),
    }
  })

  const edges: CanvasTemplateEdge[] = snapshot.edges
    .filter((edge) => includedIds.has(edge.source) && includedIds.has(edge.target))
    .map((edge) => ({ source: anonIdMap.get(edge.source)!, target: anonIdMap.get(edge.target)! }))
  if (edges.length > CANVAS_TEMPLATE_MAX_EDGES) throw new Error('template_too_many_edges')

  const slots: CanvasTemplateSlot[] = (meta.slots ?? [])
    .filter((slot) => includedIds.has(slot.nodeId))
    .map((slot) => ({ ...slot, nodeId: anonIdMap.get(slot.nodeId)! }))

  return {
    version: CANVAS_TEMPLATE_VERSION,
    id: meta.id,
    name: meta.name,
    ...(meta.description ? { description: meta.description } : {}),
    slots,
    nodes,
    edges,
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isValidCoord(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_COORD
}

function isValidDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_COORD
}

/**
 * 校验并净化外部导入的画布模板包（与 `validateCloudCanvas` 边界对齐）；非法结构抛出明确错误。
 */
export function parseCanvasTemplatePackage(raw: unknown): CanvasTemplatePackage {
  if (!isPlainRecord(raw)) throw new Error('invalid_template_package')
  if (raw.version !== CANVAS_TEMPLATE_VERSION) throw new Error('unsupported_template_version')
  if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.trim().length > 64)
    throw new Error('invalid_template_id')
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.trim().length > MAX_NAME_LEN)
    throw new Error('invalid_template_name')
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) throw new Error('empty_template_nodes')
  if (raw.nodes.length > CANVAS_TEMPLATE_MAX_NODES) throw new Error('template_too_many_nodes')
  if (!Array.isArray(raw.edges)) throw new Error('invalid_template_edges')
  if (raw.edges.length > CANVAS_TEMPLATE_MAX_EDGES) throw new Error('template_too_many_edges')

  const allowedNodeTypes = new Set<string>(
    CANVAS_NODE_TYPES.filter((type) => type !== 'storyboard'),
  )
  const seenIds = new Set<string>()
  const rawValidatedNodes: Array<{
    item: Record<string, unknown>
    id: string
    type: CanvasTemplateNode['type']
  }> = []

  for (const item of raw.nodes) {
    if (!isPlainRecord(item)) throw new Error('invalid_template_node')
    if (
      typeof item.id !== 'string' ||
      !item.id.trim() ||
      item.id.length > MAX_NODE_ID_LEN ||
      seenIds.has(item.id)
    )
      throw new Error('invalid_template_node_id')
    if (typeof item.type !== 'string' || !allowedNodeTypes.has(item.type))
      throw new Error('invalid_template_node_type')
    if (
      !isValidCoord(item.x) ||
      !isValidCoord(item.y) ||
      !isValidDimension(item.width) ||
      !isValidDimension(item.height)
    )
      throw new Error('invalid_template_node_geometry')

    seenIds.add(item.id)
    rawValidatedNodes.push({ item, id: item.id, type: item.type as CanvasTemplateNode['type'] })
  }

  const nodes: CanvasTemplateNode[] = rawValidatedNodes.map(({ item, id, type }) => {
    if (typeof item.name === 'string') {
      if (item.name.length > MAX_NAME_LEN) throw new Error('invalid_template_node_name')
      assertNoEmbeddedImage(item.name, 'invalid_template_embedded_image')
    }
    if (typeof item.text === 'string') {
      if (item.text.length > MAX_TEXT_LEN) throw new Error('invalid_template_node_text')
      assertNoEmbeddedImage(item.text, 'invalid_template_embedded_image')
    }
    const fontSize =
      typeof item.fontSize === 'number' &&
      Number.isFinite(item.fontSize) &&
      item.fontSize > 0 &&
      item.fontSize <= MAX_FONT_SIZE
        ? item.fontSize
        : undefined
    const fill =
      typeof item.fill === 'string' && HEX_COLOR_RE.test(item.fill) ? item.fill : undefined

    const rawMeta = isPlainRecord(item.meta)
      ? (Object.fromEntries(
          Object.entries(item.meta).filter(([, v]) => typeof v === 'string'),
        ) as Record<string, string>)
      : undefined
    const safeMeta = sanitizeMeta(rawMeta, seenIds)

    return {
      id,
      type,
      x: item.x as number,
      y: item.y as number,
      width: item.width as number,
      height: item.height as number,
      ...(typeof item.name === 'string' && item.name ? { name: item.name } : {}),
      ...(typeof item.text === 'string' ? { text: item.text } : {}),
      ...(fontSize !== undefined ? { fontSize } : {}),
      ...(fill !== undefined ? { fill } : {}),
      ...(safeMeta ? { meta: safeMeta } : {}),
    }
  })

  const edges: CanvasTemplateEdge[] = []
  for (const item of raw.edges) {
    if (!isPlainRecord(item)) throw new Error('invalid_template_edge')
    if (
      typeof item.source !== 'string' ||
      typeof item.target !== 'string' ||
      !seenIds.has(item.source) ||
      !seenIds.has(item.target) ||
      item.source === item.target
    )
      throw new Error('invalid_template_edge_ref')
    edges.push({ source: item.source, target: item.target })
  }

  const rawSlots = Array.isArray(raw.slots) ? raw.slots : []
  const slots: CanvasTemplateSlot[] = []
  const allowedFields = new Set<CanvasTemplateSlotField>(['text', 'prompt', 'name'])
  for (const item of rawSlots) {
    if (!isPlainRecord(item)) throw new Error('invalid_template_slot')
    if (
      typeof item.key !== 'string' ||
      !item.key.trim() ||
      typeof item.label !== 'string' ||
      !item.label.trim() ||
      typeof item.nodeId !== 'string' ||
      !seenIds.has(item.nodeId) ||
      typeof item.field !== 'string' ||
      !allowedFields.has(item.field as CanvasTemplateSlotField)
    )
      throw new Error('invalid_template_slot')
    slots.push({
      key: item.key.trim(),
      label: item.label.trim(),
      nodeId: item.nodeId,
      field: item.field as CanvasTemplateSlotField,
      ...(typeof item.defaultValue === 'string' ? { defaultValue: item.defaultValue } : {}),
      ...(typeof item.placeholder === 'string' ? { placeholder: item.placeholder } : {}),
    })
  }

  return {
    version: CANVAS_TEMPLATE_VERSION,
    id: raw.id.trim(),
    name: raw.name.trim(),
    ...(typeof raw.description === 'string' && raw.description.trim()
      ? { description: raw.description.trim() }
      : {}),
    slots,
    nodes,
    edges,
  }
}

function generateUniqueNodeId(prefix: string, index: number, usedIds: Set<string>): string {
  const safePrefix = prefix.slice(0, 32)
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const rand = Math.random().toString(36).slice(2, 10).padEnd(6, '0')
    const candidate = `tpl-${safePrefix}-${index}-${rand}`.slice(0, MAX_NODE_ID_LEN)
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate)
      return candidate
    }
  }
  throw new Error('template_id_collision')
}

export interface InstantiateCanvasTemplateResult {
  readonly nodeIds: readonly string[]
  readonly idMap: Readonly<Record<string, string>>
}

/**
 * 将画布模板一键 Remix 实例化到目标 Y.Doc（单事务、自动避免 ID 碰撞、重映射边与帧位槽并替换 slotValues）。
 */
export function instantiateCanvasTemplate(
  doc: Y.Doc,
  template: CanvasTemplatePackage,
  options: {
    readonly origin: CanvasOrigin
    readonly slotValues?: Readonly<Record<string, string>>
    readonly offset?: { readonly x: number; readonly y: number }
    readonly createId?: (templateNodeId: string, index: number) => string
  },
): InstantiateCanvasTemplateResult {
  const validated = parseCanvasTemplatePackage(template)
  const offsetX = options.offset?.x ?? 0
  const offsetY = options.offset?.y ?? 0
  if (!isValidCoord(offsetX) || !isValidCoord(offsetY)) {
    throw new Error('invalid_template_offset')
  }

  // 收集目标画布中已占用的节点与分组 ID，防止静默跳过或破坏分组唯一性。
  const usedIds = new Set<string>([...doc.getMap('nodes').keys(), ...doc.getMap('groups').keys()])
  const idMap = new Map<string, string>()

  validated.nodes.forEach((node, index) => {
    if (!isValidCoord(node.x + offsetX) || !isValidCoord(node.y + offsetY)) {
      throw new Error('invalid_template_node_geometry')
    }
    if (options.createId) {
      const customId = options.createId(node.id, index)
      if (!customId || customId.length > MAX_NODE_ID_LEN || usedIds.has(customId)) {
        throw new Error('template_id_collision')
      }
      usedIds.add(customId)
      idMap.set(node.id, customId)
    } else {
      idMap.set(node.id, generateUniqueNodeId(validated.id, index, usedIds))
    }
  })

  const slotOverridesByNode = new Map<string, Partial<Record<CanvasTemplateSlotField, string>>>()
  for (const slot of validated.slots) {
    const value = options.slotValues?.[slot.key] ?? slot.defaultValue
    if (value === undefined) continue
    assertNoEmbeddedImage(value, 'invalid_template_embedded_image')
    const limit = slot.field === 'name' ? MAX_NAME_LEN : MAX_TEXT_LEN
    if (value.length > limit) throw new Error('invalid_template_slot_value')
    const current = slotOverridesByNode.get(slot.nodeId) ?? {}
    current[slot.field] = value
    slotOverridesByNode.set(slot.nodeId, current)
  }

  const validTemplateIds = new Set(validated.nodes.map((n) => n.id))
  const nodeIds: string[] = []
  doc.transact(() => {
    for (const node of validated.nodes) {
      const newId = idMap.get(node.id)!
      nodeIds.push(newId)
      const overrides = slotOverridesByNode.get(node.id)
      const name = overrides?.name ?? node.name
      if (node.type === 'text') {
        insertCanvasNode(
          doc,
          {
            id: newId,
            type: 'text',
            x: node.x + offsetX,
            y: node.y + offsetY,
            width: node.width,
            height: node.height,
            data: {
              ...(name ? { name } : {}),
              text: overrides?.text ?? node.text ?? '',
              fontSize: node.fontSize ?? 16,
              fill: node.fill ?? DEFAULT_TEXT_FILL,
            },
          },
          options.origin,
        )
        continue
      }
      if (node.type === 'timeline') {
        insertCanvasNode(
          doc,
          {
            id: newId,
            type: 'timeline',
            x: node.x + offsetX,
            y: node.y + offsetY,
            width: node.width,
            height: node.height,
            data: { clips: [] },
          },
          options.origin,
        )
        continue
      }
      const remappedMeta = sanitizeMeta(node.meta, validTemplateIds, idMap)
      const meta: Record<string, string> = {
        ...(remappedMeta ?? {}),
        ...(node.type === 'video' ? { nodeKind: 'video' } : {}),
        ...(overrides?.prompt !== undefined ? { nodePrompt: overrides.prompt } : {}),
      }
      const inserted: Omit<CanvasNode, 'z'> = {
        id: newId,
        type: 'image',
        x: node.x + offsetX,
        y: node.y + offsetY,
        width: node.width,
        height: node.height,
        data: {
          ...(name ? { name } : {}),
          ...(Object.keys(meta).length > 0 ? { meta } : {}),
        },
      }
      insertCanvasNode(doc, inserted, options.origin)
    }

    for (const edge of validated.edges) {
      const source = idMap.get(edge.source)
      const target = idMap.get(edge.target)
      if (!source || !target) continue
      connectCanvasNodes(doc, { source, target }, options.origin)
    }
  }, options.origin)

  return {
    nodeIds,
    idMap: Object.fromEntries(idMap),
  }
}

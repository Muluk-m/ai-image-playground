/** Below this zoom, text and structured nodes use compact cards; media keeps its picture/poster. */
export const CANVAS_LOD_DETAIL_ZOOM = 0.5

/** 一次挂进 DOM 的节点上限。超出后改画总览，不再铺开节点。 */
export const CANVAS_LOD_MOUNT_LIMIT = 80

/** 视口外再多留的世界坐标，除以缩放后变成提前挂载的边距。 */
const VIEW_MARGIN = 240

export type CanvasLodMode = 'detail' | 'card' | 'overview'

export interface CanvasViewportBox {
  id: string
  x: number
  y: number
  width: number
  height: number
}

export interface CanvasViewportLink {
  id: string
  source: string
  target: string
}

export interface CanvasViewportFrame {
  x: number
  y: number
  zoom: number
  width: number
  height: number
}

export interface CanvasViewportPlan {
  mode: CanvasLodMode
  /** 真正挂成 DOM 的 id。总览里只有钉住的节点，并且不超过挂载上限。 */
  mountedIds: readonly string[]
  /** 总览画布要画的盒子。细看和标题块模式为空，节点交给 React Flow。 */
  painted: readonly CanvasViewportBox[]
}

function finiteBox(box: CanvasViewportBox): boolean {
  return (
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height)
  )
}

function intersects(
  box: CanvasViewportBox,
  left: number,
  top: number,
  right: number,
  bottom: number,
): boolean {
  return box.x < right && box.x + box.width > left && box.y < bottom && box.y + box.height > top
}

function cappedPins(
  pinnedIds: readonly string[],
  items: readonly CanvasViewportBox[],
): readonly string[] {
  if (!pinnedIds.length) return pinnedIds
  const known = new Set<string>()
  for (const item of items) if (finiteBox(item)) known.add(item.id)
  const mounted: string[] = []
  const seen = new Set<string>()
  for (const id of pinnedIds) {
    if (mounted.length >= CANVAS_LOD_MOUNT_LIMIT) break
    if (!known.has(id) || seen.has(id)) continue
    seen.add(id)
    mounted.push(id)
  }
  // 只会按原顺序删掉无效、重复或超限的项。未删减时保留引用，平移不触发连线重算。
  return mounted.length === pinnedIds.length ? pinnedIds : mounted
}

/**
 * 总览画的是文档坐标。拖动时 React 状态里的位置已经变了，但文档要等松手才写入。
 * 用实时坐标盖住同一批盒子，组里的节点才会跟着组框走。尺寸仍用文档里的。
 */
export function withLivePositions(
  items: readonly CanvasViewportBox[],
  positions: ReadonlyMap<string, { x: number; y: number }>,
): readonly CanvasViewportBox[] {
  let next: CanvasViewportBox[] | undefined
  for (const [index, item] of items.entries()) {
    const position = positions.get(item.id)
    if (!position || (position.x === item.x && position.y === item.y)) continue
    next ??= items.slice()
    next[index] = { ...item, x: position.x, y: position.y }
  }
  return next ?? items
}

/**
 * 决定这一帧挂哪些节点。
 * 缩放够大且视口里的数量不超过上限时用完整节点；缩小时简化文本与结构化节点，媒体仍显示预览；
 * 再多就只钉住选中和正在拖的节点，其余画到一张总览上。
 * 视口还没量出来、节点又已经超过上限时直接进总览，避免先挂出几千个 DOM。
 */
export function planCanvasViewport(input: {
  items: readonly CanvasViewportBox[]
  frame: CanvasViewportFrame
  pinnedIds?: readonly string[]
}): CanvasViewportPlan {
  const { items, frame } = input
  const pinnedIds = input.pinnedIds ?? []
  const zoom = frame.zoom
  const unmeasured =
    !(frame.width > 0) || !(frame.height > 0) || !(zoom > 0) || !Number.isFinite(zoom)
  if (unmeasured) {
    if (items.length > CANVAS_LOD_MOUNT_LIMIT) {
      return { mode: 'overview', mountedIds: cappedPins(pinnedIds, items), painted: [] }
    }
    const mode = zoom >= CANVAS_LOD_DETAIL_ZOOM ? 'detail' : 'card'
    return { mode, mountedIds: items.filter(finiteBox).map((item) => item.id), painted: [] }
  }

  const margin = VIEW_MARGIN / zoom
  const left = (0 - frame.x) / zoom - margin
  const top = (0 - frame.y) / zoom - margin
  const right = (frame.width - frame.x) / zoom + margin
  const bottom = (frame.height - frame.y) / zoom + margin
  const visible: CanvasViewportBox[] = []
  for (const item of items) {
    if (finiteBox(item) && intersects(item, left, top, right, bottom)) visible.push(item)
  }
  if (visible.length > CANVAS_LOD_MOUNT_LIMIT) {
    return { mode: 'overview', mountedIds: cappedPins(pinnedIds, items), painted: visible }
  }
  const ids = visible.map((item) => item.id)
  const mode = zoom >= CANVAS_LOD_DETAIL_ZOOM ? 'detail' : 'card'
  return { mode, mountedIds: ids, painted: [] }
}

import { canvasFingerprint } from './canvas-fingerprint'
import type { CanvasWiringIssue } from './canvas-ports'
import type { StageRunReason } from './stage-run'
import {
  effectiveVideoNodeMode,
  narrowVideoModelSupport,
  type VideoAspectRatio,
  type VideoModelSupport,
  type VideoNodeMode,
  type VideoResolution,
} from './video-presets'

export type CanvasRunRowState = 'reuse' | 'run' | 'blocked'

export type CanvasRunFixChoice =
  | {
      readonly kind: 'video_mode'
      readonly mode: VideoNodeMode
    }
  | {
      readonly kind: 'video_spec'
      readonly duration?: number
      readonly resolution?: VideoResolution
      readonly aspectRatio?: VideoAspectRatio
    }

export interface CanvasRunReviewRow {
  readonly id: string
  readonly kind: 'image' | 'video'
  readonly label: string
  readonly state: CanvasRunRowState
  readonly reason?: StageRunReason | 'video_spec'
  readonly current?: string
  readonly choices: readonly CanvasRunFixChoice[]
}

export interface CanvasRunReview {
  readonly signature: string
  readonly rows: readonly CanvasRunReviewRow[]
  readonly warnings: readonly CanvasWiringIssue[]
  readonly hasBlocked: boolean
  readonly hasReusable: boolean
  /** 仅在存在阻断冲突或可复用缓存节点时弹出预检，正常路径保持零打扰。 */
  readonly shouldPromptReview: boolean
}

export interface CanvasRunReviewNodeInput {
  readonly id: string
  readonly kind: 'image' | 'video'
  readonly label: string
  readonly dependencies: readonly string[]
  readonly fresh: boolean
  readonly blocked?: StageRunReason
  readonly video?: {
    readonly requestedMode?: VideoNodeMode
    readonly duration?: number
    readonly resolution?: string
    readonly aspectRatio?: string
    readonly hasVoices?: boolean
    readonly support?: VideoModelSupport
  }
}

const MAX_FIX_CHOICES = 6

/**
 * 为存在模式冲突或档位越界的视频节点计算合法的一键修复候选项。
 */
export function videoNodeFixChoices(video: NonNullable<CanvasRunReviewNodeInput['video']>): {
  reason?: 'model_unavailable' | 'video_spec'
  current?: string
  choices: CanvasRunFixChoice[]
} {
  const { support, requestedMode, duration, resolution, aspectRatio, hasVoices } = video
  if (!support) return { choices: [] }

  if (requestedMode !== undefined) {
    const effective = effectiveVideoNodeMode(support, requestedMode)
    if (effective !== requestedMode) {
      const supportedModes: VideoNodeMode[] = ['text']
      if (support.firstFrame) supportedModes.push('first')
      if (support.firstFrame && support.lastFrame) supportedModes.push('frames')
      if (support.referenceImages) supportedModes.push('reference')
      return {
        reason: 'model_unavailable',
        current: requestedMode,
        choices: supportedModes.slice(0, MAX_FIX_CHOICES).map((mode) => ({
          kind: 'video_mode',
          mode,
        })),
      }
    }
  }

  const mode = effectiveVideoNodeMode(support, requestedMode)
  const narrowed = narrowVideoModelSupport(support, mode, Boolean(hasVoices))
  const badResolution =
    resolution !== undefined &&
    narrowed.resolutions.length > 0 &&
    !narrowed.resolutions.includes(resolution as VideoResolution)
  const validResDurations =
    !badResolution && resolution !== undefined
      ? narrowed.durationsByResolution?.[resolution as VideoResolution]
      : undefined
  const activeAllowedDurations = validResDurations?.length ? validResDurations : narrowed.durations
  const badDuration =
    duration !== undefined &&
    activeAllowedDurations.length > 0 &&
    !activeAllowedDurations.includes(duration as (typeof activeAllowedDurations)[number])
  const badAspectRatio =
    aspectRatio !== undefined &&
    narrowed.aspectRatios.length > 0 &&
    !narrowed.aspectRatios.includes(aspectRatio as VideoAspectRatio)

  if (!badDuration && !badResolution && !badAspectRatio) return { choices: [] }

  const durations = badDuration ? activeAllowedDurations : [duration]
  const resolutions = badResolution
    ? narrowed.resolutions
    : [resolution as VideoResolution | undefined]
  const aspectRatios = badAspectRatio
    ? narrowed.aspectRatios
    : [aspectRatio as VideoAspectRatio | undefined]

  const choices: CanvasRunFixChoice[] = []
  for (const res of resolutions) {
    const resDurations = res ? narrowed.durationsByResolution?.[res] : undefined
    const durationStillValid =
      !badDuration &&
      duration !== undefined &&
      (!resDurations?.length || resDurations.includes(duration as (typeof resDurations)[number]))
    const allowedDurations = durationStillValid
      ? [duration]
      : resDurations?.length
        ? resDurations
        : durations
    for (const dur of allowedDurations) {
      for (const ratio of aspectRatios) {
        choices.push({
          kind: 'video_spec',
          ...(dur !== undefined ? { duration: dur } : {}),
          ...(res !== undefined ? { resolution: res } : {}),
          ...(ratio !== undefined ? { aspectRatio: ratio } : {}),
        })
        if (choices.length >= MAX_FIX_CHOICES) break
      }
      if (choices.length >= MAX_FIX_CHOICES) break
    }
    if (choices.length >= MAX_FIX_CHOICES) break
  }

  const current = [
    duration !== undefined ? `${duration}s` : '',
    resolution ?? '',
    aspectRatio ?? '',
  ]
    .filter(Boolean)
    .join(' · ')

  return {
    reason: 'video_spec',
    current: current || undefined,
    choices,
  }
}

/**
 * 按拓扑依赖传播可复用状态：只有节点自身未变更且所有批次内上游都可复用时，才能跳过重跑。
 */
export function computeReusableNodeIds(
  nodes: readonly Pick<CanvasRunReviewNodeInput, 'id' | 'dependencies' | 'fresh' | 'blocked'>[],
): Set<string> {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const memo = new Map<string, boolean>()
  const visiting = new Set<string>()

  const canReuse = (id: string): boolean => {
    const cached = memo.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return false
    const node = byId.get(id)
    if (!node || !node.fresh || node.blocked) {
      memo.set(id, false)
      return false
    }
    visiting.add(id)
    const upstreamReusable = node.dependencies.every((depId) => !byId.has(depId) || canReuse(depId))
    visiting.delete(id)
    memo.set(id, upstreamReusable)
    return upstreamReusable
  }

  const reusable = new Set<string>()
  for (const node of nodes) {
    if (canReuse(node.id)) reusable.add(node.id)
  }
  return reusable
}

/**
 * 构建画布批量执行前的 RunReview 预检清单。
 */
export function buildCanvasRunReview(input: {
  readonly nodes: readonly CanvasRunReviewNodeInput[]
  readonly warnings?: readonly CanvasWiringIssue[]
}): CanvasRunReview {
  // 先计算每个节点的视频模式/规格修正态，再把合并后的有效阻断状态传入可复用传播，
  // 避免 blocked 上游的批次内下游被误标为 reuse。
  const videoFixes = new Map<string, ReturnType<typeof videoNodeFixChoices>>()
  const normalizedNodes = input.nodes.map((node) => {
    const fix = node.kind === 'video' && node.video ? videoNodeFixChoices(node.video) : undefined
    if (fix) videoFixes.set(node.id, fix)
    const effectiveBlocked: StageRunReason | undefined =
      node.blocked ?? (fix?.reason && fix.choices.length > 0 ? 'model_unavailable' : undefined)
    return {
      ...node,
      blocked: effectiveBlocked,
    }
  })

  const reusableIds = computeReusableNodeIds(normalizedNodes)
  const rows: CanvasRunReviewRow[] = input.nodes.map((node) => {
    const videoFix = videoFixes.get(node.id)
    if (node.blocked) {
      return {
        id: node.id,
        kind: node.kind,
        label: node.label,
        state: 'blocked',
        reason: node.blocked,
        ...(videoFix?.current ? { current: videoFix.current } : {}),
        choices: videoFix?.choices ?? [],
      }
    }
    if (videoFix?.reason && videoFix.choices.length > 0) {
      return {
        id: node.id,
        kind: node.kind,
        label: node.label,
        state: 'blocked',
        reason: videoFix.reason,
        ...(videoFix.current ? { current: videoFix.current } : {}),
        choices: videoFix.choices,
      }
    }
    if (reusableIds.has(node.id)) {
      return {
        id: node.id,
        kind: node.kind,
        label: node.label,
        state: 'reuse',
        choices: [],
      }
    }
    return {
      id: node.id,
      kind: node.kind,
      label: node.label,
      state: 'run',
      choices: [],
    }
  })

  const warnings = input.warnings ?? []
  const hasBlocked = rows.some((row) => row.state === 'blocked')
  const hasReusable = rows.some((row) => row.state === 'reuse')
  const signature = canvasFingerprint(JSON.stringify({ rows, warnings }))

  return {
    signature,
    rows,
    warnings,
    hasBlocked,
    hasReusable,
    shouldPromptReview: hasBlocked || hasReusable,
  }
}

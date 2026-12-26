import { projectExperience } from '../features/canvas/lib/projectRepository'
import { useCanvasProjectStore } from '../features/canvas/projectStore'
import { i18next } from '../i18n'
import { normalizeSettings } from '../lib/apiProfiles'
import type { AppMode } from '../lib/appPaths'
import type { SlotValues } from '../lib/promptSlots'
import { DEFAULT_PARAMS, type InputImage, type MaskDraft } from '../types'
import type { AppState, ProjectCreationTarget } from './types'

export function orderImagesWithMaskFirst(
  images: InputImage[],
  maskTargetImageId: string | null | undefined,
) {
  if (!maskTargetImageId) return images
  const maskIdx = images.findIndex((img) => img.id === maskTargetImageId)
  if (maskIdx <= 0) return images
  const next = [...images]
  const [maskImage] = next.splice(maskIdx, 1)
  next.unshift(maskImage)
  return next
}

/**
 * 取值时才翻译：模块加载那一刻语言可能还没切完，而写死的字面量在切换后也不会跟着变。
 * 消费方（侧栏）用 `useTranslation` 订阅语言变化，重渲染时会重新读到当前语言的标签。
 */
export const APP_MODE_LABELS: Record<AppMode, string> = {
  get image() {
    return i18next.t('appMode.image', { ns: 'store' })
  },
  get canvas() {
    return i18next.t('appMode.canvas', { ns: 'store' })
  },
  get explore() {
    return i18next.t('appMode.explore', { ns: 'store' })
  },
  get library() {
    return i18next.t('appMode.library', { ns: 'store' })
  },
  get tools() {
    return i18next.t('appMode.tools', { ns: 'store' })
  },
}

/** 侧栏顶部列的三项。画布不在这里：它是下面那段列表，「全部」才去项目页。 */
export const NAV_APP_MODES: readonly AppMode[] = ['image', 'explore', 'library', 'tools']

/** 工作台入口：主区铺满。侧栏开合见 `defaultSidebarExpanded`。 */
export function isWorkbenchMode(mode: AppMode): boolean {
  return mode === 'canvas'
}

/**
 * 侧栏没被手动开合时的默认：首页、对话和画布都摊开。
 * 收起只发生在用户自己折叠，或从列表里选了沉浸式打开。
 */
export function defaultSidebarExpanded(
  _appMode: AppMode,
  _experience: 'chat' | 'canvas' | null,
): boolean {
  return true
}

export function currentSidebarExperience(): 'chat' | 'canvas' | null {
  const { projects, activeId } = useCanvasProjectStore.getState()
  const project = projects.find((one) => one.id === activeId)
  return project ? projectExperience(project) : null
}

let lastTargetsInput: AppState['projectCreationTargets'] | undefined
let lastTargetsOutput: Record<string, ProjectCreationTarget> | undefined

export function getPersistedState(state: AppState) {
  const settings = normalizeSettings(state.settings)
  if (lastTargetsInput !== state.projectCreationTargets) {
    lastTargetsInput = state.projectCreationTargets
    lastTargetsOutput = recentCreationTargets(state.projectCreationTargets)
  }
  return {
    settings,
    params: state.params,
    ...(settings.persistInputOnRestart
      ? {
          prompt: state.prompt,
          slotValues: state.slotValues,
          inputImages: state.inputImages.map((img) => ({ id: img.id, dataUrl: '' })),
          ...(state.createTarget === 'batch'
            ? {
                createTarget: 'batch' as const,
                batchSharedImages: state.batchSharedImages.map((img) => ({
                  id: img.id,
                  dataUrl: '',
                })),
              }
            : {}),
          maskDraft: persistedMaskDraft(state),
        }
      : {}),
    inspirationCoachDismissed: state.inspirationCoachDismissed,
    libraryCoachDismissed: state.libraryCoachDismissed,
    libraryPanelOpened: state.libraryPanelOpened,
    assetHintShown: state.assetHintShown,
    pinnedInspirationIds: state.pinnedInspirationIds,
    projectCreationTargets: lastTargetsOutput!,
  }
}

/** 记住的会话创作模式上限：只留最近选过的这些，旧的让位，本地存储不随会话数增长。 */
const CREATION_TARGETS_KEPT = 200

/**
 * 每个会话选的创作模式（Agent／图片生成／视频生成）要跨刷新、跨进出会话留住；
 * 不然一刷新就回到 Agent，用户以为在图片生成里，发出去却走了智能体。
 */
function recentCreationTargets(
  targets: Readonly<Record<string, unknown>> | undefined,
): Record<string, ProjectCreationTarget> {
  if (!targets || typeof targets !== 'object') return {}
  const valid = Object.entries(targets).filter(
    (entry): entry is [string, ProjectCreationTarget] =>
      entry[1] === 'generate' || entry[1] === 'chat' || entry[1] === 'video',
  )
  return Object.fromEntries(valid.slice(-CREATION_TARGETS_KEPT))
}

/** 只有落进 IndexedDB 的遮罩才写进 localStorage，本体留空，启动时按 id 读回。 */
function persistedMaskDraft(state: AppState): MaskDraft | null {
  // 启动恢复还没结束时 store 里没有遮罩，这期间任何一次写盘都得把待恢复的引用原样留着，
  // 不然恢复前再刷新一次，IndexedDB 里的遮罩就成了孤图被清掉。用户自己设或清遮罩会先取消它。
  const draft = state.maskDraft ?? pendingPersistedMaskDraft
  if (!draft?.maskImageId) return null
  return { ...draft, maskDataUrl: '' }
}

/** 本地存储里读出的遮罩引用，等 initStore 读回本体后再进 store；先进 store 会被当成空遮罩提交。 */
let pendingPersistedMaskDraft: MaskDraft | null = null

function readPersistedMaskDraft(persisted: unknown): MaskDraft | null {
  if (!persisted || typeof persisted !== 'object') return null
  const { targetImageId, maskImageId, updatedAt } = persisted as Partial<MaskDraft>
  if (typeof targetImageId !== 'string' || typeof maskImageId !== 'string') return null
  return {
    targetImageId,
    maskImageId,
    maskDataUrl: '',
    updatedAt: typeof updatedAt === 'number' ? updatedAt : Date.now(),
  }
}

function normalizeSlotValues(persisted: unknown): SlotValues {
  if (!persisted || typeof persisted !== 'object') return {}
  return Object.fromEntries(
    Object.entries(persisted).flatMap(([name, values]) =>
      Array.isArray(values)
        ? [[name, values.filter((v): v is string => typeof v === 'string')]]
        : [],
    ),
  )
}

export function mergePersistedState(persistedState: unknown, currentState: AppState): AppState {
  if (!persistedState || typeof persistedState !== 'object') return currentState

  const { profileModelCache: _droppedModelCache, ...persisted } =
    persistedState as Partial<AppState> & { profileModelCache?: unknown }
  const settings = normalizeSettings(persisted.settings ?? currentState.settings)
  const inputImages =
    settings.persistInputOnRestart && Array.isArray(persisted.inputImages)
      ? persisted.inputImages
      : []
  const persistedBatch = settings.persistInputOnRestart && persisted.createTarget === 'batch'
  const batchSharedImages =
    persistedBatch && Array.isArray(persisted.batchSharedImages) ? persisted.batchSharedImages : []
  const maskDraft = settings.persistInputOnRestart
    ? readPersistedMaskDraft(persisted.maskDraft)
    : null
  // 目标图不在恢复的参考图条里，这份遮罩就是孤儿：从源头丢掉，它的位图随后按孤图清理。
  pendingPersistedMaskDraft =
    maskDraft && inputImages.some((img) => img?.id === maskDraft.targetImageId) ? maskDraft : null
  return {
    ...currentState,
    ...persisted,
    settings,
    // 旧版本持久化的 params 可能缺新增字段，与 DEFAULT_PARAMS 合并补齐
    params: { ...DEFAULT_PARAMS, ...persisted.params, moderation: DEFAULT_PARAMS.moderation },
    inspirationCoachDismissed: Boolean(persisted.inspirationCoachDismissed),
    libraryCoachDismissed: Boolean(persisted.libraryCoachDismissed),
    libraryPanelOpened: Boolean(persisted.libraryPanelOpened),
    assetHintShown: Boolean(persisted.assetHintShown),
    pinnedInspirationIds: Array.isArray(persisted.pinnedInspirationIds)
      ? persisted.pinnedInspirationIds.filter((x): x is string => typeof x === 'string')
      : [],
    // 水合前这一次会话里已经选过的模式优先，盘上的只补没选过的会话。
    projectCreationTargets: {
      ...recentCreationTargets(persisted.projectCreationTargets),
      ...currentState.projectCreationTargets,
    },
    // Navigation belongs to this session, not saved settings or another device.
    appMode: currentState.appMode,
    createTarget: persistedBatch ? 'batch' : currentState.createTarget,
    prompt:
      settings.persistInputOnRestart && typeof persisted.prompt === 'string'
        ? persisted.prompt
        : '',
    inputImages,
    batchSharedImages,
    batchZoneNotice: null,
    slotValues: settings.persistInputOnRestart ? normalizeSlotValues(persisted.slotValues) : {},
    maskDraft: null,
  }
}

export function getPendingPersistedMaskDraft(): MaskDraft | null {
  return pendingPersistedMaskDraft
}

export function clearPendingPersistedMaskDraft(expected?: MaskDraft | null): void {
  if (expected === undefined || pendingPersistedMaskDraft === expected) {
    pendingPersistedMaskDraft = null
  }
}

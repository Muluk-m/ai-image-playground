import type {
  VideoAspectRatio,
  VideoDuration,
  VideoGenerationRecord,
  VideoResolution,
} from '@image-playground/shared'
import type { AppSettings, InputImage, MaskDraft, TaskParams } from '../types'
import type { AppMode } from './appPaths'
import type { PlatformGenerationRow } from './platformGenerations'

export type AppToastType = 'info' | 'success' | 'error'

export interface AppConfirmDialog {
  title: string
  message: string
  confirmText?: string
  cancelText?: string
  showCancel?: boolean
  icon?: 'info' | 'copy'
  minConfirmDelayMs?: number
  messageAlign?: 'left' | 'center'
  tone?: 'danger' | 'warning'
  action: () => void
  cancelAction?: () => void
}

/**
 * `lib/` 访问主 store 与画布工作区的依赖反转端口（ADR 0036 Wave 4）：
 * 由 `store.ts` 与 `features/canvas/lib/activeProject.ts` 在模块加载时注册，
 * 避免底层 `lib/*` 反向依赖 `store.ts` 或 `features/*` 形成循环依赖。
 */
export interface AppStoreStatePort {
  readonly appMode: AppMode
  readonly createTarget: string
  readonly settings: AppSettings
  readonly inputImages: InputImage[]
  readonly maskDraft: MaskDraft | null
  readonly platformGenerations: PlatformGenerationRow[]
  showToast: (message: string, type?: AppToastType) => void
  setConfirmDialog: (dialog: AppConfirmDialog | null) => void
  setAppMode: (mode: AppMode) => void
  setSettings: (settings: Partial<AppSettings>) => void
  setParams: (params: Partial<TaskParams>) => void
  replaceInputImages: (
    images: InputImage[],
    options?: { prompt?: string; equivalentImageIds?: Record<string, string> },
  ) => void
  setMaskDraft: (draft: MaskDraft | null) => void
  clearMaskDraft: () => void
  setPlatformGenerations: (rows: PlatformGenerationRow[]) => void
}

export interface AppStorePort {
  getState: () => AppStoreStatePort
  setState: (partial: {
    createTarget?: 'generate' | 'batch' | 'video'
    batchSharedImages?: InputImage[]
    batchZoneNotice?: null
  }) => void
  subscribe: (listener: () => void) => () => void
}

export interface VideoDraftPatch {
  readonly model: string
  readonly duration: VideoDuration
  readonly aspectRatio: VideoAspectRatio
  readonly resolution: VideoResolution
  readonly voices?: readonly string[]
}

export interface CanvasPlacementWorkspace {
  readonly ready: Promise<unknown>
  getSnapshot: () => { readonly loadFailed?: boolean }
  readonly sink: {
    place: (
      artifacts: readonly {
        artifactId: string
        taskId: string
        name: string
        dataUrl: string
        prompt?: string
        video?: {
          readonly mediaId?: string
          readonly taskId: string
          readonly outputIndex: number
          readonly generation?: VideoGenerationRecord
        }
      }[],
      options?: { isCurrent?: () => boolean },
    ) => Promise<string>
    focus: (ids: readonly string[]) => void
  }
  flush: () => Promise<boolean>
}

export interface CanvasWorkspaceProvider {
  currentWorkspace: () => CanvasPlacementWorkspace
  currentProjectId: () => string | undefined
}

let registeredStorePort: AppStorePort | null = null
let registeredCanvasProvider: CanvasWorkspaceProvider | null = null
let registeredVideoDraftApplier: ((draft: VideoDraftPatch) => void) | null = null

export function registerVideoDraftApplier(
  applier: ((draft: VideoDraftPatch) => void) | null,
): void {
  registeredVideoDraftApplier = applier
}

export function applyVideoDraftToStore(draft: VideoDraftPatch): void {
  registeredVideoDraftApplier?.(draft)
}

export function registerAppStorePort(port: AppStorePort | null): void {
  registeredStorePort = port
}

export function getAppStorePort(): AppStorePort {
  if (!registeredStorePort) {
    throw new Error('AppStorePort is not registered')
  }
  return registeredStorePort
}

/** 未注册 store 时静默忽略（保护纯单测独立运行）。 */
export function showAppToast(message: string, type: AppToastType = 'info'): void {
  registeredStorePort?.getState().showToast(message, type)
}

export function registerCanvasWorkspaceProvider(provider: CanvasWorkspaceProvider | null): void {
  registeredCanvasProvider = provider
}

export function getCanvasWorkspaceProvider(): CanvasWorkspaceProvider {
  if (!registeredCanvasProvider) {
    throw new Error('project_unavailable')
  }
  return registeredCanvasProvider
}

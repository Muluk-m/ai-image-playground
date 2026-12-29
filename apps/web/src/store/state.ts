import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { readProjectRoute } from '../features/canvas/lib/projectRoute'
import { useCanvasProjectStore } from '../features/canvas/projectStore'
import { i18next } from '../i18n'
import {
  clientProfileToApiProfile,
  DEFAULT_SETTINGS,
  getActiveApiProfile,
  normalizeSettings,
} from '../lib/apiProfiles'
import { isChangelogPath, isCliConnectPath, pathAppMode } from '../lib/appPaths'
import { registerAppStorePort } from '../lib/appStorePort'
import { deferredScopedLocalStorage, STORE_PERSIST_KEY } from '../lib/authScope'
import {
  BATCH_GENERATE_MAX,
  batchSharedAdmission,
  clearBatchSharedImagesFromDraft,
  demoteSharedImageToLoop,
  mergeDraftFromBatchMode,
  promoteLoopImageToShared,
  quickGenerateAdmission,
  removeBatchSharedImageFromDraft,
  splitDraftForBatchMode,
} from '../lib/batchGenerate'
import { channelsSettled, subscribeChannels } from '../lib/channels/channelStore'
import { updateSelectedModel } from '../lib/channels/profileSelectors'
import { getPublicChannels } from '../lib/channels/publicChannels'
import { composerMaskSession } from '../lib/composerMaskSession'
import { getReferencedImageIds, putTask, storeImage } from '../lib/db'
import { warmDirectSubmitMedia } from '../lib/directSubmitMediaCache'
import { markFeatureSeen } from '../lib/featureDiscovery'
import { deleteCachedImage } from '../lib/imageCache'
import { writeModeAddress } from '../lib/navigation/address'
import {
  isPlatformGeneration,
  refreshPlatformGeneration,
  watchPlatformGeneration,
} from '../lib/platformGenerations'
import {
  attachReferences,
  moveReference,
  referenceAdmission,
  referenceRefusalMessage,
  removeReference,
  replaceReferences,
} from '../lib/referenceDraft'
import { readRemoteGeneration } from '../lib/remoteGenerations'
import { readPendingChanges, writePendingChanges } from '../lib/sync/pending'
import { viewerOpened } from '../lib/viewerAnalytics'
import { DEFAULT_PARAMS, type TaskParams, type TaskRecord } from '../types'
import {
  clearPendingPersistedMaskDraft,
  currentSidebarExperience,
  defaultSidebarExpanded,
  getPendingPersistedMaskDraft,
  getPersistedState,
  mergePersistedState,
  orderImagesWithMaskFirst,
} from './persistence'
import type { AppState, ConfirmDialog } from './types'

export const useStore = create<AppState>()(
  persist(
    (set, get) => ({
      // Settings
      settings: { ...DEFAULT_SETTINGS },
      setSettings: (s) => set((st) => ({ settings: normalizeSettings({ ...st.settings, ...s }) })),

      // Input
      prompt: '',
      setPrompt: (prompt) => set({ prompt, batchZoneNotice: null }),
      slotValues: {},
      setSlotValues: (name, values) =>
        set((s) => ({ slotValues: { ...s.slotValues, [name]: values } })),
      inputImages: [],
      attachInputImages: (images, admission) => {
        const { prompt, inputImages, settings, maskDraft, showToast } = get()
        // 没指定准入的入口（素材库、作品「用作参考」等）按快速生成输入框那一份：逐张生成放得下 50 张。
        const base = referenceAdmission(getActiveApiProfile(settings))
        const effective = admission ?? (maskDraft ? base : quickGenerateAdmission(base))
        const result = attachReferences({ prompt, references: inputImages }, images, effective)
        if (!result.ok) {
          showToast(referenceRefusalMessage(result.reason, effective.limit), 'error')
          return null
        }
        set({ inputImages: [...result.draft.references], batchZoneNotice: null })
        warmDirectSubmitMedia(
          images.map((img) => img.dataUrl),
          { compress: !maskDraft },
        )
        return [...result.indexes]
      },
      removeInputImage: (idx) =>
        set((s) => {
          if (s.createTarget === 'batch') {
            if (idx < 0 || idx >= s.inputImages.length) return s
            return {
              inputImages: s.inputImages.filter((_, i) => i !== idx),
              batchZoneNotice: null,
            }
          }
          const shouldClearMask = s.inputImages[idx]?.id === s.maskDraft?.targetImageId
          const draft = removeReference({ prompt: s.prompt, references: s.inputImages }, idx)
          return {
            inputImages: [...draft.references],
            prompt: draft.prompt,
            batchZoneNotice: null,
            ...(shouldClearMask ? { maskDraft: null, maskEditorImageId: null } : {}),
          }
        }),
      clearInputImages: () =>
        set((s) => {
          if (s.createTarget === 'batch') {
            return {
              inputImages: [],
              maskDraft: null,
              maskEditorImageId: null,
              batchZoneNotice: null,
            }
          }
          for (const img of s.inputImages) deleteCachedImage(img.id)
          return {
            inputImages: [],
            prompt: replaceReferences({ prompt: s.prompt, references: s.inputImages }, []).prompt,
            maskDraft: null,
            maskEditorImageId: null,
            batchZoneNotice: null,
          }
        }),
      batchSharedImages: [],
      attachBatchSharedImages: (images, admission) => {
        const { batchSharedImages, settings, showToast } = get()
        const base = referenceAdmission(getActiveApiProfile(settings))
        const effective = admission ?? batchSharedAdmission(base)
        const result = attachReferences(
          { prompt: '', references: batchSharedImages },
          images,
          effective,
        )
        if (!result.ok) {
          showToast(referenceRefusalMessage(result.reason, effective.limit), 'error')
          return null
        }
        set({ batchSharedImages: [...result.draft.references], batchZoneNotice: null })
        warmDirectSubmitMedia(
          images.map((img) => img.dataUrl),
          { compress: true },
        )
        return [...result.indexes]
      },
      removeBatchSharedImage: (idx) =>
        set((s) => {
          const next = removeBatchSharedImageFromDraft({
            prompt: s.prompt,
            batchSharedImages: s.batchSharedImages,
            sharedIndex: idx,
          })
          return {
            batchSharedImages: next.batchSharedImages,
            prompt: next.prompt,
            batchZoneNotice: null,
          }
        }),
      clearBatchSharedImages: () =>
        set((s) => {
          return {
            batchSharedImages: [],
            prompt: clearBatchSharedImagesFromDraft(s.prompt),
            batchZoneNotice: null,
          }
        }),
      promoteInputImageToShared: (loopIdx) => {
        const s = get()
        const mergeLimit = referenceAdmission(getActiveApiProfile(s.settings)).limit
        const result = promoteLoopImageToShared({
          inputImages: s.inputImages,
          batchSharedImages: s.batchSharedImages,
          loopIndex: loopIdx,
          mergeLimit,
        })
        if (!result.ok) {
          if (result.reason === 'overflow') {
            s.showToast(referenceRefusalMessage('overflow', Math.max(0, mergeLimit - 1)), 'error')
          }
          return null
        }
        set({
          inputImages: result.inputImages,
          batchSharedImages: result.batchSharedImages,
        })
        return {
          sharedIndex: result.sharedIndex,
          mentionIndex: result.mentionIndex,
          image: result.movedImage,
        }
      },
      demoteSharedImageToInput: (sharedIdx) => {
        const s = get()
        const result = demoteSharedImageToLoop({
          prompt: s.prompt,
          inputImages: s.inputImages,
          batchSharedImages: s.batchSharedImages,
          sharedIndex: sharedIdx,
        })
        if (!result.ok) {
          if (result.reason === 'overflow') {
            s.showToast(referenceRefusalMessage('overflow', BATCH_GENERATE_MAX), 'error')
          }
          return null
        }
        set({
          inputImages: result.inputImages,
          batchSharedImages: result.batchSharedImages,
          prompt: result.prompt,
        })
        return { image: result.movedImage, hadCitation: result.hadCitation }
      },
      batchZoneNotice: null,
      setBatchZoneNotice: (batchZoneNotice) => set({ batchZoneNotice }),
      undoBatchZoneNotice: () => {
        const current = get()
        if (!current.batchZoneNotice) return
        const { prompt, inputImages, batchSharedImages, createTarget, maskDraft } =
          current.batchZoneNotice.snapshot
        if (createTarget && createTarget !== current.createTarget) {
          get().setCreateTarget(createTarget)
        }
        set({
          prompt,
          inputImages: [...inputImages],
          batchSharedImages: [...batchSharedImages],
          batchZoneNotice: null,
        })
        if (maskDraft !== undefined) {
          get().setMaskDraft(maskDraft)
        }
      },
      replaceInputImages: (imgs, options) =>
        set((s) => {
          if (s.createTarget === 'batch' && options?.prompt === undefined) {
            return {
              inputImages: [...imgs],
              batchZoneNotice: null,
            }
          }
          const keepsMask =
            Boolean(s.maskDraft) && imgs.some((img) => img.id === s.maskDraft?.targetImageId)
          const references = keepsMask
            ? orderImagesWithMaskFirst(imgs, s.maskDraft?.targetImageId)
            : imgs
          const draft = replaceReferences(
            { prompt: s.prompt, references: s.inputImages },
            references,
            options,
          )
          return {
            inputImages: [...draft.references],
            prompt: draft.prompt,
            batchZoneNotice: null,
            ...(s.maskDraft && !keepsMask ? { maskDraft: null, maskEditorImageId: null } : {}),
          }
        }),
      moveInputImage: (fromIdx, toIdx) =>
        set((s) => {
          const maskTargetImageId = s.maskDraft?.targetImageId
          // 被遮的那张钉在第一位：它自己不能挪，别的也插不到它前面去。
          if (maskTargetImageId && s.inputImages[fromIdx]?.id === maskTargetImageId) return s
          const pinned =
            maskTargetImageId && s.inputImages.some((img) => img.id === maskTargetImageId) ? 1 : 0
          const draft = moveReference(
            { prompt: s.prompt, references: s.inputImages },
            fromIdx,
            Math.max(pinned, toIdx),
          )
          if (draft.references === s.inputImages) return s
          return { inputImages: [...draft.references], prompt: draft.prompt }
        }),
      maskDraft: null,
      setMaskDraft: (maskDraft) => {
        clearPendingPersistedMaskDraft()
        // 遮罩编辑只面向普通单次生图坐标系：批量模式下创建遮罩时先切回普通模式并合并两区。
        if (maskDraft && get().createTarget === 'batch') {
          get().setCreateTarget('generate')
        }
        set((s) => {
          const draft = replaceReferences(
            { prompt: s.prompt, references: s.inputImages },
            orderImagesWithMaskFirst(s.inputImages, maskDraft?.targetImageId),
          )
          return { maskDraft, inputImages: [...draft.references], prompt: draft.prompt }
        })
        if (maskDraft && !maskDraft.maskImageId) {
          void storeImage(maskDraft.maskDataUrl, 'mask')
            .then((maskImageId) => {
              // 存盘期间遮罩换过或清掉了，就别把旧的写回去。
              if (get().maskDraft !== maskDraft) return
              set({ maskDraft: { ...maskDraft, maskImageId } })
            })
            .catch(() => {
              if (get().maskDraft !== maskDraft) return
              get().showToast(i18next.t('mask.persistFailed', { ns: 'store' }), 'error')
            })
        }
      },
      clearMaskDraft: () => {
        clearPendingPersistedMaskDraft()
        set({ maskDraft: null })
      },
      maskEditorImageId: null,
      setMaskEditorImageId: (maskEditorImageId) => {
        if (maskEditorImageId && get().createTarget === 'batch') {
          get().setCreateTarget('generate')
        }
        // 这是 composer 的入口：会话一律换成 composer 自己那份，否则保存会写到别人那里去。
        set({
          maskEditorImageId,
          maskEditorSession: maskEditorImageId ? composerMaskSession(maskEditorImageId) : null,
        })
      },
      maskEditorSession: null,
      openMaskEditorSession: (imageId, maskEditorSession) => {
        set({ maskEditorImageId: imageId, maskEditorSession })
      },

      // Params
      params: { ...DEFAULT_PARAMS },
      setParams: (p) =>
        set((s) => ({ params: { ...s.params, ...p, moderation: DEFAULT_PARAMS.moderation } })),

      // Tasks
      tasks: [],
      setTasks: (tasks) => set(() => ({ tasks })),
      platformGenerations: [],
      setPlatformGenerations: (platformGenerations) => set(() => ({ platformGenerations })),

      // Search & Filter
      searchQuery: '',
      setSearchQuery: (searchQuery) => set({ searchQuery }),
      filterStatus: 'all',
      setFilterStatus: (filterStatus) => set({ filterStatus }),
      filterFavorite: false,
      setFilterFavorite: (filterFavorite) => set({ filterFavorite }),

      // Selection
      selectedTaskIds: [],
      setSelectedTaskIds: (updater) =>
        set((s) => ({
          selectedTaskIds: typeof updater === 'function' ? updater(s.selectedTaskIds) : updater,
        })),
      toggleTaskSelection: (id, force) =>
        set((s) => {
          const isSelected = s.selectedTaskIds.includes(id)
          const shouldSelect = force !== undefined ? force : !isSelected
          if (shouldSelect === isSelected) return s
          return {
            selectedTaskIds: shouldSelect
              ? [...s.selectedTaskIds, id]
              : s.selectedTaskIds.filter((x) => x !== id),
          }
        }),
      clearSelection: () => set({ selectedTaskIds: [] }),

      // UI
      detailTaskId: null,
      setDetailTaskId: (detailTaskId) => {
        viewerOpened('detail', detailTaskId)
        set({ detailTaskId })
        if (detailTaskId) {
          const local = get().tasks.find((task) => task.id === detailTaskId)
          void hydratePlatformGeneration(local?.bffRequestId ?? detailTaskId)
        }
      },
      lightboxImageId: null,
      lightboxImageList: [],
      setLightboxImageId: (lightboxImageId, list) => {
        // 左右翻页不计作新开灯箱。
        viewerOpened('lightbox', get().lightboxImageId ? null : lightboxImageId)
        set({
          lightboxImageId,
          lightboxImageList: list ?? (lightboxImageId ? [lightboxImageId] : []),
        })
      },
      // 项目地址（`/p/<项目>`）由项目导航切到画布；其余地址与 `/` 都落在创作入口，不先闪一下画布。
      appMode:
        pathAppMode(globalThis.location?.pathname ?? '/') ??
        (readProjectRoute(globalThis.location?.pathname ?? '/') !== null ? 'canvas' : 'image'),
      setAppMode: (appMode) => {
        set({ appMode, sidebarExpanded: null })
        // 模式没变时订阅者不会改地址；从辅助页点当前入口也要回到工作区。
        const pathname = globalThis.location?.pathname ?? ''
        if (isChangelogPath(pathname) || isCliConnectPath(pathname))
          writeModeAddress(appMode, useCanvasProjectStore.getState().activeId)
      },
      createTarget: 'generate',
      batchGenerate: false,
      setBatchGenerate: (batchGenerate) => set({ batchGenerate }),
      creationSelections: {},
      projectCreationTargets: {},
      setCreateTarget: (createTarget) => {
        const state = get()
        if (createTarget === state.createTarget) return
        const isDirect = (target: AppState['createTarget']) =>
          target === 'generate' || target === 'batch'
        const key = isDirect(state.createTarget) ? 'generate' : 'chat'
        const nextKey = isDirect(createTarget) ? 'generate' : 'chat'
        const profile = getActiveApiProfile(state.settings)
        // Text/references are shared. Only model selection and parameters belong to a mode.
        // Video parameters live in useVideoStore and never overwrite either image selection.
        const selections =
          state.createTarget === 'video'
            ? { ...state.creationSelections }
            : {
                ...state.creationSelections,
                [key]: {
                  params: state.params,
                  profileId: profile.id,
                  model: clientProfileToApiProfile(profile).model,
                },
              }
        const candidate = createTarget === 'video' ? undefined : selections[nextKey]
        const savedProfile =
          candidate?.profileId && state.settings.profiles.find((p) => p.id === candidate.profileId)
        // 清单还没到时，档案可能还没注入，这次选择先留着。
        // 清单到了、档案不在了或模型已经不在上面，才算这次选择作废。
        const catalogPending = !channelsSettled()
        const waitingForCatalog = Boolean(candidate?.profileId && !savedProfile && catalogPending)
        const models = savedProfile ? clientProfileToApiProfile(savedProfile).models : undefined
        const saved =
          candidate &&
          (waitingForCatalog ||
            !candidate.profileId ||
            (savedProfile && (models === undefined || models.includes(candidate.model))))
            ? candidate
            : undefined
        if (candidate && !saved) delete selections[nextKey]

        // 切入「批量生图」：提示词里已 `@` 引用的图自动归入共用参考，并记录可撤销快照；
        // 离开「批量生图」：把共用参考合并回普通参考图条，保持引用不丢。
        let draftPatch: Partial<AppState> = { batchZoneNotice: null }
        if (createTarget === 'batch') {
          const split = splitDraftForBatchMode({
            prompt: state.prompt,
            inputImages: state.inputImages,
            batchSharedImages: state.batchSharedImages,
            mergeLimit: referenceAdmission(profile).limit,
          })
          if (!split.ok) {
            state.showToast(referenceRefusalMessage('overflow', split.maxShared), 'error')
            return
          }
          markFeatureSeen('composer.batchMode')
          draftPatch = {
            prompt: split.prompt,
            inputImages: split.inputImages,
            batchSharedImages: split.batchSharedImages,
            maskDraft: null,
            maskEditorImageId: null,
            batchZoneNotice:
              split.promotedImages.length > 0
                ? {
                    message: i18next.t('batch.autoPromotedOnSwitch', {
                      ns: 'composer',
                      count: split.promotedImages.length,
                    }),
                    snapshot: {
                      prompt: state.prompt,
                      inputImages: [...state.inputImages],
                      batchSharedImages: [...state.batchSharedImages],
                      createTarget: state.createTarget,
                      maskDraft: state.maskDraft,
                    },
                  }
                : null,
          }
        } else if (state.createTarget === 'batch') {
          const merged = mergeDraftFromBatchMode({
            prompt: state.prompt,
            inputImages: state.inputImages,
            batchSharedImages: state.batchSharedImages,
          })
          draftPatch = {
            prompt: merged.prompt,
            inputImages: merged.inputImages,
            batchSharedImages: [],
            batchZoneNotice: null,
          }
        }

        set({
          createTarget,
          creationSelections: selections,
          ...draftPatch,
          ...(saved ? { params: saved.params } : {}),
          ...(saved?.profileId && savedProfile
            ? {
                settings: {
                  ...state.settings,
                  activeProfileId: saved.profileId,
                  profiles: state.settings.profiles.map((p) =>
                    p.id === saved.profileId
                      ? updateSelectedModel(p, saved.model, getPublicChannels())
                      : p,
                  ),
                },
              }
            : {}),
        })
      },
      sidebarExpanded: null,
      toggleSidebar: () =>
        set((s) => ({
          sidebarExpanded: !(
            s.sidebarExpanded ?? defaultSidebarExpanded(s.appMode, currentSidebarExperience())
          ),
        })),
      pendingCanvasImages: [],
      queueCanvasImages: (dataUrls) =>
        set((s) => ({ pendingCanvasImages: [...s.pendingCanvasImages, ...dataUrls] })),
      consumeCanvasImages: () => {
        const pending = get().pendingCanvasImages
        if (pending.length > 0) set({ pendingCanvasImages: [] })
        return pending
      },
      showSettings: false,
      setShowSettings: (showSettings) => {
        set({ showSettings })
      },
      inspirationCoachDismissed: false,
      dismissInspirationCoach: () => set({ inspirationCoachDismissed: true }),
      libraryCoachDismissed: false,
      dismissLibraryCoach: () => set({ libraryCoachDismissed: true }),
      libraryPanelOpened: false,
      markLibraryPanelOpened: () => set({ libraryPanelOpened: true }),
      assetHintShown: false,
      markAssetHintShown: () => set({ assetHintShown: true }),
      pinnedInspirationIds: [],
      toggleInspirationPin: (id) =>
        set((st) => {
          const exists = st.pinnedInspirationIds.includes(id)
          return {
            pinnedInspirationIds: exists
              ? st.pinnedInspirationIds.filter((x) => x !== id)
              : [id, ...st.pinnedInspirationIds],
          }
        }),

      // Toast
      toast: null,
      showToast: (message, type = 'info') => {
        set({ toast: { message, type } })
        setTimeout(() => {
          set((s) => (s.toast?.message === message ? { toast: null } : s))
        }, 3000)
      },

      // Confirm
      confirmDialog: null,
      setConfirmDialog: (confirmDialog) => {
        set({ confirmDialog })
      },
    }),
    {
      name: STORE_PERSIST_KEY,
      storage: createJSONStorage(() => deferredScopedLocalStorage),
      version: 2,
      // v0 → v1：防改写默认值翻转为开启。v0 里 no_rewrite=false 是只上线过数小时的
      // 旧默认值而非用户主动选择，一次性抬升为 true；之后的显式关闭会随 v1 持久化保留。
      // v1 → v2：回车即发送翻转为默认开启。旧默认 enterSubmit=false 绝大多数人从没碰过，
      // 和对话输入框（回车发送）不一致；一次性抬升，之后在设置里显式关掉的会随 v2 保留。
      migrate: (persisted, version) => {
        const p = persisted as { params?: TaskParams; settings?: { enterSubmit?: boolean } } | null
        if (version < 1 && p?.params) p.params = { ...p.params, no_rewrite: true }
        if (version < 2 && p?.settings) {
          p.settings = { ...p.settings, enterSubmit: true }
          // 设置跨设备整份 LWW：不标脏，服务端那份旧的 false 会在下一轮把它压回去。
          writePendingChanges({ ...readPendingChanges(), settingsUpdatedAt: Date.now() })
        }
        return p
      },
      partialize: getPersistedState,
      merge: mergePersistedState,
    },
  ),
)

registerAppStorePort(useStore)

subscribeChannels(() => {
  if (!channelsSettled()) return
  const current = useStore.getState().settings
  const next = normalizeSettings(current)
  if (next !== current) useStore.setState({ settings: next })
})

/**
 * 孤图判断要异步读库，判断完到真删之间新任务可能已经用上同一张图：真删之前再按此刻的
 * 任务列表和输入框同步核一遍，被用上的留着。
 */
export function referencedNow(imageId: string): boolean {
  const { tasks, inputImages, batchSharedImages, maskDraft } = useStore.getState()
  if (inputImages.some((image) => image.id === imageId)) return true
  if (batchSharedImages.some((image) => image.id === imageId)) return true
  if (maskDraft && (maskDraft.targetImageId === imageId || maskDraft.maskImageId === imageId)) {
    return true
  }
  return tasks.some(
    (task) =>
      task.inputImageIds?.includes(imageId) ||
      task.maskImageId === imageId ||
      task.maskTargetImageId === imageId ||
      task.outputImages?.includes(imageId) ||
      task.transparentOriginalImages?.includes(imageId),
  )
}

export async function imageIdsInUse(tasks: readonly TaskRecord[]): Promise<Set<string>> {
  const ids = await getReferencedImageIds(tasks)
  const { inputImages, batchSharedImages, maskDraft } = useStore.getState()
  for (const image of inputImages) ids.add(image.id)
  for (const image of batchSharedImages) ids.add(image.id)
  for (const draft of [maskDraft, getPendingPersistedMaskDraft()]) {
    if (!draft) continue
    ids.add(draft.targetImageId)
    if (draft.maskImageId) ids.add(draft.maskImageId)
  }
  return ids
}

/** 弹确认框并等结果；被别的弹窗顶掉、关掉或 signal 中止都算取消。 */
export function confirmDialogAsync(
  dialog: Omit<ConfirmDialog, 'action' | 'cancelAction'>,
  signal?: AbortSignal,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    let unsubscribe: (() => void) | undefined
    const finish = (confirmed: boolean) => {
      if (settled) return
      settled = true
      unsubscribe?.()
      signal?.removeEventListener('abort', abort)
      if (useStore.getState().confirmDialog === shown) useStore.getState().setConfirmDialog(null)
      resolve(confirmed)
    }
    const abort = () => finish(false)
    const shown: ConfirmDialog = {
      ...dialog,
      action: () => finish(true),
      cancelAction: () => finish(false),
    }
    if (signal?.aborted) {
      resolve(false)
      return
    }
    signal?.addEventListener('abort', abort, { once: true })
    useStore.getState().setConfirmDialog(shown)
    unsubscribe = useStore.subscribe((state) => {
      if (state.confirmDialog !== shown) finish(false)
    })
  })
}

export function updateTaskInStore(taskId: string, patch: Partial<TaskRecord>) {
  const { tasks, setTasks } = useStore.getState()
  const updated = tasks.map((t) => (t.id === taskId ? { ...t, ...patch } : t))
  setTasks(updated)
  const task = updated.find((t) => t.id === taskId)
  if (task) {
    void putTask(task).catch((error) => {
      // 原任务号仍在内存里，不能让磁盘写入失败触发另一笔生成。
      console.error('[tasks] failed to persist task update', taskId, error)
    })
  }
}

/** 一次改多条，只写一次 store。 */
export function updateTasksInStore(patches: ReadonlyMap<string, Partial<TaskRecord>>) {
  if (!patches.size) return
  const { tasks, setTasks } = useStore.getState()
  const changed: TaskRecord[] = []
  setTasks(
    tasks.map((task) => {
      const patch = patches.get(task.id)
      if (!patch) return task
      const next = { ...task, ...patch }
      changed.push(next)
      return next
    }),
  )
  for (const task of changed) {
    void putTask(task).catch((error) => {
      console.error('[tasks] failed to persist task update', task.id, error)
    })
  }
}

/** 只读过列表的平台记录只有封面一张；展开详情时才去补齐全部产出。补到的写回缓存，不写进本机任务。 */
const hydratingGenerations = new Set<string>()
async function hydratePlatformGeneration(id: string) {
  const state = useStore.getState()
  const row = state.platformGenerations.find((item) => item.id === id)
  const localRequest = state.tasks.some((task) => task.bffRequestId === id)
  if (
    (!isPlatformGeneration(id) && !localRequest) ||
    (row &&
      'outputs' in row.record &&
      (row.record.status === 'failed' ||
        row.record.status === 'cancelled' ||
        (row.record.status === 'completed' &&
          row.record.archiveStatus === 'ready' &&
          row.record.outputs.length > 0))) ||
    hydratingGenerations.has(id)
  )
    return
  hydratingGenerations.add(id)
  try {
    const detail = await readRemoteGeneration(id)
    if (!detail) return
    await refreshPlatformGeneration(detail)
    // 平台还在跑：这一份补不齐，交给轮询收尾，下次展开也要重读。
    if (detail.status === 'queued' || detail.status === 'in_progress') watchPlatformGeneration(id)
  } finally {
    hydratingGenerations.delete(id)
  }
}

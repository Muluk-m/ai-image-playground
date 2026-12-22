import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { describeError, i18next, UserFacingError } from '../i18n'
import { DEFAULT_SETTINGS, mergeImportedSettings, normalizeSettings } from '../lib/apiProfiles'
import { accountScope, isUserStorageScope } from '../lib/authScope'
import { isClientCapabilityEnabled } from '../lib/clientCapabilities'
import {
  clearImages,
  clearTasks as dbClearTasks,
  deleteImage,
  deleteTask,
  getAllImageIds,
  getAllImages,
  getAllTasks,
  getImageThumbnail,
  getReferencedImageIds,
  putImage,
  putImageThumbnail,
  putTask,
} from '../lib/db'
import { bytesToDataUrl as sharedBytesToDataUrl } from '../lib/imageApiShared'
import {
  cacheImage,
  cacheThumbnail,
  clearImageCaches,
  scheduleThumbnailBackfill,
} from '../lib/imageCache'
import { dropSettledPlatformGenerations } from '../lib/platformGenerations'
import { deleteRemoteGenerationsMatching } from '../lib/remoteGenerations'
import { DEFAULT_PARAMS, type ExportData, type TaskRecord } from '../types'
import { useStore } from './state'
import type { ClearOptions, ExportOptions, ImportOptions } from './types'

/** 清空全部不看本机时钟（可能偏慢，会漏掉最近的）：用接口接受的最大时间，以平台执行那一刻为准。 */
const NO_UPPER_BOUND = Date.UTC(9999, 11, 31, 23, 59, 59, 999)

/** 登录并开了云同步时，作品的权威在平台：只清本机，刷新又会回来。 */
export function worksLiveInCloud(): boolean {
  return isUserStorageScope() && isClientCapabilityEnabled('accounts:sync')
}

/** 清空数据。作品在云端时连云端一起删；云端没删成就什么都不动，免得看着清了、刷新又回来。 */
export async function clearData(options: ClearOptions = { clearConfig: true, clearTasks: true }) {
  const {
    setTasks,
    clearInputImages,
    clearBatchSharedImages,
    setBatchZoneNotice,
    clearMaskDraft,
    setSettings,
    setParams,
    showToast,
  } = useStore.getState()

  try {
    const sameAccount = accountScope()
    const clearingCloudWorks = Boolean(options.clearTasks && worksLiveInCloud())
    // 必须在等云端删除之前记下：等待期间刚完成的本机任务不能被当成清除前已结束。
    const started = clearingCloudWorks ? await readLocalTasks() : null
    if (clearingCloudWorks && !sameAccount()) return
    const imageIdsAtStart = clearingCloudWorks ? new Set(await getAllImageIds()) : null
    if (clearingCloudWorks && !sameAccount()) return
    if (clearingCloudWorks) {
      const deleted = await deleteRemoteGenerationsMatching({ until: NO_UPPER_BOUND })
      if (!sameAccount()) return
      if (!deleted) {
        showToast(i18next.t('toast.taskDeleteFailed', { ns: 'store' }), 'error')
        return
      }
      await dropSettledPlatformGenerations()
      if (!sameAccount()) return
    }
    if (options.clearTasks) {
      // 云同步确认框承诺「生成中的会保留」：平台缓存已留下 running 记录，本机任务和参考图也要留下。
      // 未登录或未开同步时确认框写的是本机所选数据不可恢复，仍整表清空。
      if (clearingCloudWorks) {
        if (!sameAccount() || !started || !imageIdsAtStart) return
        await clearSettledLocalWorks(started, imageIdsAtStart, sameAccount)
        if (!sameAccount()) return
      } else {
        await dbClearTasks()
        await clearImages()
        setTasks([])
      }
      clearImageCaches()
      clearInputImages()
      clearBatchSharedImages()
      setBatchZoneNotice(null)
      clearMaskDraft()
    }

    if (options.clearConfig) {
      setSettings({ ...DEFAULT_SETTINGS })
      setParams({ ...DEFAULT_PARAMS })
    }

    showToast(i18next.t('toast.dataCleared', { ns: 'store' }), 'success')
  } catch {
    showToast(i18next.t('common.fallback', { ns: 'errors' }), 'error')
  }
}

function taskReferencedImageIds(task: TaskRecord): string[] {
  return [
    ...(task.inputImageIds || []),
    ...(task.maskImageId ? [task.maskImageId] : []),
    ...(task.maskTargetImageId ? [task.maskTargetImageId] : []),
    ...(task.outputImages || []),
    ...(task.transparentOriginalImages || []),
  ]
}

function latestTasksById(
  memory: readonly TaskRecord[],
  persisted: readonly TaskRecord[],
): Map<string, TaskRecord> {
  const byId = new Map<string, TaskRecord>()
  for (const task of persisted) byId.set(task.id, task)
  // 内存是当前会话的事实源：落盘的 putTask 是 fire-and-forget，完成态可能还没写下去。
  for (const task of memory) byId.set(task.id, task)
  return byId
}

function collectRunningIds(
  memory: readonly TaskRecord[],
  persisted: readonly TaskRecord[],
): Set<string> {
  const ids = new Set<string>()
  for (const task of memory) {
    if (task.status === 'running') ids.add(task.id)
  }
  for (const task of persisted) {
    if (task.status === 'running') ids.add(task.id)
  }
  return ids
}

function orderedKeptTasks(
  memory: readonly TaskRecord[],
  persisted: readonly TaskRecord[],
  keepIds: ReadonlySet<string>,
): TaskRecord[] {
  const byId = latestTasksById(memory, persisted)
  const kept: TaskRecord[] = []
  const seen = new Set<string>()
  for (const task of memory) {
    if (!keepIds.has(task.id) || seen.has(task.id)) continue
    kept.push(byId.get(task.id) ?? task)
    seen.add(task.id)
  }
  for (const task of persisted) {
    if (!keepIds.has(task.id) || seen.has(task.id)) continue
    kept.push(byId.get(task.id) ?? task)
    seen.add(task.id)
  }
  return kept
}

async function readLocalTasks(): Promise<{ memory: TaskRecord[]; persisted: TaskRecord[] }> {
  const persisted = await getAllTasks()
  return { memory: useStore.getState().tasks, persisted }
}

function settledIdsAtStart(
  memory: readonly TaskRecord[],
  persisted: readonly TaskRecord[],
): Set<string> {
  const running = collectRunningIds(memory, persisted)
  const ids = new Set<string>()
  for (const task of memory) {
    if (!running.has(task.id)) ids.add(task.id)
  }
  for (const task of persisted) {
    if (!running.has(task.id)) ids.add(task.id)
  }
  return ids
}

function remainingTasks(
  memory: readonly TaskRecord[],
  persisted: readonly TaskRecord[],
  dropIds: ReadonlySet<string>,
): TaskRecord[] {
  const keepIds = new Set<string>()
  for (const task of memory) {
    if (!dropIds.has(task.id) || task.status === 'running') keepIds.add(task.id)
  }
  for (const task of persisted) {
    if (!dropIds.has(task.id) || task.status === 'running') keepIds.add(task.id)
  }
  return orderedKeptTasks(memory, persisted, keepIds)
}

async function currentReferencedImageIds(dropIds: ReadonlySet<string>): Promise<Set<string>> {
  const persisted = await getAllTasks()
  const memory = useStore.getState().tasks
  return getReferencedImageIds(remainingTasks(memory, persisted, dropIds))
}

async function clearSettledLocalWorks(
  started: { memory: TaskRecord[]; persisted: TaskRecord[] },
  imageIdsAtStart: ReadonlySet<string>,
  sameAccount: () => boolean,
): Promise<void> {
  const dropIds = settledIdsAtStart(started.memory, started.persisted)
  const droppedImageIds = new Set(
    [...latestTasksById(started.memory, started.persisted).values()]
      .filter((task) => dropIds.has(task.id))
      .flatMap(taskReferencedImageIds),
  )

  if (!sameAccount()) return
  const beforeDelete = await readLocalTasks()
  if (!sameAccount()) return
  const latestBeforeDelete = latestTasksById(beforeDelete.memory, beforeDelete.persisted)
  await Promise.all(
    [...dropIds]
      .filter((id) => latestBeforeDelete.get(id)?.status !== 'running')
      .map((id) => deleteTask(id)),
  )

  if (!sameAccount()) return
  const beforeWrite = await readLocalTasks()
  if (!sameAccount()) return
  const persistedById = new Map(beforeWrite.persisted.map((task) => [task.id, task]))
  // 只把内存里已经结束、或尚未落盘的保留任务写回去，避免用旧的 running 快照盖掉刚完成的记录。
  await Promise.all(
    remainingTasks(beforeWrite.memory, beforeWrite.persisted, dropIds).map((task) => {
      const current = useStore.getState().tasks.find((item) => item.id === task.id) ?? task
      const stored = persistedById.get(task.id)
      if (current.status !== 'running' || !stored) return putTask(current)
      return Promise.resolve()
    }),
  )

  if (!sameAccount()) return
  const persistedForImages = await getAllTasks()
  const memoryForImages = useStore.getState().tasks
  const remaining = remainingTasks(memoryForImages, persistedForImages, dropIds)
  const referenced = await currentReferencedImageIds(dropIds)
  if (!sameAccount()) return
  // 只删被丢掉任务引用、且此刻已无任务或素材库等记录引用的图。
  await Promise.all(
    [...droppedImageIds].filter((id) => !referenced.has(id)).map((id) => deleteImage(id)),
  )
  if (!remaining.some((task) => task.status === 'running')) {
    const imageIds = await getAllImageIds()
    if (!sameAccount()) return
    const stillReferenced = await currentReferencedImageIds(dropIds)
    if (!sameAccount()) return
    // 只清开始前就在库里的无主图；清除期间新写入、尚未建立引用的图片留下。
    await Promise.all(
      imageIds
        .filter((id) => imageIdsAtStart.has(id) && !stillReferenced.has(id))
        .map((id) => deleteImage(id)),
    )
  }

  if (!sameAccount()) return
  const persisted = await getAllTasks()
  const memory = useStore.getState().tasks
  if (!sameAccount()) return
  useStore.getState().setTasks(remainingTasks(memory, persisted, dropIds))
}

/** 从 dataUrl 解析出 MIME 扩展名和二进制数据 */
function dataUrlToBytes(dataUrl: string): { ext: string; bytes: Uint8Array } {
  const match = dataUrl.match(/^data:image\/(\w+);base64,/)
  const ext = match?.[1] ?? 'png'
  const b64 = dataUrl.replace(/^data:[^;]+;base64,/, '')
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return { ext, bytes }
}

/** 将二进制数据还原为 dataUrl。chunked 编码委托 imageApiShared，防大图 stack overflow。 */
function bytesToDataUrl(bytes: Uint8Array, filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? 'png'
  const mimeMap: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
  }
  return sharedBytesToDataUrl(bytes, mimeMap[ext] ?? 'image/png')
}

function formatExportFileTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
}

export async function exportData(
  options: ExportOptions = { exportConfig: true, exportTasks: true },
) {
  try {
    const tasks = options.exportTasks ? await getAllTasks() : []
    const images = options.exportTasks ? await getAllImages() : []
    const { settings } = useStore.getState()
    const exportedAt = Date.now()
    const imageCreatedAtFallback = new Map<string, number>()

    if (options.exportTasks) {
      for (const task of tasks) {
        for (const id of [
          ...(task.inputImageIds || []),
          ...(task.maskImageId ? [task.maskImageId] : []),
          ...(task.outputImages || []),
        ]) {
          const prev = imageCreatedAtFallback.get(id)
          if (prev == null || task.createdAt < prev) {
            imageCreatedAtFallback.set(id, task.createdAt)
          }
        }
      }
    }

    const imageFiles: ExportData['imageFiles'] = {}
    const thumbnailFiles: NonNullable<ExportData['thumbnailFiles']> = {}
    const zipFiles: Record<string, Uint8Array | [Uint8Array, { mtime: Date }]> = {}

    if (options.exportTasks) {
      for (const img of images) {
        const { ext, bytes } = dataUrlToBytes(img.dataUrl)
        const path = `images/${img.id}.${ext}`
        const createdAt = img.createdAt ?? imageCreatedAtFallback.get(img.id) ?? exportedAt
        imageFiles[img.id] = {
          path,
          createdAt,
          source: img.source,
          width: img.width,
          height: img.height,
        }
        zipFiles[path] = [bytes, { mtime: new Date(createdAt) }]

        const thumbnail = await getImageThumbnail(img.id)
        if (thumbnail?.thumbnailDataUrl) {
          const { ext: thumbnailExt, bytes: thumbnailBytes } = dataUrlToBytes(
            thumbnail.thumbnailDataUrl,
          )
          const thumbnailPath = `thumbnails/${img.id}.${thumbnailExt}`
          imageFiles[img.id].width = imageFiles[img.id].width ?? thumbnail.width
          imageFiles[img.id].height = imageFiles[img.id].height ?? thumbnail.height
          thumbnailFiles[img.id] = {
            path: thumbnailPath,
            width: thumbnail.width,
            height: thumbnail.height,
            thumbnailVersion: thumbnail.thumbnailVersion,
          }
          zipFiles[thumbnailPath] = [thumbnailBytes, { mtime: new Date(createdAt) }]
          cacheThumbnail(img.id, {
            dataUrl: thumbnail.thumbnailDataUrl,
            width: thumbnail.width,
            height: thumbnail.height,
            thumbnailVersion: thumbnail.thumbnailVersion,
          })
        }
      }
    }

    const manifest: ExportData = {
      version: 3,
      exportedAt: new Date(exportedAt).toISOString(),
    }

    if (options.exportConfig) {
      // 只导出使用习惯。平台渠道由服务端清单注入，不把模型选择写成可导入的密钥配置。
      const {
        profiles: _profiles,
        activeProfileId: _active,
        ...preferences
      } = normalizeSettings(settings)
      manifest.settings = { ...preferences, profiles: [], activeProfileId: '' }
    }
    if (options.exportTasks) {
      manifest.tasks = tasks
      manifest.imageFiles = imageFiles
      manifest.thumbnailFiles = thumbnailFiles
    }

    zipFiles['manifest.json'] = [
      strToU8(JSON.stringify(manifest, null, 2)),
      { mtime: new Date(exportedAt) },
    ]

    const zipped = zipSync(zipFiles, { level: 6 })
    const blob = new Blob([zipped.buffer as ArrayBuffer], { type: 'application/zip' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `image-playground-${formatExportFileTime(new Date(exportedAt))}.zip`
    a.click()
    URL.revokeObjectURL(url)
    useStore.getState().showToast(i18next.t('toast.exported', { ns: 'store' }), 'success')
  } catch (e) {
    useStore
      .getState()
      .showToast(
        i18next.t('toast.exportFailed', { ns: 'store', reason: describeError(e) }),
        'error',
      )
  }
}

export async function importData(
  file: File,
  options: ImportOptions = { importConfig: true, importTasks: true },
): Promise<boolean> {
  try {
    const buffer = await file.arrayBuffer()
    const unzipped = unzipSync(new Uint8Array(buffer))

    const manifestBytes = unzipped['manifest.json']
    if (!manifestBytes)
      throw new UserFacingError(i18next.t('error.manifestMissing', { ns: 'store' }))

    const data: ExportData = JSON.parse(strFromU8(manifestBytes))

    const importedImageIds: string[] = []
    if (options.importTasks && data.tasks && data.imageFiles) {
      // 还原图片
      for (const [id, info] of Object.entries(data.imageFiles)) {
        const bytes = unzipped[info.path]
        if (!bytes) continue
        const dataUrl = bytesToDataUrl(bytes, info.path)
        await putImage({
          id,
          dataUrl,
          createdAt: info.createdAt,
          source: info.source,
          width: info.width,
          height: info.height,
        })
        cacheImage(id, dataUrl)
        importedImageIds.push(id)
      }

      for (const [id, info] of Object.entries(data.thumbnailFiles ?? {})) {
        const bytes = unzipped[info.path]
        if (!bytes) continue
        const thumbnailDataUrl = bytesToDataUrl(bytes, info.path)
        await putImageThumbnail({
          id,
          thumbnailDataUrl,
          width: info.width,
          height: info.height,
          thumbnailVersion: info.thumbnailVersion,
        })
        cacheThumbnail(id, {
          dataUrl: thumbnailDataUrl,
          width: info.width,
          height: info.height,
          thumbnailVersion: info.thumbnailVersion,
        })
      }

      for (const task of data.tasks) {
        await putTask(task)
      }

      const tasks = await getAllTasks()
      useStore.getState().setTasks(tasks)
      scheduleThumbnailBackfill(importedImageIds)
    }

    if (options.importConfig && data.settings) {
      const state = useStore.getState()
      state.setSettings(mergeImportedSettings(state.settings, data.settings))
    }

    let msg = i18next.t('toast.imported', { ns: 'store' })
    if (options.importTasks && data.tasks) {
      msg = i18next.t('toast.importedTasks', { ns: 'store', count: data.tasks.length })
    } else if (options.importConfig && data.settings) {
      msg = i18next.t('toast.importedConfig', { ns: 'store' })
    }

    useStore.getState().showToast(msg, 'success')
    return true
  } catch (e) {
    useStore
      .getState()
      .showToast(
        i18next.t('toast.importFailed', { ns: 'store', reason: describeError(e) }),
        'error',
      )
    return false
  }
}

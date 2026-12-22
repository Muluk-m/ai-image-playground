import { FAVORITES_KEY, scopedStorageName } from './authScope'
import { getAllTasks, getCachedGenerations } from './db'
import { favoritesMigrated, readFavorites, writeFavorites } from './favoriteState'
import { confirmPlatformFavorites } from './platformGenerations'
import { isGenerationId, reportFavoritesSynced, setRemoteFavorites } from './remoteGenerations'

/**
 * 把旧版只存在本机的收藏读进清单，每个账号在这个浏览器里只做一次。直接读盘而不看内存：
 * 读盘失败就不算做过，下次再来，不能把「没读到」当成「没有收藏」。
 */
export async function migrateLocalFavorites(): Promise<void> {
  if (favoritesMigrated()) return
  const key = scopedStorageName(FAVORITES_KEY)
  try {
    const [tasks, rows] = await Promise.all([getAllTasks(), getCachedGenerations()])
    if (scopedStorageName(FAVORITES_KEY) !== key || favoritesMigrated()) return
    const ids = [
      ...tasks.filter((task) => task.isFavorite).map((task) => task.bffRequestId ?? task.id),
      ...rows.filter((row) => row.favorite).map((row) => row.id),
    ].filter(isGenerationId)
    const state = readFavorites()
    writeFavorites({
      ...state,
      migrated: true,
      // 用户在新版里已经点过的，以那一次为准。
      pending: { ...Object.fromEntries(ids.map((id) => [id, true])), ...state.pending },
    })
  } catch {
    // 留到下次读作品列表时再试；在那之前不向平台报告补传完成。
  }
}

export interface FavoriteFlush {
  /** 没发成、还留在清单里的。 */
  readonly failed: ReadonlySet<string>
  /** 平台上没有这条作品。 */
  readonly missing: ReadonlySet<string>
}

let flushing: { key: string; run: Promise<FavoriteFlush> } | null = null

/** 把清单发完。同时只有一次在跑，跑的过程中新记下的由它一并带走。 */
export function flushFavorites(): Promise<FavoriteFlush> {
  const key = scopedStorageName(FAVORITES_KEY)
  if (flushing?.key === key) return flushing.run
  const run = send(key).finally(() => {
    if (flushing?.run === run) flushing = null
  })
  flushing = { key, run }
  return run
}

async function send(key: string): Promise<FavoriteFlush> {
  const missing = new Set<string>()
  let reporting = false
  const sameAccount = () => scopedStorageName(FAVORITES_KEY) === key
  // 先让出一拍，`flushing` 登记好之后才开始，避免同步重入。
  await Promise.resolve()
  while (sameAccount()) {
    const { pending: queued, migrated, reported } = readFavorites()
    const entries = Object.entries(queued)
    const first = entries[0]
    if (!first) {
      if (!migrated || reported || reporting) break
      reporting = true
      if ((await reportFavoritesSynced()) && sameAccount())
        writeFavorites({ ...readFavorites(), reported: true })
      // 等回应的时候用户可能又点了收藏，回头再看一眼清单。
      continue
    }
    const favorite = first[1]
    const ids = entries.filter(([, value]) => value === favorite).map(([id]) => id)
    const result = await setRemoteFavorites(ids, favorite)
    if (!sameAccount()) break
    await confirmPlatformFavorites(result.saved, favorite)
    if (!sameAccount()) break
    const state = readFavorites()
    const pending = { ...state.pending }
    for (const id of ids) {
      if (result.failed.has(id)) continue
      if (!result.saved.has(id)) missing.add(id)
      // 发送途中用户又改了主意的留着，下一轮发新的。
      if (pending[id] === favorite) delete pending[id]
    }
    writeFavorites({ ...state, pending })
    if (result.failed.size) return { failed: new Set(Object.keys(pending)), missing }
  }
  return { failed: new Set(), missing }
}

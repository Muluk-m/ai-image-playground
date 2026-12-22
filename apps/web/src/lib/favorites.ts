import { FAVORITES_KEY, isUserStorageScope, safeLocalStorage, scopedStorageName } from './authScope'
import { getAllTasks, getCachedGenerations } from './db'
import { confirmPlatformFavorites } from './platformGenerations'
import { isGenerationId, reportFavoritesSynced, setRemoteFavorites } from './remoteGenerations'

/**
 * 收藏的待发送清单。
 *
 * 收藏着的作品平台不会到期删除，所以平台没收下之前，用户的意图必须一直留在本机：先记进清单再发，
 * 平台确认才划掉，没发成就留着重试，不回滚。每条只记最后一次的意图，发送只有一条队列，
 * 连点、断网、关页面都收敛到用户最后点的那一下。
 */
interface FavoriteState {
  readonly pending: Readonly<Record<string, boolean>>
  /** 旧版只存在本机的收藏已经读进清单。 */
  readonly migrated?: true
  /** 已经告诉平台旧收藏补传完了。 */
  readonly reported?: true
}

const EMPTY: FavoriteState = { pending: {} }
const listeners = new Set<() => void>()
let cached: { key: string; raw: string | null; state: FavoriteState } | null = null

function parse(raw: string | null): FavoriteState {
  if (!raw) return EMPTY
  try {
    const value = JSON.parse(raw) as FavoriteState | null
    return value && typeof value.pending === 'object' && value.pending ? value : EMPTY
  } catch {
    return EMPTY
  }
}

/** 每次都以 localStorage 为准，别的标签页记下的不会被这一页盖掉；写不进去时退到内存。 */
function read(): FavoriteState {
  const key = scopedStorageName(FAVORITES_KEY)
  const raw = safeLocalStorage.getItem(key)
  if (cached?.key !== key || cached.raw !== raw) cached = { key, raw, state: parse(raw) }
  return cached.state
}

function write(state: FavoriteState): void {
  const key = scopedStorageName(FAVORITES_KEY)
  safeLocalStorage.setItem(key, JSON.stringify(state))
  cached = { key, raw: safeLocalStorage.getItem(key), state }
  for (const listener of listeners) listener()
}

export function subscribeFavorites(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** 平台还没确认的收藏意图，显示时优先于平台记录。 */
export function pendingFavorites(): Readonly<Record<string, boolean>> {
  return read().pending
}

export function queueFavorites(ids: readonly string[], favorite: boolean): void {
  const state = read()
  write({
    ...state,
    pending: { ...state.pending, ...Object.fromEntries(ids.map((id) => [id, favorite])) },
  })
}

export function favoritesMigrated(): boolean {
  return !isUserStorageScope() || read().migrated === true
}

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
    const state = read()
    write({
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
  const sameAccount = () => scopedStorageName(FAVORITES_KEY) === key
  // 先让出一拍，`flushing` 登记好之后才开始，避免同步重入。
  await Promise.resolve()
  while (sameAccount()) {
    const entries = Object.entries(read().pending)
    const first = entries[0]
    if (!first) break
    const favorite = first[1]
    const ids = entries.filter(([, value]) => value === favorite).map(([id]) => id)
    const result = await setRemoteFavorites(ids, favorite)
    if (!sameAccount()) break
    await confirmPlatformFavorites(result.saved, favorite)
    if (!sameAccount()) break
    const state = read()
    const pending = { ...state.pending }
    for (const id of ids) {
      if (result.failed.has(id)) continue
      if (!result.saved.has(id)) missing.add(id)
      // 发送途中用户又改了主意的留着，下一轮发新的。
      if (pending[id] === favorite) delete pending[id]
    }
    write({ ...state, pending })
    if (result.failed.size) return { failed: new Set(Object.keys(pending)), missing }
  }
  if (sameAccount()) {
    const { migrated, reported } = read()
    if (migrated && !reported && (await reportFavoritesSynced()) && sameAccount())
      write({ ...read(), reported: true })
  }
  return { failed: new Set(), missing }
}

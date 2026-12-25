import { FAVORITES_KEY, isUserStorageScope, safeLocalStorage, scopedStorageName } from './authScope'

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
export function readFavorites(): FavoriteState {
  const key = scopedStorageName(FAVORITES_KEY)
  const raw = safeLocalStorage.getItem(key)
  if (cached?.key !== key || cached.raw !== raw) cached = { key, raw, state: parse(raw) }
  return cached.state
}

export function writeFavorites(state: FavoriteState): void {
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
  return readFavorites().pending
}

export function queueFavorites(ids: readonly string[], favorite: boolean): void {
  const state = readFavorites()
  writeFavorites({
    ...state,
    pending: { ...state.pending, ...Object.fromEntries(ids.map((id) => [id, favorite])) },
  })
}

export function favoritesMigrated(): boolean {
  return !isUserStorageScope() || readFavorites().migrated === true
}

import { LAST_USER_KEY } from '../boot/constants'
import { STORE_PERSIST_KEY, safeLocalStorage } from './authScope'

export { LAST_USER_KEY }

/** This remembers a local namespace only, never a server credential or authenticated identity. */
export function rememberStorageUser(id: string | null): void {
  safeLocalStorage.setItem(LAST_USER_KEY, JSON.stringify(id))
}

/** 各标签页登录、退出都会改写它；前后不一致说明期间换过账号。 */
export function rememberedUserMark(): string | null {
  return safeLocalStorage.getItem(LAST_USER_KEY)
}

/** 上次成功登录留下的本地命名空间。匿名确认写成 JSON null，不算已登录。 */
export function hasRememberedSignedInUser(): boolean {
  const remembered = safeLocalStorage.getItem(LAST_USER_KEY)
  if (!remembered) return false
  try {
    const id: unknown = JSON.parse(remembered)
    return typeof id === 'string' && id.length > 0
  } catch {
    return false
  }
}

export async function recoverStorageUser(): Promise<string | null> {
  const remembered = safeLocalStorage.getItem(LAST_USER_KEY)
  if (remembered !== null) {
    try {
      const id: unknown = JSON.parse(remembered)
      if (id === null || (typeof id === 'string' && id.length > 0)) return id
    } catch {
      // Older installations have no usable marker; discover only an unambiguous namespace.
    }
  }
  const ids = new Set<string>()
  const prefix = `${STORE_PERSIST_KEY}:user-`
  const collect = (name: string) => {
    if (!name.startsWith(prefix)) return
    try {
      const id = decodeURIComponent(name.slice(prefix.length))
      if (id) ids.add(id)
    } catch {
      // Ignore malformed storage names.
    }
  }
  try {
    for (let index = 0; index < localStorage.length; index++) collect(localStorage.key(index) ?? '')
  } catch {
    // IndexedDB can still be readable when localStorage is disabled.
  }
  if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
    for (const database of await indexedDB.databases()) collect(database.name ?? '')
  }
  // Never guess between two accounts or merge their data during failover.
  if (ids.size > 1) throw new Error('Multiple local accounts require explicit selection')
  const id = [...ids][0] ?? null
  rememberStorageUser(id)
  return id
}

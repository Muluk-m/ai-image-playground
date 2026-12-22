import type { StateStorage } from 'zustand/middleware'

const ANONYMOUS_SCOPE = 'anonymous'
let currentScope = ANONYMOUS_SCOPE
let recoveryBackend: string | null = null

export function setRecoveryBackend(baseUrl: string | null): void {
  recoveryBackend = baseUrl
}

export function getRecoveryBackend(): string | null {
  return recoveryBackend
}

/** store persist 的 name。 */
export const STORE_PERSIST_KEY = 'image-playground'

/** 同步检查点的 name。 */
export const SYNC_CHECKPOINT_KEY = 'image-playground-sync'

/** 当前智能体会话的 id。 */
export const AGENT_CONVERSATION_KEY = 'image-playground.agent_conversation_id'
export const CANVAS_PROJECT_KEY = 'image-playground.canvas_project_id'

/** 收藏的待发送清单，见 `lib/favoriteState.ts`。 */
export const FAVORITES_KEY = 'image-playground.favorites'

/** 智能体输入框里发出去过的那些提示词，按浏览器留一份。 */
export const AGENT_PROMPT_HISTORY_KEY = 'image-playground.agent_prompt_history'

/**
 * 走 scopedLocalStorage 的全部 key。登录后认领匿名历史要照着它搬，
 * 新增按 scope 隔离的 key 必须登记进来。
 */
export const SCOPED_LOCAL_STORAGE_KEYS = [
  STORE_PERSIST_KEY,
  SYNC_CHECKPOINT_KEY,
  AGENT_CONVERSATION_KEY,
  CANVAS_PROJECT_KEY,
  AGENT_PROMPT_HISTORY_KEY,
  FAVORITES_KEY,
]

/**
 * 必须在首次加载 App/store/db 之前设置。认证部署按用户隔离本地历史与图片；
 * 匿名部署保留旧 key/DB 名，做到无迁移兼容。
 */
export function setClientStorageScope(userId: string | null): void {
  // 用 encodeURIComponent 而不是字符替换：替换是有损的，`a/b` 与 `a_b` 会映射到
  // 同一个命名空间，两个账号就会共用 localStorage 设置与 IndexedDB 图片。
  // 当前 id 是服务端 randomUUID，撞不上，但编码是单射的，不留这个坑。
  currentScope = userId ? `user-${encodeURIComponent(userId)}` : ANONYMOUS_SCOPE
}

export function scopedStorageName(baseName: string): string {
  if (recoveryBackend && baseName === AGENT_CONVERSATION_KEY)
    baseName = `${baseName}:recovery-${encodeURIComponent(recoveryBackend)}`
  return currentScope === ANONYMOUS_SCOPE ? baseName : `${baseName}:${currentScope}`
}

export function isUserStorageScope(): boolean {
  return currentScope !== ANONYMOUS_SCOPE
}

/**
 * 此刻这个账号。跨 await 的操作拿着它问「还是不是同一个账号」，
 * 换过账号就一律作废——旧账号的回调不许写进新账号的数据里。
 */
export function accountScope(): () => boolean {
  const scope = currentScope
  return () => currentScope === scope
}

interface SyncStorage {
  getItem(name: string): string | null
  setItem(name: string, value: string): void
  removeItem(name: string): void
}

/** 隐私模式、存储已满、被策略禁用时 localStorage 的每次访问都可能抛，一律吞掉退到内存态。 */
export const safeLocalStorage: SyncStorage = {
  getItem(name) {
    try {
      return globalThis.localStorage?.getItem(name) ?? null
    } catch {
      return null
    }
  },
  setItem(name, value) {
    try {
      globalThis.localStorage?.setItem(name, value)
    } catch {
      // best effort
    }
  },
  removeItem(name) {
    try {
      globalThis.localStorage?.removeItem(name)
    } catch {
      // best effort
    }
  },
}

export const scopedLocalStorage: StateStorage = {
  getItem: (name) => safeLocalStorage.getItem(scopedStorageName(name)),
  setItem: (name, value) => safeLocalStorage.setItem(scopedStorageName(name), value),
  removeItem: (name) => safeLocalStorage.removeItem(scopedStorageName(name)),
}

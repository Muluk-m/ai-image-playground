import {
  type CloudProjectSummary,
  PROJECT_NAME_MAX_LENGTH,
  type ProjectKind,
  stripTitleMarkdown,
} from '@image-playground/shared'
import { i18next } from '../../../i18n'
import { accountScope, getRecoveryBackend, scopedStorageName } from '../../../lib/authScope'
import { openCanvasDatabase, type PersistedScene } from './persistence'

/**
 * 新项目的默认名。它被写进 IndexedDB、同步到云端，还参与 `customName` 的相等比较，
 * 所以是数据不是文案，一律保持中文原样；要显示给用户时走 `projectDisplayName`。
 */
export const UNTITLED_PROJECT = '未命名项目'

/** 只管显示的查表：默认名按当前语言译，用户自己起的名字原样出。 */
export function projectDisplayName(name: string): string {
  return name === UNTITLED_PROJECT ? i18next.t('project.untitled', { ns: 'canvas' }) : name
}

export interface CanvasProject {
  readonly id: string
  readonly name: string
  readonly customName: boolean
  readonly automaticNameVersion?: number
  readonly conversationId: string | null
  readonly sceneKey: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly hasContent: boolean
  /** 旧存档兼容字段，只读保留；不控制入口、生成能力或 Agent 工具。 */
  readonly kind: ProjectKind
  /** 工作台入口类型；与图片/视频画布类型分别记录。 */
  readonly experience?: 'chat' | 'canvas'
  /** 从对话创建时保留来源，画布可以一键返回原会话。 */
  readonly sourceProjectId?: string
  /** 主动打开的空项目保持画布布局，初次进入仍可展示欢迎页。 */
  readonly workspaceOpened?: boolean
  readonly cover?: string
  readonly cloud?: { revision: number; nameDirty?: boolean; deleted?: boolean }
  /**
   * 只在内存里：云端第一次建就被项目数上限拒了（BUG-54）。本机那条记录已经删掉，
   * 目录不再列它；当前页还开着，「重新读取」时才重新落盘再建一次。
   */
  readonly quotaRejected?: true
}

export function projectExperience(project: CanvasProject): 'chat' | 'canvas' {
  return (
    project.experience ??
    (!project.conversationId && (project.hasContent || project.workspaceOpened) ? 'canvas' : 'chat')
  )
}

/**
 * 默认名只在界面区分入口；存储和同步仍使用统一的未命名项目标识。
 * 早先的自动名直接截了首条消息，带着 `**` 这类 Markdown 记号，显示时去掉。不看 `customName`：
 * 云端不存这个标记，从云端载入的自动名一律被当成自定义名。
 */
export function projectEntryName(project: CanvasProject): string {
  if (project.name !== UNTITLED_PROJECT) {
    return stripTitleMarkdown(project.name).trim() || project.name
  }
  return i18next.t(
    projectExperience(project) === 'chat' ? 'project.untitledChat' : 'project.untitledCanvas',
    { ns: 'canvas' },
  )
}

/** 存档里画布类型可以缺席：这个字段是后加的，更早的记录与刚从云端目录导入的都还没有。 */
type StoredProject = Omit<CanvasProject, 'kind'> & {
  kind?: ProjectKind
  recoveryConversations?: Record<string, string | null>
}

function projectView(project: StoredProject): CanvasProject {
  const backend = getRecoveryBackend()
  return {
    ...project,
    kind: project.kind ?? 'image',
    ...(backend ? { conversationId: project.recoveryConversations?.[backend] ?? null } : {}),
  }
}

const prefix = () => `${scopedStorageName('canvas-project')}:project:`
const key = (id: string) => `${prefix()}${id}`

/** 元数据与场景共用数据库，删除在同一事务中完成；不复制原图到项目索引。 */
export const projectRepository = {
  async get(id: string): Promise<CanvasProject | undefined> {
    const db = await openCanvasDatabase()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('scene', 'readonly')
      const request = transaction.objectStore('scene').get(key(id))
      transaction.oncomplete = () =>
        resolve(request.result ? projectView(request.result as StoredProject) : undefined)
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
    })
  },

  async list(): Promise<CanvasProject[]> {
    const start = prefix()
    const db = await openCanvasDatabase()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('scene', 'readonly')
      const request = transaction
        .objectStore('scene')
        .getAll(IDBKeyRange.bound(start, `${start}\uffff`))
      transaction.oncomplete = () => resolve(request.result.map(projectView))
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
    })
  },

  async legacyScenes(): Promise<{ sceneKey: string; conversationId: string | null }[]> {
    const start = `${scopedStorageName('canvas')}:`
    const db = await openCanvasDatabase()
    return new Promise((resolve, reject) => {
      const tx = db.transaction('scene', 'readonly')
      const request = tx.objectStore('scene').getAllKeys(IDBKeyRange.bound(start, `${start}\uffff`))
      tx.oncomplete = () =>
        resolve(
          request.result.flatMap<{ sceneKey: string; conversationId: string | null }>((key) => {
            if (typeof key !== 'string') return []
            const suffix = key.slice(start.length)
            if (suffix === 'draft') return [{ sceneKey: key, conversationId: null }]
            if (suffix.startsWith('conversation:')) {
              try {
                return [
                  {
                    sceneKey: key,
                    conversationId: decodeURIComponent(suffix.slice('conversation:'.length)),
                  },
                ]
              } catch {
                return []
              }
            }
            return []
          }),
        )
      tx.onabort = () => reject(tx.error)
      tx.onerror = () => reject(tx.error)
    })
  },

  async create(
    name = UNTITLED_PROJECT,
    legacy?: { sceneKey: string; conversationId: string | null },
    cloud = false,
    workspaceOpened = false,
    kind: ProjectKind = 'image',
    experience?: 'chat' | 'canvas',
    sourceProjectId?: string,
  ): Promise<CanvasProject> {
    const id = legacy ? `legacy:${legacy.sceneKey}` : crypto.randomUUID()
    const now = Date.now()
    const project: StoredProject = {
      id,
      name,
      customName: name !== UNTITLED_PROJECT,
      conversationId: legacy?.conversationId ?? null,
      sceneKey: legacy?.sceneKey ?? `${scopedStorageName('canvas')}:project:${id}`,
      createdAt: now,
      updatedAt: now,
      hasContent: Boolean(legacy?.conversationId),
      workspaceOpened,
      ...(experience ? { experience } : {}),
      ...(sourceProjectId ? { sourceProjectId } : {}),
      // 只有视频项目落这一项：缺席即图片，跟云端文档同一个约定。
      ...(kind === 'video' ? { kind } : {}),
      ...(cloud ? { cloud: { revision: 0 } } : {}),
    }
    const storageKey = key(id)
    const db = await openCanvasDatabase()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('scene', 'readwrite')
      const store = transaction.objectStore('scene')
      let result = project
      const existing = store.get(storageKey)
      existing.onsuccess = () => {
        if (existing.result) result = existing.result
        else store.add(project, storageKey)
      }
      transaction.oncomplete = () => resolve(projectView(result))
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
    })
  },

  async createRecoveryCopy(source: CanvasProject, scene: PersistedScene): Promise<CanvasProject> {
    const isCurrent = accountScope()
    const elements = scene.elements.map((element) =>
      element.type === 'placeholder'
        ? {
            id: element.id,
            type: 'text' as const,
            x: element.x,
            y: element.y,
            width: element.width,
            height: element.height,
            fontSize: 16,
            fill: '#888888',
            text: [element.message, element.meta.prompt].filter(Boolean).join('\n'),
          }
        : element,
    )
    const signature = JSON.stringify([source.name, elements, scene.files])
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature))
    if (!isCurrent()) throw new Error('project_scope_changed')
    const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
    const copyKey = `${scopedStorageName('canvas-recovery')}:${source.id}:${fingerprint}`
    const id = crypto.randomUUID()
    const suffix = ` (${i18next.getFixedT(null, 'canvas')('sync.copySuffix')})`
    const now = Date.now()
    const project: CanvasProject = {
      id,
      name: `${source.name.slice(0, PROJECT_NAME_MAX_LENGTH - suffix.length)}${suffix}`,
      customName: true,
      conversationId: null,
      sceneKey: `${scopedStorageName('canvas')}:project:${id}`,
      createdAt: now,
      updatedAt: now,
      hasContent: scene.elements.length > 0,
      workspaceOpened: true,
      // 冲突副本是同一张画布的另一份，画布类型跟着原件。
      kind: source.kind,
      cloud: { revision: 0 },
    }
    const storageKey = key(id)
    const db = await openCanvasDatabase()
    return new Promise((resolve, reject) => {
      const tx = db.transaction('scene', 'readwrite')
      const store = tx.objectStore('scene')
      let result = project
      const insert = () => {
        store.add(project, storageKey)
        store.add(
          {
            ...scene,
            elements,
            cloud: {
              version: 1,
              name: project.name,
              revision: 0,
              savedContent: null,
              pending: null,
              conflict: false,
              media: scene.cloud?.media,
            },
          },
          project.sceneKey,
        )
        store.put(storageKey, copyKey)
      }
      const prior = store.get(copyKey)
      prior.onsuccess = () => {
        if (!prior.result) return insert()
        const existing = store.get(prior.result)
        existing.onsuccess = () => {
          if (!existing.result) return insert()
          const previous = store.get((existing.result as CanvasProject).sceneKey)
          previous.onsuccess = () => {
            const saved = previous.result as PersistedScene | undefined
            if (
              saved &&
              !(existing.result as CanvasProject).cloud?.deleted &&
              JSON.stringify([saved.elements, saved.files]) ===
                JSON.stringify([elements, scene.files])
            )
              result = projectView(existing.result)
            else insert()
          }
        }
      }
      tx.oncomplete = () => resolve(result)
      tx.onabort = () => reject(tx.error ?? new Error('local_save_failed'))
      tx.onerror = () => reject(tx.error ?? new Error('local_save_failed'))
    })
  },

  async importCloud(summary: CloudProjectSummary): Promise<CanvasProject> {
    const storageKey = key(summary.id)
    const scope = scopedStorageName('canvas')
    const db = await openCanvasDatabase()
    return new Promise((resolve, reject) => {
      const tx = db.transaction('scene', 'readwrite')
      const store = tx.objectStore('scene')
      const request = store.get(storageKey)
      // 云端目录只有摘要，画布类型要等文档读回来才知道；在那之前这条记录先不带它。
      let result: StoredProject
      request.onsuccess = () => {
        // 列表不能覆盖本机尚未同步的名称（见下）或文档；打开项目时再核对修订。
        result = request.result ?? {
          id: summary.id,
          name: summary.name,
          // 云端还叫「未命名项目」就是没人起过名：自动命名还能接手，见 CloudProjectSession。
          customName: summary.name !== UNTITLED_PROJECT,
          conversationId: null,
          sceneKey: `${scope}:project:${summary.id}`,
          createdAt: summary.createdAt,
          updatedAt: summary.updatedAt,
          hasContent: summary.elementCount > 0,
          cover: summary.coverMediaId ? `aip-media:${summary.coverMediaId}` : undefined,
          cloud: { revision: summary.revision },
        }
        // 本机没有待推的改名（`nameDirty`）时，云端那份名称就是最新的：别的标签页、别的设备
        // 改过名，刷新目录时跟上，侧栏与页面不用等重新打开项目。未推的本机改名照旧优先。
        if (request.result && !result.cloud?.nameDirty && result.name !== summary.name)
          result = {
            ...result,
            name: summary.name,
            customName: summary.name !== UNTITLED_PROJECT,
          }
        if (result.cloud?.deleted)
          result = { ...result, cloud: { ...result.cloud, deleted: false } }
        if (summary.conversationId !== undefined)
          result = { ...result, conversationId: summary.conversationId }
        if (summary.experience === 'chat' || summary.experience === 'canvas')
          result = { ...result, experience: summary.experience }
        if (typeof summary.sourceProjectId === 'string')
          result = { ...result, sourceProjectId: summary.sourceProjectId }
        store.put(result, storageKey)
      }
      tx.oncomplete = () => resolve(projectView(result))
      tx.onabort = () => reject(tx.error)
      tx.onerror = () => reject(tx.error)
    })
  },

  /** Reserve automatic-title order atomically across tabs before doing asynchronous work. */
  async reserveAutomaticName(
    id: string,
  ): Promise<{ project: CanvasProject; version: number } | null> {
    const storageKey = key(id)
    const db = await openCanvasDatabase()
    return new Promise((resolve, reject) => {
      const tx = db.transaction('scene', 'readwrite')
      const store = tx.objectStore('scene')
      const request = store.get(storageKey)
      let reserved: { project: CanvasProject; version: number } | null = null
      request.onsuccess = () => {
        const stored = request.result as StoredProject | undefined
        if (!stored || (stored.customName && stored.name !== UNTITLED_PROJECT)) return
        const version = (stored.automaticNameVersion ?? 0) + 1
        const updated = { ...stored, automaticNameVersion: version }
        store.put(updated, storageKey)
        reserved = { project: projectView(updated), version }
      }
      tx.oncomplete = () => resolve(reserved)
      tx.onabort = () => reject(tx.error)
      tx.onerror = () => reject(tx.error)
    })
  },

  async update(
    id: string,
    patch: Partial<
      Pick<
        CanvasProject,
        | 'name'
        | 'customName'
        | 'conversationId'
        | 'updatedAt'
        | 'hasContent'
        | 'workspaceOpened'
        | 'experience'
        | 'sourceProjectId'
        | 'cover'
        | 'cloud'
      >
    >,
    expectedName?: Pick<CanvasProject, 'name' | 'customName'> & { version?: number },
  ): Promise<CanvasProject> {
    const storageKey = key(id)
    const db = await openCanvasDatabase()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('scene', 'readwrite')
      const store = transaction.objectStore('scene')
      const request = store.get(storageKey)
      let result: StoredProject
      request.onsuccess = () => {
        if (!request.result) {
          transaction.abort()
          return
        }
        const stored = request.result as StoredProject
        if (
          expectedName &&
          ((expectedName.version !== undefined &&
            stored.automaticNameVersion !== expectedName.version) ||
            (stored.customName &&
              stored.name !== UNTITLED_PROJECT &&
              (stored.name !== expectedName.name || stored.customName !== expectedName.customName)))
        ) {
          result = stored
          return
        }
        const backend = getRecoveryBackend()
        // 画布类型建项目时定死：补丁类型里没有它，真混进来了也按存档为准。
        const { kind: _fixed, ...safe } = patch as Partial<CanvasProject>
        result =
          backend && 'conversationId' in patch
            ? {
                ...stored,
                ...safe,
                conversationId: stored.conversationId,
                recoveryConversations: {
                  ...stored.recoveryConversations,
                  [backend]: patch.conversationId ?? null,
                },
              }
            : { ...stored, ...safe }
        store.put(result, storageKey)
      }
      transaction.oncomplete = () => resolve(projectView(result))
      transaction.onabort = () => reject(transaction.error ?? new Error('Project not found'))
      transaction.onerror = () => reject(transaction.error)
    })
  },

  /**
   * 从另一台设备同步过来的项目，画布类型要等云端文档读回来才知道。第一次读到就认领下来，
   * 之后再读也不改：这是本机唯一一条能写 `kind` 的路，而且只写到还空着的那格。
   */
  async adoptKind(id: string, kind: ProjectKind): Promise<CanvasProject> {
    const storageKey = key(id)
    const db = await openCanvasDatabase()
    // `lib` 停在 ES2022，没有 `Promise.withResolvers`；这里与同文件其余事务保持一致。
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('scene', 'readwrite')
      const store = transaction.objectStore('scene')
      const request = store.get(storageKey)
      let result: StoredProject
      request.onsuccess = () => {
        if (!request.result) {
          transaction.abort()
          return
        }
        result = request.result as StoredProject
        if (result.kind) return
        result = { ...result, kind }
        store.put(result, storageKey)
      }
      transaction.oncomplete = () => resolve(projectView(result))
      transaction.onabort = () => reject(transaction.error ?? new Error('Project not found'))
      transaction.onerror = () => reject(transaction.error)
    })
  },

  /** 把内存里那份原样写回（被上限拒掉后再试一次时用）；已经有同 id 的记录就不动它。 */
  async readd(project: CanvasProject): Promise<CanvasProject> {
    const { quotaRejected: _rejected, kind, ...rest } = project
    const stored: StoredProject = { ...rest, ...(kind === 'video' ? { kind } : {}) }
    const storageKey = key(project.id)
    const db = await openCanvasDatabase()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('scene', 'readwrite')
      const store = transaction.objectStore('scene')
      let result = stored
      const existing = store.get(storageKey)
      existing.onsuccess = () => {
        if (existing.result) result = existing.result
        else store.add(stored, storageKey)
      }
      transaction.oncomplete = () => resolve(projectView(result))
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
    })
  },

  async remove(id: string): Promise<void> {
    const storageKey = key(id)
    const db = await openCanvasDatabase()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('scene', 'readwrite')
      const store = transaction.objectStore('scene')
      const request = store.get(storageKey)
      request.onsuccess = () => {
        if (request.result) store.delete((request.result as CanvasProject).sceneKey)
        store.delete(storageKey)
      }
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
    })
  },
}

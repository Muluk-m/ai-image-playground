import {
  CANVAS_SYNC_FORMAT_ERROR_CODE,
  CANVAS_SYNC_SESSION_EXPIRED_CODE,
  CANVAS_UPLOAD_CLOCK_SKEW_MS,
  CANVAS_UPLOAD_DEVICE_META,
  CANVAS_UPLOAD_STALE_MS,
  canvasMediaData,
  canvasNodeFileRef,
  canvasOrigin,
  canvasResults,
  canvasSyncStep1,
  canvasSyncStep2,
  canvasUploadClaimTime,
  canvasUploadingElsewhere,
  canvasUploadNodeKey,
  claimCanvasUpload,
  committedCanvasSnapshot,
  createCanvasUndoManager,
  dropCanvasNodeFile,
  dropCanvasResult,
  dropCanvasResultFile,
  type ImageNodeData,
  importLegacyElements,
  isLocalCanvasFileId,
  type LegacyCanvasElement,
  type ProjectDocument,
  type ProjectVideoRef,
  projectCanvasSnapshot,
  projectKind,
  promoteCanvasResultMedia,
  promoteCanvasStoredResult,
  promoteCanvasVideoMedia,
  readCanvasDocument,
  readCanvasSyncMessage,
  releaseCanvasUploadClaim,
  synchronizeLegacyElements,
  updateCanvasNode,
  watchCanvasUploadConflicts,
} from '@image-playground/shared'
import i18next from 'i18next'
import { IndexeddbPersistence } from 'y-indexeddb'
import * as Y from 'yjs'
import { authenticatedBffFetch, refreshWebSession } from '../../../lib/authClient'
import { accountScope, scopedStorageName } from '../../../lib/authScope'
import { supportsCanvasPendingMedia } from '../../../lib/clientCapabilities'
import { MediaRequestError, mediaIdentity, mediaJson } from '../../../lib/cloudMedia'
import { reportClientError } from '../../../lib/errorReporting'
import { uploadMediaSource } from '../../../lib/mediaUpload'
import { bffBaseUrl } from '../../../lib/runtimeConfig'
import { useStore } from '../../../store'
import type {
  CloudProjectSession,
  ProjectSyncSnapshot,
  ProjectSyncStatus,
  SyncMessage,
} from './cloudProjects'
import type { NodeCanvasDocument } from './nodeCanvasDocument'
import { nodeCanvasDatabaseName } from './nodeCanvasDocument'
import { type CanvasCommandSummary, CloudCanvasHistory } from './nodeCanvasHistory'
import { writePersistedScene } from './persistence'
import { getCloudProject, ProjectRequestError, putCloudProject } from './projectClient'
import {
  archivedProjectKind,
  canvasUploadRejection,
  type LoadedBindings,
  MEDIA_CONCURRENCY,
  projectDocument,
  projectScene,
} from './projectMedia'
import { type CanvasProject, projectRepository } from './projectRepository'
import type { SceneRecord } from './sceneRecord'
import { canvasUploaderSettled, getCanvasUploaderId } from './uploadSession'

const remoteOrigin = canvasOrigin('system', 'cloud-sync')
const legacyOrigin = canvasOrigin('system', 'legacy-editor')
/**
 * 这几种失败是这份字节本身的问题（0 字节、不是图、损坏、超限），再传多少次都一样。
 * 配额、限流、网络、校验不一致都可能下次就好，不在此列。
 */
type MediaRejection = 'invalid' | 'oversized' | 'missing'
/**
 * 只在本机、从没到过服务端的节点或候选，原图在本机也找不到、又已经放了这么久（BUG-15）：
 * 谁都补不回来，只能摘掉，不能再挡整张画布。刚加的图原图可能还在写入，不算。
 */
const LOST_MEDIA_AGE_MS = CANVAS_UPLOAD_STALE_MS
/** 没有创建时间的老节点：本次会话里连续这么久都找不到原图，才当作找不回来。 */
const LOST_MEDIA_SEEN_MS = 60_000
/** 永久失败分两类提示：坏图（空/损坏/不支持）与超限（图是好的，只是太大），文案不能混。 */
function permanentMediaRejection(error: unknown): MediaRejection | undefined {
  return canvasUploadRejection(error)
}
type CommandReadPurpose = 'passive' | 'after-reverse'
export type CanvasCloudSession = CloudProjectSession | CloudNodeProjectSession

/** One persisted Y.Doc per cloud workspace. UI mounts do not own the connection or its lifetime. */
const canvasClientIdLimit = 64
/** 记下本机在这份画布文档上用过的 clientID（最近 64 个），返回包括当前这个在内的集合。 */
function rememberCanvasClientId(doc: Y.Doc): Set<number> {
  const key = `${doc.guid}:client-ids`
  let ids: number[] = []
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (Array.isArray(stored)) ids = stored.filter((id): id is number => Number.isInteger(id))
  } catch {
    /* 读不出来就只认当前这个 */
  }
  ids = [...ids.filter((id) => id !== doc.clientID), doc.clientID].slice(-canvasClientIdLimit)
  try {
    localStorage.setItem(key, JSON.stringify(ids))
  } catch {
    /* 存不下时这次会话照样认当前的 clientID */
  }
  return new Set(ids)
}
export class CloudNodeProjectSession {
  canvas: NodeCanvasDocument | undefined
  private persistence: IndexeddbPersistence | undefined
  private socket: WebSocket | undefined
  private stopLegacy: (() => void) | undefined
  private stopUploadConflicts: (() => void) | undefined
  private controller = new AbortController()
  private readonly sameAccount = accountScope()
  private listeners = new Set<() => void>()
  private state: ProjectSyncSnapshot = {
    status: 'loading',
    message: null,
  }
  /** 后台上传这一批本机图片的进度；文档改动不等它，先同步。 */
  private upload: { done: number; total: number } | undefined
  private uploading: Promise<void> | undefined
  private uploadAgain = false
  /** 这一轮后台上传里续期上传声明带来的文档版本增量：判断「这一轮开始后有没有新改动」时不算它。 */
  private claimRenewals = 0
  /**
   * 上一轮后台上传失败时那一轮开始的文档版本。版本没变（只有这一轮自己写的声明之类）就不再自动开新一轮，
   * 免得持续失败时「写声明→触发同步→再传→再失败」一直转；用户再改动或手动同步时才重试。
   */
  private failedUploadVersion: number | undefined
  /** 最近一轮后台上传的失败；下一轮成功前，确认回执不算「已保存」。 */
  private mediaFailure: unknown
  private retry: ReturnType<typeof setTimeout> | undefined
  private debounce: ReturnType<typeof setTimeout> | undefined
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private retries = 0
  /** 一次 4401 只刷新再连一次，避免刷新成功但服务端仍拒绝时打转。 */
  private sessionRefreshAttempts = 0
  private serverVector: Uint8Array | undefined
  private preparing: Promise<void> = Promise.resolve()
  private localRenaming: Promise<void> = Promise.resolve()
  private renaming: Promise<void> = Promise.resolve()
  private applying = false
  private identity: ProjectDocument
  private bindings = new Map<string, string>()
  private editVersion = 0
  private sentVersion: number | undefined
  /** 服务端最近确认到的本机版本；后台上传收尾时据此判断还要不要再发一次。 */
  private ackedVersion: number | undefined
  private loading: Promise<void> | undefined
  private deferredCreate = false
  private materializing: Promise<void> | undefined
  private quotaBlocked = false
  private quotaInfo: { count: number; limit: number } | undefined
  private commandHistory: CloudCanvasHistory | undefined
  private readingCommands: Promise<void> | undefined
  private remoteDeleted = false
  private waits = new Set<{ resolve(): void; reject(error: unknown): void }>()
  constructor(
    private project: CanvasProject,
    private record: SceneRecord,
    private publish: (project: CanvasProject) => void,
  ) {
    this.identity = {
      version: 1,
      elements: [],
      kind: archivedProjectKind(record.checkpoint) ?? project.kind,
      experience: project.experience,
      sourceProjectId: project.sourceProjectId,
    }
  }
  get projectId() {
    return this.project.id
  }
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private current() {
    if (this.controller.signal.aborted || !this.sameAccount())
      throw new Error('project_scope_changed')
  }
  private status(status: ProjectSyncStatus, message: SyncMessage | null = null) {
    if (this.controller.signal.aborted) return
    if (status !== 'quota-error') this.quotaInfo = undefined
    this.state = {
      status,
      message,
      ...(this.upload ? { upload: { ...this.upload } } : {}),
      ...(status === 'quota-error' && this.quotaInfo ? { quota: this.quotaInfo } : {}),
    }
    for (const listener of this.listeners) listener()
  }
  /** 刚在本机建出来的空白未命名项目延迟到首次改动/发消息/改名时再落云端，避免空壳占满额度。 */
  private isDeferredEmpty(doc: Y.Doc): boolean {
    return (
      this.project.cloud?.revision === 0 &&
      !this.project.hasContent &&
      !this.project.customName &&
      !this.project.conversationId &&
      this.record.editor.doc.elements.length === 0 &&
      readCanvasDocument(doc).nodes.length === 0
    )
  }
  private progress(upload: { done: number; total: number } | undefined) {
    this.upload = upload
    this.status(this.state.status, this.state.message)
  }
  load(_hasLocal = false): Promise<void> {
    return (this.loading ??= this.open().catch((error) => {
      this.loading = undefined
      this.status('load-error')
      throw error
    }))
  }
  private async open() {
    const doc = new Y.Doc({ guid: scopedStorageName(nodeCanvasDatabaseName(this.record.key)) })
    const persistence = new IndexeddbPersistence(nodeCanvasDatabaseName(this.record.key), doc)
    this.persistence = persistence
    // 先发文档后，图片还在后台上传时别的设备就能改这个节点：上传簿记与并发编辑互相顶掉时补回来。
    // 要赶在套用服务端初始状态之前注册：离线时的本机写入在打开这一刻才跟远端合并。
    // 重新打开后 clientID 会换，所以认本机以前在这份文档上用过的 clientID。
    // 还要赶在 IndexedDB 回放之前注册：同一浏览器两个标签页离线时各自写进共用的 IndexedDB，
    // 两次并发写入要到重新打开回放时才撞上，回放的事务以 persistence 为 origin。
    const localClients = rememberCanvasClientId(doc)
    this.stopUploadConflicts = watchCanvasUploadConflicts(
      doc,
      (origin) => origin === remoteOrigin,
      legacyOrigin,
      (client) => localClients.has(client),
      (origin) => origin === persistence,
    )
    try {
      // 也等本标签页的上传者 ID 定下来（复制标签页撞号要先换掉），之后的上传声明都用同一个 ID。
      await Promise.all([persistence.whenSynced, canvasUploaderSettled()])
      this.current()
      // Preserve the browser's pre-migration scene, including unsent images and local geometry.
      if (!doc.getMap('meta').get('legacyImported') && this.record.editor.doc.elements.length)
        await writePersistedScene(this.record.contents(), `${this.record.key}:pre-node-migration`)
      if (this.isDeferredEmpty(doc)) {
        this.deferredCreate = true
      } else {
        try {
          let remote
          let created = false
          const needsMigration = !doc.getMap('meta').get('legacyImported')
          // Create an empty server document; this device's full Y.Doc is merged after media preparation.
          const create = async () => {
            try {
              await putCloudProject(
                this.project.id,
                {
                  requestId: crypto.randomUUID(),
                  baseRevision: 0,
                  name: this.project.name,
                  document: this.identity,
                },
                this.controller.signal,
              )
              created = true
            } catch (writeError) {
              // 409：别的标签页/设备已经建好了，接着读它那份。
              if (!(writeError instanceof ProjectRequestError && writeError.status === 409))
                throw writeError
            }
          }
          if (this.project.cloud?.revision === 0) {
            // 本机新建、还从没写到云端的项目：服务端必然没有它。先读只会换来一条 404
            // project_not_found（每次新建对话/画布都在控制台和监控里留一条），直接建。
            await create()
            remote = await getCloudProject(this.project.id, this.controller.signal)
          } else {
            try {
              remote = await getCloudProject(this.project.id, this.controller.signal)
            } catch (error) {
              if (
                !(error instanceof ProjectRequestError && error.status === 404) ||
                this.project.cloud?.revision
              )
                throw error
              await create()
              remote = await getCloudProject(this.project.id, this.controller.signal)
            }
          }
          this.current()
          this.identity = remote.document
          if (needsMigration && !created && this.record.editor.doc.elements.length) {
            const bindings: LoadedBindings = new Map(
              Object.entries(this.record.checkpoint?.media ?? {}).map(([fileId, binding]) => [
                fileId,
                { ...binding, source: this.record.editor.doc.files[fileId] ?? '' },
              ]),
            )
            const legacyKind = archivedProjectKind(this.record.checkpoint) ?? this.project.kind
            const local = projectDocument(
              this.record.editor.doc,
              bindings,
              legacyKind,
              this.project,
            )
            const stable = (value: unknown) =>
              JSON.stringify(value, (_key, item) =>
                item && typeof item === 'object' && !Array.isArray(item)
                  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
                  : item,
              )
            const saved = this.record.checkpoint?.savedContent
            let dirty = true
            try {
              dirty =
                !local || !saved || stable([this.project.name, local]) !== stable(JSON.parse(saved))
            } catch {
              /* retain an unreadable old checkpoint as a recovery copy */
            }
            if (dirty)
              this.publish(
                await projectRepository.createRecoveryCopy(
                  { ...this.project, kind: legacyKind },
                  this.record.contents(),
                ),
              )
          }
          if (created)
            importLegacyElements(
              doc,
              this.record.editor.doc.elements as readonly LegacyCanvasElement[],
              legacyOrigin,
            )
          const response = await authenticatedBffFetch(
            `${bffBaseUrl()}/api/projects/${this.project.id}/canvas`,
            { signal: this.controller.signal, cache: 'no-store' },
          )
          if (!response.ok) throw new ProjectRequestError(response.status, 'canvas_load_failed')
          const loaded = new Uint8Array(await response.arrayBuffer())
          Y.applyUpdate(doc, loaded, remoteOrigin)
          this.noteReceived(loaded, true)
          this.current()
          this.project = await projectRepository.update(this.project.id, {
            cloud: { revision: remote.revision },
            name: this.project.cloud?.nameDirty ? this.project.name : remote.name,
            hasContent: readCanvasDocument(doc).nodes.length > 0,
          })
          this.publish(this.project)
        } catch (error) {
          // 410 means the server copy is gone. The local scene still has to open, so the
          // edit can be saved as a new project. Other client errors, and a first open that
          // never imported a Y.Doc, still fail. A later network loss can use the Y.Doc.
          const deleted = error instanceof ProjectRequestError && error.status === 410
          if (deleted) {
            importLegacyElements(
              doc,
              this.record.editor.doc.elements as readonly LegacyCanvasElement[],
              legacyOrigin,
            )
            this.remoteDeleted = true
          } else if (
            (error instanceof ProjectRequestError && error.status < 500 && error.status !== 429) ||
            !doc.getMap('meta').get('legacyImported')
          )
            throw error
          else this.status('offline')
        }
      }
      this.current()
      const origin = canvasOrigin('user', crypto.randomUUID())
      const normalizeMedia = () => {
        for (const node of committedCanvasSnapshot(doc).nodes) {
          if (
            (node.type === 'image' || node.type === 'video') &&
            node.data.mediaId &&
            !node.data.fileId
          )
            updateCanvasNode(
              doc,
              node.id,
              { data: { ...node.data, fileId: `cloud-${node.data.mediaId}` } },
              remoteOrigin,
            )
        }
      }
      normalizeMedia()
      const undo = new CloudCanvasHistory(
        createCanvasUndoManager(doc, origin),
        async (command) => {
          await this.sync()
          const response = await authenticatedBffFetch(
            `${bffBaseUrl()}/api/projects/${this.project.id}/canvas/commands/${command.id}/reverse`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ revision: command.revision }),
              signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(15000)]),
            },
          )
          if (!response.ok) {
            await this.readCommands('after-reverse')
            throw new ProjectRequestError(response.status, 'canvas_command_reverse_failed')
          }
          this.current()
          const reversed = new Uint8Array(await response.arrayBuffer())
          Y.applyUpdate(doc, reversed, remoteOrigin)
          this.noteReceived(reversed)
          await this.readCommands('after-reverse')
        },
        (error) => {
          if (error instanceof Error && error.message === 'canvas_undo_history_too_large')
            useStore.getState().showToast(i18next.t('nodes.historyFull', { ns: 'canvas' }), 'error')
          else this.status('offline')
        },
      )
      this.commandHistory = undo
      this.canvas = { doc, origin, undo, destroy: async () => {} }
      let previous = this.record.editor.doc.elements as readonly LegacyCanvasElement[]
      this.stopLegacy = this.record.editor.doc.subscribe(() => {
        const next = this.record.editor.doc.elements as readonly LegacyCanvasElement[]
        const before = previous
        previous = next
        if (!this.applying) synchronizeLegacyElements(doc, before, next, legacyOrigin)
      })
      doc.on('update', (_update: Uint8Array, origin: unknown) => {
        normalizeMedia()
        this.projectToEditor()
        if (origin !== remoteOrigin) {
          this.editVersion++
          if (!this.quotaBlocked) {
            this.status('pending')
            this.requestSync()
          }
        }
      })
      this.projectToEditor()
      if (this.remoteDeleted) this.status('deleted')
      else if (this.deferredCreate) {
        // 延迟上云阶段也监听联网事件，确保断网编辑后再联网能自动补建并同步。
        window.removeEventListener('online', this.resume)
        window.addEventListener('online', this.resume)
        this.status('saved')
      } else this.start()
    } catch (error) {
      this.stopUploadConflicts?.()
      this.stopUploadConflicts = undefined
      await persistence.destroy()
      doc.destroy()
      throw error
    }
  }
  /** Legacy adapters (Agent attachments, exports, generation sinks) read a projection, not a second cloud writer. */
  private projectToEditor() {
    if (!this.canvas || this.applying) return
    const editor = this.record.editor
    const snapshot = committedCanvasSnapshot(this.canvas.doc)
    const scene = projectScene(
      projectCanvasSnapshot(snapshot, this.identity),
      undefined,
      this.project.conversationId,
    )
    const { nodes } = snapshot
    for (const node of nodes) {
      if (
        (node.type === 'image' || node.type === 'video') &&
        !node.data.fileId &&
        !node.data.mediaId &&
        node.data.pending?.type === 'placeholder'
      ) {
        const meta = node.data.pending.meta
        scene.elements.push({
          ...node.data.pending,
          meta: {
            ...meta,
            taskId: 'taskId' in meta && typeof meta.taskId === 'string' ? meta.taskId : node.id,
            clientRequestId:
              'clientRequestId' in meta && typeof meta.clientRequestId === 'string'
                ? meta.clientRequestId
                : '',
            source: 'source' in meta && meta.source === 'user-byok' ? 'user-byok' : 'builtin-edge',
            prompt: 'prompt' in meta && typeof meta.prompt === 'string' ? meta.prompt : '',
          },
          status:
            node.data.pending.status === 'loading'
              ? 'loading'
              : node.data.pending.status === 'stale'
                ? 'stale'
                : 'error',
          id: node.id,
          x: node.x,
          y: node.y,
          width: node.width,
          height: node.height,
        })
      }
      if (
        (node.type === 'image' || node.type === 'video') &&
        (node.data.fileId || node.type === 'video' || node.data.meta?.nodeKind === 'video') &&
        !node.data.mediaId
      ) {
        // Timeline preview/export must see videos even before a poster exists.
        const { pending: _pending, ...data } = node.data
        scene.elements.push({
          ...data,
          id: node.id,
          type: 'image',
          fileId: node.data.fileId ?? '',
          x: node.x,
          y: node.y,
          width: node.width,
          height: node.height,
          rotation: node.data.rotation ?? 0,
        })
      }
    }
    this.applying = true
    try {
      // 拖动、改字不应让所有图片重新订阅一份文件表。
      const files = editor.doc.files
      const changed = Object.keys(scene.files).some((id) => files[id] !== scene.files[id])
      editor.doc.restore(
        scene.elements,
        changed ? { ...files, ...scene.files } : files,
        editor.doc.camera,
      )
    } finally {
      this.applying = false
    }
  }
  start() {
    window.removeEventListener('online', this.resume)
    window.addEventListener('online', this.resume)
    this.connect()
  }
  private hasDeferredPendingWork(): boolean {
    return (
      this.deferredCreate &&
      !this.quotaBlocked &&
      (this.editVersion > 0 || Boolean(this.project.cloud?.nameDirty))
    )
  }
  private resume = () => {
    this.retries = 0
    if (this.deferredCreate) {
      if (this.hasDeferredPendingWork() && this.sameAccount()) this.requestSync()
      return
    }
    // 断网导致后台上传失败停下的：网络恢复时重新传一次（每次恢复在线只试一轮，不会循环重试）。
    // 换了账号的不传，send 里的 current() 也会拦下已关闭的会话。
    if (this.failedUploadVersion !== undefined && this.sameAccount()) {
      this.failedUploadVersion = undefined
      this.requestSync()
    }
    this.connect()
  }
  private connect() {
    if (
      !this.canvas ||
      this.controller.signal.aborted ||
      !this.sameAccount() ||
      this.socket ||
      navigator.onLine === false
    )
      return
    clearTimeout(this.retry)
    const url = new URL(`${bffBaseUrl()}/api/projects/${this.project.id}/canvas/ws`, location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(url)
    this.socket = socket
    socket.binaryType = 'arraybuffer'
    this.status('syncing')
    socket.onopen = () => {
      if (this.socket !== socket || !this.canvas) return
      this.sessionRefreshAttempts = 0
      socket.send(canvasSyncStep1(this.canvas.doc))
      this.heartbeat = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN && this.canvas)
          socket.send(canvasSyncStep1(this.canvas.doc))
      }, 20_000)
    }
    socket.onmessage = (event) => {
      if (this.socket !== socket || !this.canvas) return
      let messageKind: 'vector' | 'update' | 'ack' | undefined
      let messageLength: number | undefined
      try {
        this.current()
        const bytes = new Uint8Array(event.data)
        messageLength = bytes.byteLength
        const message = readCanvasSyncMessage(bytes)
        messageKind = message.kind
        if (message.kind === 'update') {
          Y.applyUpdate(this.canvas.doc, message.value, remoteOrigin)
          this.noteReceived(message.value)
          void this.readCommands().catch(() => {})
        } else if (message.kind === 'vector') {
          this.serverVector = message.value
          this.noteServerFiles()
          void this.readCommands().catch(() => {})
          this.requestSync()
        } else {
          this.serverVector = message.value
          this.noteServerFiles()
          const version = this.sentVersion
          this.sentVersion = undefined
          if (version === this.editVersion) {
            this.ackedVersion = version
            this.saved()
          } else this.requestSync()
        }
      } catch (error) {
        reportClientError('error', error, {
          operation: 'canvas.syncMessage',
          messageKind,
          messageLength,
        })
        this.status('format-error')
        this.rejectWaits(error instanceof Error ? error : new Error('invalid_canvas_message'))
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close(CANVAS_SYNC_FORMAT_ERROR_CODE)
        }
      }
    }
    socket.onclose = (event) => {
      if (this.socket !== socket) return
      this.socket = undefined
      this.sentVersion = undefined
      clearInterval(this.heartbeat)
      if (this.controller.signal.aborted) return
      if (event.code === CANVAS_SYNC_SESSION_EXPIRED_CODE) {
        if (this.sessionRefreshAttempts >= 1) {
          this.status('permission-error')
          this.rejectWaits(new Error(event.reason))
          return
        }
        this.sessionRefreshAttempts += 1
        void refreshWebSession().then((outcome) => {
          if (this.controller.signal.aborted || this.socket) return
          if (outcome === 'ok' || outcome === 'raced') {
            this.retries = 0
            this.connect()
            return
          }
          this.status('permission-error')
          this.rejectWaits(new Error(event.reason || 'session_expired'))
        })
        return
      }
      if (event.code === CANVAS_SYNC_FORMAT_ERROR_CODE) {
        this.status('format-error')
        this.rejectWaits(new Error(event.reason || 'invalid_canvas_message'))
        return
      }
      if (event.code === 1008 || event.code === 4004) {
        this.status(event.code === 4004 ? 'deleted' : 'permission-error')
        this.rejectWaits(new Error(event.reason))
        return
      }
      this.status('offline')
      this.retry = setTimeout(() => this.connect(), Math.min(30_000, 1000 * 2 ** this.retries++))
    }
  }
  private saved() {
    this.retries = 0
    // 文档已经落盘，图片还在后台上传：还没全部保存，sync() 的等待者要等图片收进文档、再确认一次。
    if (this.uploading) return this.status('syncing')
    if (this.mediaFailure !== undefined) return this.status('media-local')
    this.status(this.missingVideos.size ? 'media-local' : 'saved')
    for (const wait of this.waits) wait.resolve()
    this.waits.clear()
  }
  private rejectWaits(error: unknown) {
    for (const wait of this.waits) wait.reject(error)
    this.waits.clear()
  }
  private readonly missingVideos = new Set<string>()
  private async prepareVideoMedia() {
    if (!this.canvas) return
    const doc = this.canvas.doc
    const videos: ProjectVideoRef[] = readCanvasDocument(doc).nodes.flatMap((node) =>
      node.type === 'video' ? [node.data.video] : [],
    )
    for (const result of canvasResults(doc)) {
      if (
        result.display?.video &&
        (result.adopted || result.display.fileId || result.display.mediaId)
      )
        videos.push(result.display.video)
    }
    const unique = new Map(
      videos
        .filter((video) => !video.mediaId)
        .map((video) => [JSON.stringify([video.taskId, video.outputIndex]), video]),
    )
    for (const key of this.missingVideos) if (!unique.has(key)) this.missingVideos.delete(key)
    for (const [key, video] of unique) {
      if (this.missingVideos.has(key)) continue
      try {
        const media = await mediaJson<{ id: string }>(
          '/video-outputs',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ taskId: video.taskId, outputIndex: video.outputIndex }),
            signal: this.controller.signal,
          },
          130_000,
        )
        this.current()
        promoteCanvasVideoMedia(doc, video, media.id, legacyOrigin)
      } catch (error) {
        // An already-expired legacy video must not prevent saving unrelated document edits.
        if (!(error instanceof MediaRequestError && error.status === 404)) throw error
        this.missingVideos.add(key)
      }
    }
  }
  /** 本次会话里第一次发现某个具体节点/候选缺原图的时间，不能让同一 fileId 的新关联继承旧计时。 */
  private readonly missingSince = new Map<string, number>()
  /** 服务端推过来的更新里每个客户端最远的时钟：服务端发得出来的记录，它自己一定存着。 */
  private readonly receivedClocks = new Map<number, number>()
  /** 仅由服务端响应/推送构成的 Yjs 快照，用于识别服务端已有候选。 */
  private serverSnapshot?: Y.Doc
  /** 服务端存过的「节点 → 本机格式 fileId」引用。 */
  private readonly serverFiles = new Set<string>()
  /** 服务端存过的「候选 id → 本机格式 fileId」引用。 */
  private readonly serverResultFiles = new Set<string>()
  private noteReceived(update: Uint8Array, fullState = false) {
    for (const struct of Y.decodeUpdate(update).structs) {
      const end = struct.id.clock + struct.length
      if (end > (this.receivedClocks.get(struct.id.client) ?? 0))
        this.receivedClocks.set(struct.id.client, end)
    }
    if (fullState) {
      this.serverSnapshot?.destroy()
      this.serverSnapshot = new Y.Doc({ gc: true })
    }
    if (this.serverSnapshot) {
      Y.applyUpdate(this.serverSnapshot, update)
      for (const node of readCanvasDocument(this.serverSnapshot).nodes) {
        const ref = canvasNodeFileRef(node)
        if (ref) this.serverFiles.add(ref)
      }
      for (const result of canvasResults(this.serverSnapshot)) {
        const fileId =
          result.source.type === 'file'
            ? result.source.fileId
            : !result.display?.mediaId
              ? result.display?.fileId
              : undefined
        if (fileId) this.serverResultFiles.add(`${result.id}\u0000${fileId}`)
      }
    }
    this.noteServerFiles()
  }
  /** 当前文档里 data 已在服务端的图片/视频节点，记下它们的 fileId 引用。 */
  private noteServerFiles() {
    if (!this.canvas || !this.serverVector) return
    for (const node of readCanvasDocument(this.canvas.doc).nodes) {
      const data = canvasMediaData(node)
      if (data?.fileId && !data.mediaId && this.serverHoldsNodeData(node.id))
        this.serverFiles.add(`${node.id}\u0000${data.fileId}`)
    }
  }
  /**
   * 服务端是否已经存着这个节点现在的 data（data 这一项的 Yjs 记录在服务端状态向量之内，或是服务端推过来的）。
   * 是的话这一轮发出去的改动里不会带它，本机缺不缺原图都不影响服务端收不收这次保存。
   */
  private serverHoldsNodeData(nodeId: string): boolean {
    if (!this.canvas || !this.serverVector) return false
    const node = this.canvas.doc.getMap<Y.Map<unknown>>('nodes').get(nodeId)
    const item = node?._map.get('data')
    if (!item || item.deleted) return false
    const { client, clock } = item.id
    const known = Math.max(
      Y.decodeStateVector(this.serverVector).get(client) ?? 0,
      this.receivedClocks.get(client) ?? 0,
    )
    return clock < known
  }
  private async prepareMedia() {
    if (!this.canvas) return
    const doc = this.canvas.doc
    // 先列出这一轮要收成云媒体的全部本机原图，按原图去重：同一张图挂在几个节点或候选上只传一次。
    const nodes: { nodeId: string; fileId: string; elsewhere: boolean; createdAt?: number }[] = []
    const device = getCanvasUploaderId()
    const now = Date.now()
    for (const node of readCanvasDocument(doc).nodes) {
      const data = canvasMediaData(node)
      if (!data?.fileId || data.mediaId) continue
      nodes.push({
        nodeId: node.id,
        fileId: data.fileId,
        elsewhere: canvasUploadingElsewhere(
          data,
          device,
          now,
          canvasUploadNodeKey(this.canvas!.doc, node.id),
        ),
        createdAt: data.createdAt,
      })
    }
    // Previously chosen candidates remain durable even after another candidate becomes main.
    const results: { resultId: string; fileId: string; createdAt: number }[] = []
    for (const result of canvasResults(doc)) {
      const fileId =
        result.source.type === 'file'
          ? result.source.fileId
          : !result.display?.mediaId
            ? result.display?.fileId
            : undefined
      if (fileId) results.push({ resultId: result.id, fileId, createdAt: result.createdAt })
    }
    let failure: unknown
    const sources = new Set<string>()
    // 别的设备声明在传、还没过期的上传中节点，本机没有原图是正常的，由那台设备去传；
    // 本机缺原图又没有有效声明（原图被清理、损坏，或那台设备传了 30 分钟还没收成云媒体），仍按缺图报错。
    const pendingAllowed = supportsCanvasPendingMedia()
    // 本机没有原图的（BUG-15）：服务端已经存着这个节点的当前内容时，挡着也补不回来，照常保存其余改动、
    // 节点原样留着（别的设备若还有原图仍能补传）；只在本机、放了很久的摘掉；其余（刚加的、还不知道服务端
    // 有什么）照旧按缺图挡着。
    const lostNodes: { nodeId: string; fileId: string }[] = []
    const lostResults = new Set<string>()
    const lost = (key: string, createdAt: number | undefined) => {
      if (!this.serverVector) return false
      if (typeof createdAt === 'number' && Number.isFinite(createdAt))
        return now - createdAt >= LOST_MEDIA_AGE_MS
      const since = this.missingSince.get(key) ?? now
      this.missingSince.set(key, since)
      return now - since >= LOST_MEDIA_SEEN_MS
    }
    for (const node of nodes) {
      // 别的标签页/设备声明在传、还没过期的，即使本机缓存里也有原图，也交给它传，免得重复上传、互抢声明。
      if (pendingAllowed && node.elsewhere) continue
      const source = this.record.editor.doc.files[node.fileId]
      if (source) {
        sources.add(source)
        this.missingSince.delete(`node:${node.nodeId}:${node.fileId}`)
      } else if (
        this.serverHoldsNodeData(node.nodeId) ||
        this.serverFiles.has(`${node.nodeId}\u0000${node.fileId}`)
      )
        continue
      else if (lost(`node:${node.nodeId}:${node.fileId}`, node.createdAt)) lostNodes.push(node)
      else failure ??= new Error('canvas_media_missing')
    }
    for (const { resultId, fileId, createdAt } of results) {
      const source = this.record.editor.doc.files[fileId]
      if (source) {
        sources.add(source)
        this.missingSince.delete(`result:${resultId}:${fileId}`)
      } else if (this.serverResultFiles.has(`${resultId}\u0000${fileId}`)) continue
      else if (lost(`result:${resultId}:${fileId}`, createdAt)) lostResults.add(resultId)
      else failure ??= new Error('canvas_media_missing')
    }
    const promote = (source: string, mediaId: string) => {
      for (const { nodeId, fileId } of nodes) {
        if (this.record.editor.doc.files[fileId] !== source) continue
        const current = readCanvasDocument(doc).nodes.find((n) => n.id === nodeId)
        if (
          current &&
          canvasMediaData(current) &&
          'fileId' in current.data &&
          current.data.fileId === fileId
        )
          promoteCanvasResultMedia(doc, nodeId, fileId, mediaId, legacyOrigin)
      }
      for (const { resultId, fileId } of results)
        if (this.record.editor.doc.files[fileId] === source)
          promoteCanvasStoredResult(doc, resultId, fileId, mediaId, legacyOrigin)
    }
    // 永远收不了的原图（BUG-10）：不能再拿它挡整张画布的保存，把引用它的节点摘成空图片卡、候选撤掉。
    // 注意本机根本没有原图（files 里查不到）的仍按缺图挡着：那可能是别的设备还在传，摘了会毁掉它的图。
    const rejected = new Map<string, MediaRejection>()
    const drop = () => {
      // 同步已取消或换了账号：不再改这份文档。
      if (
        (!rejected.size && !lostNodes.length && !lostResults.size) ||
        this.controller.signal.aborted ||
        !this.sameAccount()
      )
        return
      const names: Record<MediaRejection, string[]> = { invalid: [], oversized: [], missing: [] }
      const kinds = new Set<MediaRejection>()
      // 上传期间可能有新改动，按当前文档再核对一次；只读一遍文档，不在每个节点上重建整张画布。
      const current = new Map(readCanvasDocument(doc).nodes.map((node) => [node.id, node]))
      doc.transact(() => {
        for (const { nodeId, fileId } of nodes) {
          const source = this.record.editor.doc.files[fileId]
          const kind = source ? rejected.get(source) : undefined
          if (!kind) continue
          const node = current.get(nodeId)
          if (
            !node ||
            !canvasMediaData(node) ||
            !('fileId' in node.data) ||
            node.data.fileId !== fileId
          )
            continue
          if (!dropCanvasNodeFile(doc, nodeId, fileId, legacyOrigin)) continue
          kinds.add(kind)
          if (node.data.name) names[kind].push(node.data.name)
        }
        const dropping = new Map<string, MediaRejection>()
        for (const { fileId } of results) {
          const source = this.record.editor.doc.files[fileId]
          const kind = source ? rejected.get(source) : undefined
          if (kind) dropping.set(fileId, kind)
        }
        for (const [fileId, kind] of dropping)
          if (dropCanvasResultFile(doc, fileId, legacyOrigin)) kinds.add(kind)
        // 本机找不到原图的那几张：期间原图又出现了（例如别处写回了缓存）就不摘。
        for (const { nodeId, fileId } of lostNodes) {
          if (this.record.editor.doc.files[fileId]) continue
          const node = current.get(nodeId)
          if (
            !node ||
            !canvasMediaData(node) ||
            !('fileId' in node.data) ||
            node.data.fileId !== fileId
          )
            continue
          if (!dropCanvasNodeFile(doc, nodeId, fileId, legacyOrigin)) continue
          kinds.add('missing')
          if (node.data.name) names.missing.push(node.data.name)
        }
        for (const resultId of lostResults)
          if (dropCanvasResult(doc, resultId, legacyOrigin)) kinds.add('missing')
      }, legacyOrigin)
      for (const kind of kinds) {
        const list = [...new Set(names[kind])]
        const joined = list.join('、')
        const message =
          kind === 'missing'
            ? list.length
              ? i18next.t('nodes.uploadMissing', { ns: 'canvas', names: joined })
              : i18next.t('nodes.uploadMissingUnnamed', { ns: 'canvas' })
            : kind === 'oversized'
              ? list.length
                ? i18next.t('nodes.uploadTooLarge', { ns: 'canvas', names: joined })
                : i18next.t('nodes.uploadTooLargeUnnamed', { ns: 'canvas' })
              : list.length
                ? i18next.t('nodes.uploadRejected', { ns: 'canvas', names: joined })
                : i18next.t('nodes.uploadRejectedUnnamed', { ns: 'canvas' })
        useStore.getState().showToast(message, 'error')
      }
    }
    // 与旧画布 prepareProjectMedia 同一个写法：同时传 MEDIA_CONCURRENCY 张，传完一张就把它收进文档；
    // 一张失败不拦其余的，全部跑完再报第一条错，下次同步只剩失败的那几张。
    const queue: string[] = []
    for (const source of sources) {
      const known = mediaIdentity(source) ?? this.bindings.get(source)
      if (known) promote(source, known)
      else queue.push(source)
    }
    const total = queue.length
    let done = 0
    if (total) this.progress({ done, total })
    const worker = async () => {
      for (let source = queue.shift(); source !== undefined; source = queue.shift()) {
        try {
          if (pendingAllowed) this.renewLocalClaims(nodes, source)
          const mediaId = (await uploadMediaSource(source, { signal: this.controller.signal }))?.id
          this.current()
          if (!mediaId) throw new Error('canvas_media_missing')
          this.bindings.set(source, mediaId)
          promote(source, mediaId)
          this.progress({ done: ++done, total })
        } catch (error) {
          if (this.controller.signal.aborted || !this.sameAccount()) {
            failure ??= error
            return
          }
          const kind = permanentMediaRejection(error)
          if (kind) rejected.set(source, kind)
          else failure ??= error
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(MEDIA_CONCURRENCY, total) }, worker))
    } finally {
      if (total) this.progress(undefined)
    }
    drop()
    if (failure !== undefined) throw failure
  }
  requestSync = () => {
    clearTimeout(this.debounce)
    this.debounce = setTimeout(() => {
      this.debounce = undefined
      void this.send()
    }, 80)
  }
  /**
   * 文档里只剩服务端也收的本机图片（上传中的图片节点、没有云媒体的视频）时，改动不用等上传。
   * 本机 file 来源的候选结果服务端不收，碰到它就照旧先收成云媒体再发。
   */
  private canSendBeforeMedia() {
    if (!this.canvas || !supportsCanvasPendingMedia()) return false
    if (
      canvasResults(this.canvas.doc).some(
        (result) =>
          result.source.type === 'file' || (!result.display?.mediaId && result.display?.fileId),
      )
    )
      return false
    // 本机缺原图、也没有别的设备有效声明在传的节点不能当「上传中」发出去：走原流程报缺图。
    const files = this.record.editor.doc.files
    const device = getCanvasUploaderId()
    const now = Date.now()
    return readCanvasDocument(this.canvas.doc).nodes.every(
      (node) =>
        (node.type !== 'image' && node.type !== 'video') ||
        !node.data.fileId ||
        !!node.data.mediaId ||
        // 服务端只收本机格式的上传中 fileId；历史数据里格式不合的照旧先上传再发。
        (isLocalCanvasFileId(node.data.fileId) && !!files[node.data.fileId]) ||
        canvasUploadingElsewhere(
          node.data,
          device,
          now,
          canvasUploadNodeKey(this.canvas!.doc, node.id),
        ),
    )
  }
  /**
   * 先发文档前，给本机要传的节点写上「本设备在传、何时开始」：别的设备据此显示上传中，
   * 而不是把任何本机格式的 fileId 都当成有人在传。收成云媒体时由 promote 去掉。
   * renew 为真（这一轮后台上传刚要开始）时，本设备的旧声明也换成现在的时间：上一轮失败后隔了很久
   * 再传，不能让别的设备按旧的开始时间判成过期。
   */
  private claimLocalUploads(renew: boolean) {
    if (!this.canvas) return
    const doc = this.canvas.doc
    const files = this.record.editor.doc.files
    const device = getCanvasUploaderId()
    const now = Date.now()
    const claims: { id: string; data: ImageNodeData }[] = []
    for (const node of readCanvasDocument(doc).nodes) {
      if (node.type !== 'image' && node.type !== 'video') continue
      const { fileId, mediaId, meta } = node.data
      if (
        isLocalCanvasFileId(fileId) &&
        !mediaId &&
        files[fileId] &&
        // 别的标签页/设备的有效声明不抢：由它去传（与 prepareMedia 一致，只在支持上传中节点时）。
        (!supportsCanvasPendingMedia() ||
          !canvasUploadingElsewhere(
            node.data,
            device,
            now,
            canvasUploadNodeKey(this.canvas!.doc, node.id),
          )) &&
        (renew || meta?.[CANVAS_UPLOAD_DEVICE_META] !== device)
      )
        claims.push({ id: node.id, data: node.data })
    }
    if (!claims.length) return
    doc.transact(() => {
      for (const { id, data } of claims)
        updateCanvasNode(
          doc,
          id,
          {
            data: {
              ...data,
              meta: claimCanvasUpload(data, device, now, canvasUploadNodeKey(doc, id)),
            },
          },
          legacyOrigin,
        )
    }, legacyOrigin)
  }
  /**
   * 一张原图真正开始上传时，给挂着它、由本设备声明的节点续上声明时间。一轮要传很多张时，
   * 排在后面的图可能在开头写声明 30 分钟后才开始传；不续期的话别的设备会把它判成过期，
   * 复制项目时放行一份只有本机 fileId 的快照。只续已过了一半有效期的声明，免得每张图都写一次文档。
   */
  private renewLocalClaims(nodes: readonly { nodeId: string; fileId: string }[], source: string) {
    if (!this.canvas) return
    const doc = this.canvas.doc
    const files = this.record.editor.doc.files
    const device = getCanvasUploaderId()
    const now = Date.now()
    const targets = nodes.filter(({ fileId }) => files[fileId] === source)
    if (!targets.length) return
    // 只读一次文档、按 id 建索引：一批有很多张图时，每张开始传都要走一遍。
    const byId = new Map(readCanvasDocument(doc).nodes.map((node) => [node.id, node]))
    const renewed: { id: string; data: ImageNodeData }[] = []
    for (const { nodeId, fileId } of targets) {
      const current = byId.get(nodeId)
      if (!current || (current.type !== 'image' && current.type !== 'video')) continue
      const { data } = current
      if (data.fileId !== fileId || data.mediaId) continue
      if (data.meta?.[CANVAS_UPLOAD_DEVICE_META] !== device) continue
      const since = canvasUploadClaimTime(data, canvasUploadNodeKey(doc, nodeId))
      if (
        Number.isFinite(since) &&
        since - now <= CANVAS_UPLOAD_CLOCK_SKEW_MS &&
        now - since < CANVAS_UPLOAD_STALE_MS / 2
      )
        continue
      renewed.push({ id: nodeId, data })
    }
    if (!renewed.length) return
    const before = this.editVersion
    doc.transact(() => {
      for (const { id, data } of renewed)
        updateCanvasNode(
          doc,
          id,
          {
            data: {
              ...data,
              meta: claimCanvasUpload(data, device, now, canvasUploadNodeKey(doc, id)),
            },
          },
          legacyOrigin,
        )
    }, legacyOrigin)
    this.claimRenewals += this.editVersion - before
  }
  /** 后台上传失败停下时，去掉本标签页对还没收成云媒体的节点写的上传声明。 */
  private releaseLocalUploads() {
    if (!this.canvas) return
    const doc = this.canvas.doc
    const device = getCanvasUploaderId()
    const now = Date.now()
    const released: { id: string; data: ImageNodeData }[] = []
    for (const node of readCanvasDocument(doc).nodes) {
      if (node.type !== 'image' && node.type !== 'video') continue
      if (!node.data.mediaId && node.data.meta?.[CANVAS_UPLOAD_DEVICE_META] === device)
        released.push({ id: node.id, data: node.data })
    }
    if (!released.length) return
    doc.transact(() => {
      for (const { id, data } of released)
        updateCanvasNode(
          doc,
          id,
          { data: { ...data, meta: releaseCanvasUploadClaim(data.meta, now) } },
          legacyOrigin,
        )
    }, legacyOrigin)
  }
  /** 本机有原图、还没收成云媒体的图片节点；别的设备的上传中节点由那台设备传。 */
  private hasLocalImages() {
    if (!this.canvas) return false
    const files = this.record.editor.doc.files
    const device = getCanvasUploaderId()
    const now = Date.now()
    return readCanvasDocument(this.canvas.doc).nodes.some(
      (node) =>
        (node.type === 'image' || node.type === 'video') &&
        !!node.data.fileId &&
        !node.data.mediaId &&
        !!files[node.data.fileId] &&
        // 与 prepareMedia 一致：只有支持上传中节点时才把别处在传的交给别处。
        (!supportsCanvasPendingMedia() ||
          !canvasUploadingElsewhere(
            node.data,
            device,
            now,
            canvasUploadNodeKey(this.canvas!.doc, node.id),
          )),
    )
  }
  /** 一次只跑一轮后台上传；跑的时候又来了改动，就在这一轮结束后再补一轮。 */
  private uploadInBackground() {
    if (this.uploading) {
      this.uploadAgain = true
      return
    }
    let roundVersion = this.editVersion
    this.uploading = (async () => {
      do {
        this.uploadAgain = false
        this.claimRenewals = 0
        roundVersion = this.editVersion
        await this.prepareMedia()
        this.current()
      } while (this.uploadAgain)
    })()
      .then(
        () => {
          this.mediaFailure = undefined
          this.failedUploadVersion = undefined
        },
        (error: unknown) => {
          this.mediaFailure = error
          this.failedUploadVersion = roundVersion
        },
      )
      .finally(() => {
        this.uploading = undefined
        if (this.controller.signal.aborted) return
        if (this.mediaFailure === undefined) {
          // 收进文档的 mediaId 会自己触发同步。一张都没收（节点已删）且服务端已确认到最新版本时，
          // 直接收尾放行等待者；还有帧在途就交给它的回执。
          if (this.sentVersion === undefined && this.ackedVersion === this.editVersion) this.saved()
          else this.requestSync()
          return
        }
        this.status('media-local')
        this.rejectWaits(this.mediaFailure)
        // 这一轮开始后又有改动（例如刚加了新图）：不能就此停下，否则要等到下一次编辑才会再传。
        // 只按文档版本判断：这一轮开始前写的上传声明不算，持续失败不会自己循环重试。
        this.uploadAgain = false
        // 续期声明不算新改动，否则一直失败又传得久的批次会自己循环重试。
        if (this.editVersion - this.claimRenewals !== roundVersion) {
          this.requestSync()
          return
        }
        // 不再自动重传：去掉本标签页写的上传声明并同步出去，别处不再一直显示「上传中」、
        // 复制项目也不再被当成还在上传；用户再改动或手动同步时 claimLocalUploads 会重新声明。
        // 去掉声明本身也是一次改动，把它记成失败版本，免得它触发新一轮上传。
        this.releaseLocalUploads()
        this.failedUploadVersion = this.editVersion
      })
  }
  /** 空白项目在首次编辑、发送消息或主动改名时落到服务端，再接入实时同步。 */
  private materialize(): Promise<void> {
    if (!this.deferredCreate) return Promise.resolve()
    return (this.materializing ??= (async () => {
      this.current()
      if (!this.canvas) throw new Error('canvas_not_ready')
      // 复用空项目时 projectStore.update 可能更新了 experience / sourceProjectId / name，落云端前同步最新元数据。
      const latest = await projectRepository.get(this.project.id)
      this.current()
      if (latest) {
        this.project = { ...this.project, ...latest }
        this.identity = {
          ...this.identity,
          ...(latest.experience ? { experience: latest.experience } : {}),
          ...(latest.sourceProjectId ? { sourceProjectId: latest.sourceProjectId } : {}),
        }
      }
      const nameAtCreate = this.project.name
      try {
        await putCloudProject(
          this.project.id,
          {
            requestId: crypto.randomUUID(),
            baseRevision: 0,
            name: nameAtCreate,
            document: this.identity,
          },
          this.controller.signal,
        )
      } catch (writeError) {
        if (!(writeError instanceof ProjectRequestError && writeError.status === 409))
          throw writeError
      }
      const remote = await getCloudProject(this.project.id, this.controller.signal)
      this.current()
      this.identity = remote.document
      const response = await authenticatedBffFetch(
        `${bffBaseUrl()}/api/projects/${this.project.id}/canvas`,
        { signal: this.controller.signal, cache: 'no-store' },
      )
      if (!response.ok) throw new ProjectRequestError(response.status, 'canvas_load_failed')
      const loaded = new Uint8Array(await response.arrayBuffer())
      this.current()
      Y.applyUpdate(this.canvas.doc, loaded, remoteOrigin)
      this.noteReceived(loaded, true)
      this.current()
      const stillDirty = Boolean(
        this.project.cloud?.nameDirty && this.project.name !== nameAtCreate,
      )
      this.project = await projectRepository.update(this.project.id, {
        cloud: { revision: remote.revision, nameDirty: stillDirty },
        name: stillDirty ? this.project.name : remote.name,
        hasContent: readCanvasDocument(this.canvas.doc).nodes.length > 0 || this.project.hasContent,
      })
      this.deferredCreate = false
      this.quotaBlocked = false
      this.quotaInfo = undefined
      this.publish(this.project)
      this.start()
    })().finally(() => {
      this.materializing = undefined
    }))
  }
  private send(): Promise<void> {
    this.preparing = this.preparing
      .then(async () => {
        this.current()
        if (this.deferredCreate) {
          this.status('syncing')
          await this.materialize()
          this.current()
        }
        let early = this.canSendBeforeMedia()
        if (early) {
          // 视频收成云媒体照旧在发送前做（生成出的视频才有，与上传无关）；本机图片放到后台传。
          await this.prepareVideoMedia()
          if (this.project.cloud?.nameDirty) await this.flushName()
          this.current()
          // 等待期间文档可能又变了（例如加了本机 file 来源的候选）：发之前按最新文档再判断一次。
          early = this.canSendBeforeMedia()
        }
        if (early) {
          if (
            this.hasLocalImages() &&
            (this.uploading || this.failedUploadVersion !== this.editVersion)
          ) {
            // 已有一轮在传时只给新加的节点写声明，不在每次改动时都改写已有声明的时间。
            this.claimLocalUploads(!this.uploading)
            this.uploadInBackground()
          }
        } else {
          // 回到原流程前先等在途的后台上传：已经传上去的原图会记在 bindings 里，不再传第二遍，
          // 也不会有两轮同时改上传进度。
          if (this.uploading) await this.uploading
          // Promotion awaits I/O; include edits made during those awaits before acknowledging this version.
          let preparedVersion: number
          try {
            do {
              preparedVersion = this.editVersion
              await this.prepareVideoMedia()
              await this.prepareMedia()
              if (this.project.cloud?.nameDirty) await this.flushName()
              this.current()
            } while (preparedVersion !== this.editVersion)
          } catch (error) {
            // 前台这轮上传也失败了：和后台失败一样撤掉本标签页的上传声明，别处不再显示「上传中」、
            // 复制也不再被挡；撤销本身是一次改动，记成失败版本，免得它触发后台再传一轮。
            if (!this.controller.signal.aborted && this.sameAccount()) {
              this.releaseLocalUploads()
              this.failedUploadVersion = this.editVersion
            }
            throw error
          }
        }
        // 失败的那几张已经传上去或被删掉：不再拿上一轮的失败拦「已保存」。
        if (!this.uploading && !this.hasLocalImages()) this.mediaFailure = undefined
        if (!this.canvas || this.socket?.readyState !== WebSocket.OPEN || !this.serverVector) {
          this.connect()
          return
        }
        if (this.sentVersion !== undefined) return
        this.sentVersion = this.editVersion
        this.status('syncing')
        this.socket.send(canvasSyncStep2(this.canvas.doc, this.serverVector))
      })
      .catch((error) => {
        if (error instanceof ProjectRequestError && error.code === 'project_quota_exceeded') {
          this.quotaBlocked = true
          if (error.details?.count !== undefined && error.details?.limit !== undefined)
            this.quotaInfo = { count: error.details.count, limit: error.details.limit }
          this.status('quota-error', 'errors:projectSync.project_quota_exceeded')
          this.rejectWaits(error)
          return
        }
        if (this.deferredCreate && navigator.onLine === false) {
          this.status('offline')
          this.rejectWaits(error)
          return
        }
        this.status('media-local')
        this.rejectWaits(error)
      })
    return this.preparing
  }
  sync = async (): Promise<void> => {
    await this.load()
    this.current()
    if (navigator.onLine === false) throw new Error('offline')
    return new Promise<void>((resolve, reject) => {
      const wait = {
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (error: unknown) => {
          clearTimeout(timer)
          reject(error)
        },
      }
      const timer = setTimeout(() => {
        this.waits.delete(wait)
        reject(new Error('canvas_sync_timeout'))
      }, 30_000)
      this.waits.add(wait)
      // 手动同步或清理后自动恢复：清除上限拦截与失败版本，重新尝试同步。
      this.quotaBlocked = false
      this.failedUploadVersion = undefined
      this.requestSync()
    })
  }
  private async readCommands(purpose: CommandReadPurpose = 'passive'): Promise<void> {
    if (purpose === 'after-reverse') {
      const previousRead = this.readingCommands
      if (previousRead) await previousRead.catch(() => {})
    }
    this.current()
    if (purpose === 'passive' && document.visibilityState === 'hidden') return
    if (this.readingCommands) return this.readingCommands
    this.readingCommands = (async () => {
      const response = await authenticatedBffFetch(
        `${bffBaseUrl()}/api/projects/${this.project.id}/canvas/commands`,
        {
          cache: 'no-store',
          signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(15000)]),
        },
      )
      if (!response.ok) throw new ProjectRequestError(response.status, 'canvas_commands_failed')
      const commands: CanvasCommandSummary[] = await response.json()
      this.current()
      this.commandHistory?.accept(commands)
    })().finally(() => {
      this.readingCommands = undefined
    })
    return this.readingCommands
  }
  reload = () => {
    if (this.deferredCreate) return this.sync()
    this.socket?.close()
    this.connect()
    return this.load()
  }
  refresh = async (_force = false) => {
    await this.load()
    this.current()
    if (this.deferredCreate) {
      if (this.hasDeferredPendingWork() && navigator.onLine !== false) this.requestSync()
      return
    }
    const response = await authenticatedBffFetch(
      `${bffBaseUrl()}/api/projects/${this.project.id}/canvas`,
      {
        cache: 'no-store',
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(15_000)]),
      },
    )
    if (!response.ok) throw new ProjectRequestError(response.status, 'canvas_load_failed')
    const update = new Uint8Array(await response.arrayBuffer())
    this.current()
    if (this.canvas) {
      Y.applyUpdate(this.canvas.doc, update, remoteOrigin)
      this.noteReceived(update, true)
    }
    this.projectToEditor()
    await this.readCommands()
  }
  knownMediaId(_fileId: string, source: string | undefined) {
    return source ? (mediaIdentity(source) ?? this.bindings.get(source)) : undefined
  }
  async mediaIdsFor(sources: readonly string[]) {
    const lookup = () =>
      new Map(
        sources.flatMap((source) => {
          const id = this.knownMediaId('', source)
          return id ? [[source, id] as const] : []
        }),
      )
    if (lookup().size === new Set(sources).size) return lookup()
    // A reference to a canvas original waits for its upload, then falls back to inline data.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.sync(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('media_lookup_timeout')), 20_000)
        }),
      ])
    } catch {
      // Sync can fail or time out. Send the ids already known.
    } finally {
      clearTimeout(timer)
    }
    return lookup()
  }
  rename(
    name: string,
    custom = true,
    expectedName?: Parameters<typeof projectRepository.update>[2],
  ) {
    this.localRenaming = this.localRenaming
      .catch(() => {})
      .then(async () => {
        this.current()
        this.project = await projectRepository.update(
          this.project.id,
          { name, customName: custom, cloud: { ...this.project.cloud!, nameDirty: true } },
          expectedName,
        )
        this.publish(this.project)
      })
    return this.localRenaming.then(() => this.flushName())
  }
  private flushName() {
    this.renaming = this.renaming.catch(() => {}).then(() => this.persistName())
    return this.renaming
  }
  private async persistName() {
    this.current()
    if (this.deferredCreate) {
      if (!this.project.customName) return
      try {
        await this.materialize()
      } catch (error) {
        if (error instanceof ProjectRequestError && error.code === 'project_quota_exceeded') {
          this.quotaBlocked = true
          if (error.details?.count !== undefined && error.details?.limit !== undefined)
            this.quotaInfo = { count: error.details.count, limit: error.details.limit }
          this.status('quota-error', 'errors:projectSync.project_quota_exceeded')
        }
        return
      }
      this.current()
      if (!this.project.cloud?.nameDirty) return
    }
    if (this.project.cloud?.revision === 0) {
      // 服务端还没有这个项目：改名只会换来 404。等第一次建完（建的时候已带上当前名字）；
      // 建失败（例如项目数已到上限）就不再发。
      try {
        await this.loading
      } catch {
        return
      }
      this.current()
      if (this.project.cloud?.revision === 0) return
    }
    if (!this.project.cloud?.nameDirty) return
    const name = this.project.name
    const response = await authenticatedBffFetch(
      `${bffBaseUrl()}/api/projects/${this.project.id}/canvas/name`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(10_000)]),
      },
    )
    if (!response.ok) throw new ProjectRequestError(response.status, 'canvas_rename_failed')
    this.current()
    this.localRenaming = this.localRenaming
      .catch(() => {})
      .then(async () => {
        this.current()
        if (this.project.name !== name) return
        this.project = await projectRepository.update(this.project.id, {
          cloud: { ...this.project.cloud!, nameDirty: false },
        })
        this.publish(this.project)
      })
    await this.localRenaming
  }
  async resolveConflict(_choice: 'cloud' | 'copy'): Promise<CanvasProject | undefined> {
    // Keep the complete CRDT graph in an independent local project when a cloud project is deleted.
    if (!this.canvas) return undefined
    const copy = await projectRepository.createRecoveryCopy(
      { ...this.project, kind: projectKind(this.identity) },
      this.record.contents(),
    )
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(nodeCanvasDatabaseName(copy.sceneKey), doc)
    await persistence.whenSynced
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(this.canvas.doc))
    await persistence.destroy()
    doc.destroy()
    this.publish(copy)
    return copy
  }
  dispose() {
    this.controller.abort()
    clearTimeout(this.retry)
    clearTimeout(this.debounce)
    clearInterval(this.heartbeat)
    window.removeEventListener('online', this.resume)
    this.stopLegacy?.()
    this.stopUploadConflicts?.()
    this.socket?.close()
    this.rejectWaits(new Error('project_scope_changed'))
    this.serverSnapshot?.destroy()
    this.serverSnapshot = undefined
    this.canvas?.undo.destroy()
    const doc = this.canvas?.doc
    void this.persistence?.destroy().finally(() => doc?.destroy())
    this.listeners.clear()
  }
}

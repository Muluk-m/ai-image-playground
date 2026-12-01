// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import {
  CANVAS_SYNC_FORMAT_ERROR_CODE,
  canvasOrigin,
  canvasResults,
  canvasSyncAck,
  canvasSyncStep1,
  canvasSyncStep2,
  canvasSyncUpdate,
  canvasUploadingElsewhere,
  canvasUploadNodeKey,
  chooseCanvasResult,
  deleteCanvasNode,
  importLegacyElements,
  insertCanvasNode,
  moveCanvasNodes,
  readCanvasDocument,
  readCanvasSyncMessage,
  recordCanvasResult,
  updateCanvasNode,
  validateCloudCanvas,
} from '@image-playground/shared'
import i18next from 'i18next'
import { afterEach, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { createArtifactDelivery } from '../../../../features/agent/lib/artifactDelivery'
import { artifactBitmap } from '../../../../features/agent/lib/artifactSource'
import { setAgentCanvasSink } from '../../../../features/agent/lib/canvasSink'
import type { AgentToolMessage } from '../../../../features/agent/types'
import { createAgentCanvasSink } from '../../../../features/canvas/lib/agentCanvasSink'
import { CloudNodeProjectSession } from '../../../../features/canvas/lib/cloudNodeProjects'
import { registerNodeCanvasFocus } from '../../../../features/canvas/lib/nodeCanvasFocus'
import type { CanvasCommandSummary } from '../../../../features/canvas/lib/nodeCanvasHistory'
import { type CloudSceneCheckpoint } from '../../../../features/canvas/lib/persistence'
import {
  getCloudProject,
  ProjectRequestError,
  putCloudProject,
} from '../../../../features/canvas/lib/projectClient'
import { projectDocument } from '../../../../features/canvas/lib/projectMedia'
import {
  type CanvasProject,
  projectRepository,
} from '../../../../features/canvas/lib/projectRepository'
import type { SceneRecord } from '../../../../features/canvas/lib/sceneRecord'
import { getCanvasUploaderId } from '../../../../features/canvas/lib/uploadSession'
import { authenticatedBffFetch } from '../../../../lib/authClient'
import { setClientStorageScope } from '../../../../lib/authScope'
import { MediaRequestError } from '../../../../lib/cloudMedia'
import { getDeviceId } from '../../../../lib/deviceId'
import { uploadMediaSource } from '../../../../lib/mediaUpload'
import { captureClientErrors } from '../../../helpers/clientErrors'
import { openSceneRecord } from '../../../helpers/sceneRecord'

const origin = canvasOrigin('user', 'fixture')
vi.mock('../../../../features/canvas/lib/projectClient', () => {
  class ProjectRequestError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      readonly details?: { readonly count?: number; readonly limit?: number },
    ) {
      super(code)
    }
  }
  return {
    getCloudProject: vi.fn(async (id: string) => ({
      id,
      revision: 1,
      name: 'Cloud',
      elementCount: 1,
      document: { version: 1, elements: [] },
    })),
    // 夹具里服务端已经有这个项目：建项目的 PUT 跟真服务端一样回 409。
    putCloudProject: vi.fn(async () => {
      throw new ProjectRequestError(409, 'project_conflict')
    }),
    ProjectRequestError,
  }
})
vi.mock('../../../../features/agent/lib/artifactSource', () => ({
  artifactBitmap: vi.fn(async () => 'data:image/png;base64,AQID'),
}))
vi.mock('../../../../lib/authClient', () => ({ authenticatedBffFetch: vi.fn() }))
const pendingMedia = vi.hoisted(() => ({ supported: false }))
const uploadConflictWatch = vi.hoisted(() => ({
  stopped: 0,
  watches: [] as { canvasLoadsBefore: number; isLocalClient?: (client: number) => boolean }[],
}))
vi.mock('@image-playground/shared', async (importOriginal) => {
  const shared = await importOriginal<typeof import('@image-playground/shared')>()
  return {
    ...shared,
    watchCanvasUploadConflicts: (...args: Parameters<typeof shared.watchCanvasUploadConflicts>) => {
      const stop = shared.watchCanvasUploadConflicts(...args)
      uploadConflictWatch.watches.push({
        canvasLoadsBefore: canvasLoads(),
        isLocalClient: args[3],
      })
      return () => {
        uploadConflictWatch.stopped++
        stop()
      }
    },
  }
})
vi.mock('../../../../lib/clientCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/clientCapabilities')>()),
  supportsCanvasPendingMedia: () => pendingMedia.supported,
}))
vi.mock('../../../../lib/runtimeConfig', () => ({ bffBaseUrl: () => 'http://localhost' }))
const defaultUpload = async () => ({ id: '11111111-1111-4111-8111-111111111111', sha256: '' })
vi.mock('../../../../lib/mediaUpload', () => ({
  uploadMediaSource: vi.fn(async () => ({ id: '11111111-1111-4111-8111-111111111111' })),
}))
const showToast = vi.hoisted(() => vi.fn())
vi.mock('../../../../store', () => ({ useStore: { getState: () => ({ showToast }) } }))
class Socket {
  static OPEN = 1
  static instances: Socket[] = []
  readyState = 1
  binaryType = ''
  sent: Uint8Array[] = []
  onopen?: () => void
  onclose?: (e: { code: number }) => void
  onmessage?: (e: { data: ArrayBuffer }) => void
  constructor() {
    Socket.instances.push(this)
    queueMicrotask(() => this.onopen?.())
  }
  send(data: Uint8Array) {
    this.sent.push(data)
  }
  closeCode?: number
  close(code = 1000) {
    this.closeCode = code
    this.readyState = 3
    this.onclose?.({ code })
  }
  receive(data: Uint8Array) {
    this.onmessage?.({ data: new Uint8Array(data).buffer })
  }
}
const sessions: CloudNodeProjectSession[] = []
afterEach(() => {
  for (const s of sessions.splice(0)) s.dispose()
  // A test that replaces the upload implementation must not leak it into later tests.
  vi.mocked(uploadMediaSource).mockImplementation(defaultUpload)
  showToast.mockClear()
  pendingMedia.supported = false
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Socket.instances = []
})
async function fixture(
  beforeLoad?: (project: CanvasProject, record: SceneRecord, server: Y.Doc) => Promise<void>,
) {
  const project = await projectRepository.create('Cloud', undefined, true)
  const record = await openSceneRecord(project.sceneKey)
  const server = new Y.Doc()
  importLegacyElements(
    server,
    [
      {
        id: 'text',
        type: 'text',
        text: 'Old',
        x: 1,
        y: 2,
        width: 300,
        height: 200,
        fontSize: 16,
        fill: '#fff',
      },
    ],
    origin,
  )
  vi.mocked(authenticatedBffFetch).mockImplementation(async (url) =>
    String(url).endsWith('/canvas/commands')
      ? Response.json([])
      : new Response(new Uint8Array(Y.encodeStateAsUpdate(server)).buffer),
  )
  vi.stubGlobal('WebSocket', Socket)
  await beforeLoad?.(project, record, server)
  const session = new CloudNodeProjectSession(project, record, () => {})
  sessions.push(session)
  await session.load()
  const socket = Socket.instances[Socket.instances.length - 1]!
  socket.receive(canvasSyncStep1(server))
  await vi.waitFor(() =>
    expect(socket.sent.some((bytes) => readCanvasSyncMessage(bytes).kind === 'update')).toBe(true),
  )
  return { session, record, socket, server, project }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((finish, fail) => {
    resolve = finish
    reject = fail
  })
  return { promise, resolve, reject }
}
function canvasLoads() {
  return vi
    .mocked(authenticatedBffFetch)
    .mock.calls.filter(([url, init]) => url.endsWith('/canvas') && !init?.method).length
}
function commandReads() {
  return vi
    .mocked(authenticatedBffFetch)
    .mock.calls.filter(([url, init]) => url.endsWith('/canvas/commands') && !init?.method)
}
function acknowledgeWrites(socket: Socket, server: Y.Doc) {
  const send = socket.send.bind(socket)
  vi.spyOn(socket, 'send').mockImplementation((data) => {
    send(data)
    const message = readCanvasSyncMessage(data)
    if (message.kind !== 'update') return
    Y.applyUpdate(server, message.value)
    queueMicrotask(() => socket.receive(canvasSyncAck(server)))
  })
}
it('dispose stops the upload conflict watcher on the canvas doc', async () => {
  const { session, record } = await fixture()
  const before = uploadConflictWatch.stopped
  session.dispose()
  expect(uploadConflictWatch.stopped).toBe(before + 1)
  record.dispose()
})

it('closes an unreadable sync message with a client-safe code, rejects waits, and does not retry', async () => {
  const reported = captureClientErrors()
  const { session, socket, record } = await fixture()
  const pending = session.sync()
  await Promise.resolve()
  socket.receive(new Uint8Array([255, 255, 255, 255]))
  await expect(pending).rejects.toThrow()
  expect(session.getSnapshot().status).toBe('format-error')
  expect(socket.closeCode).toBe(CANVAS_SYNC_FORMAT_ERROR_CODE)
  expect(socket.closeCode).toBeGreaterThanOrEqual(3000)
  expect(socket.closeCode).toBeLessThanOrEqual(4999)
  expect(socket.closeCode).not.toBe(1008)
  const sockets = Socket.instances.length
  vi.useFakeTimers()
  vi.advanceTimersByTime(60_000)
  expect(Socket.instances.length).toBe(sockets)
  vi.useRealTimers()
  const [batch] = await reported()
  expect(batch?.errors[0]).toMatchObject({
    context: expect.objectContaining({
      operation: 'canvas.syncMessage',
      messageLength: 4,
    }),
  })
  expect(batch?.errors[0]?.name).toEqual(expect.any(String))
  record.dispose()
})
it('still treats a server 1008 close as a permission error and does not retry', async () => {
  const { session, socket, record } = await fixture()
  const pending = session.sync()
  await Promise.resolve()
  socket.onclose?.({ code: 1008 })
  await expect(pending).rejects.toThrow()
  expect(session.getSnapshot().status).toBe('permission-error')
  const sockets = Socket.instances.length
  vi.useFakeTimers()
  vi.advanceTimersByTime(60_000)
  expect(Socket.instances.length).toBe(sockets)
  vi.useRealTimers()
  record.dispose()
})
it('registers the upload conflict watcher before the initial server state and knows earlier client ids', async () => {
  const first = await fixture()
  const firstWatch = uploadConflictWatch.watches[uploadConflictWatch.watches.length - 1]!
  const firstClient = first.session.canvas!.doc.clientID
  expect(firstWatch.isLocalClient?.(firstClient)).toBe(true)
  first.session.dispose()
  const reopened = new CloudNodeProjectSession(first.project, first.record, () => {})
  sessions.push(reopened)
  const loadsBefore = canvasLoads()
  await reopened.load()
  expect(canvasLoads()).toBe(loadsBefore + 1)
  const watch = uploadConflictWatch.watches[uploadConflictWatch.watches.length - 1]!
  expect(watch).not.toBe(firstWatch)
  // 离线期间的本机写入在套用服务端初始状态时才合并，监听必须已经在场。
  expect(watch.canvasLoadsBefore).toBe(loadsBefore)
  expect(reopened.canvas!.doc.clientID).not.toBe(firstClient)
  expect(watch.isLocalClient?.(reopened.canvas!.doc.clientID)).toBe(true)
  expect(watch.isLocalClient?.(firstClient)).toBe(true)
  expect(watch.isLocalClient?.(firstClient + 1)).toBe(false)
  first.record.dispose()
})
it('uses the server migration and does not start a second JSON cloud writer', async () => {
  const { session, record, socket, server } = await fixture()
  expect(readCanvasDocument(session.canvas!.doc).nodes[0]).toMatchObject({ id: 'text', x: 1, y: 2 })
  expect(record.editor.doc.elements[0]).toMatchObject({ id: 'text', text: 'Old' })
  expect(session.getSnapshot().status).toBe('syncing')
  socket.receive(canvasSyncAck(server))
  expect(session.getSnapshot().status).toBe('saved')
  record.dispose()
})
it.each([
  false,
  true,
])('does not fork a clean legacy video archive (kind checkpoint: %s)', async (explicitKind) => {
  const copy = vi.spyOn(projectRepository, 'createRecoveryCopy')
  const { session, record, project } = await fixture(async (project, record) => {
    record.editor.doc.addElements([
      {
        id: 'Legacy',
        type: 'text',
        text: 'Legacy',
        x: 10,
        y: 20,
        width: 300,
        height: 200,
        fontSize: 16,
        fill: '#fff',
      },
    ])
    const document = projectDocument(record.editor.doc, new Map(), 'video', project)!
    const checkpoint: CloudSceneCheckpoint = {
      version: 1,
      name: project.name,
      revision: 1,
      ...(explicitKind ? { legacyKind: 'video' as const } : {}),
      savedContent: JSON.stringify([project.name, document]),
      pending: null,
      conflict: false,
    }
    vi.spyOn(record, 'checkpoint', 'get').mockReturnValue(checkpoint)
    vi.mocked(getCloudProject).mockResolvedValueOnce({
      id: project.id,
      revision: 1,
      name: project.name,
      elementCount: 1,
      createdAt: 1,
      updatedAt: 1,
      document,
    })
  })
  expect(project.kind).toBe('image')
  expect(copy).not.toHaveBeenCalled()
  const recovered = await session.resolveConflict('copy')
  expect(recovered?.kind).toBe('video')
  record.dispose()
})
it('keeps the legacy video identity on an unsynced migration recovery copy', async () => {
  const copy = vi.spyOn(projectRepository, 'createRecoveryCopy')
  const { record } = await fixture(async (project, record) => {
    record.editor.doc.addElements([
      {
        id: 'Saved',
        type: 'text',
        text: 'Saved',
        x: 10,
        y: 20,
        width: 300,
        height: 200,
        fontSize: 16,
        fill: '#fff',
      },
    ])
    const document = projectDocument(record.editor.doc, new Map(), 'video', project)!
    vi.spyOn(record, 'checkpoint', 'get').mockReturnValue({
      version: 1,
      name: project.name,
      revision: 1,
      savedContent: JSON.stringify([project.name, document]),
      pending: null,
      conflict: false,
    })
    record.editor.doc.addElements([
      {
        id: 'Not synced yet',
        type: 'text',
        text: 'Not synced yet',
        x: 30,
        y: 40,
        width: 300,
        height: 200,
        fontSize: 16,
        fill: '#fff',
      },
    ])
    vi.mocked(getCloudProject).mockResolvedValueOnce({
      id: project.id,
      revision: 1,
      name: project.name,
      elementCount: 1,
      createdAt: 1,
      updatedAt: 1,
      document,
    })
  })
  expect(copy).toHaveBeenCalledTimes(1)
  expect(copy.mock.calls[0]?.[0].kind).toBe('video')
  expect((await copy.mock.results[0]?.value)?.kind).toBe('video')
  record.dispose()
})
it('does not call a newer local edit saved when an earlier update is acknowledged', async () => {
  const { session, record, socket, server } = await fixture()
  moveCanvasNodes(session.canvas!.doc, [{ id: 'text', x: 80, y: 90 }], session.canvas!.origin)
  socket.receive(canvasSyncAck(server))
  expect(session.getSnapshot().status).not.toBe('saved')
  await vi.waitFor(() =>
    expect(
      socket.sent.filter((bytes) => readCanvasSyncMessage(bytes).kind === 'update').length,
    ).toBeGreaterThan(1),
  )
  const last = readCanvasSyncMessage(socket.sent[socket.sent.length - 1]!)
  Y.applyUpdate(server, last.value)
  socket.receive(canvasSyncAck(server))
  expect(session.getSnapshot().status).toBe('saved')
  record.dispose()
})
it('merges remote edits without echoing legacy projections and normalizes uploaded media', async () => {
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  const vector = Y.encodeStateVector(server)
  moveCanvasNodes(server, [{ id: 'text', x: 444, y: 555 }], origin)
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  expect(record.editor.doc.elements[0]).toMatchObject({ x: 444, y: 555 })
  record.editor.doc.files = { image: 'data:image/png;base64,aGVsbG8=' }
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'image', type: 'image', x: 0, y: 0, width: 50, height: 50, data: { fileId: 'image' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() =>
    expect(
      readCanvasDocument(session.canvas!.doc).nodes.find((n) => n.id === 'image')?.data,
    ).toMatchObject({
      mediaId: '11111111-1111-4111-8111-111111111111',
      fileId: 'cloud-11111111-1111-4111-8111-111111111111',
    }),
  )
  expect(record.editor.doc.files['cloud-11111111-1111-4111-8111-111111111111']).toBe(
    'aip-media:11111111-1111-4111-8111-111111111111',
  )
  record.dispose()
})

it('retries a failed media upload through sync without another edit or reconnect', async () => {
  const { session, record, socket, server } = await fixture()
  for (const bytes of socket.sent) {
    const message = readCanvasSyncMessage(bytes)
    if (message.kind === 'update') Y.applyUpdate(server, message.value)
  }
  socket.receive(canvasSyncAck(server))
  expect(session.getSnapshot().status).toBe('saved')
  const source = 'data:image/png;base64,aGVsbG8='
  const mediaId = '33333333-3333-4333-8333-333333333333'
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockRejectedValueOnce(new Error('upload unavailable'))
    .mockResolvedValueOnce({ id: mediaId, sha256: 'retry-fixture' })
  record.editor.doc.files = { image: source }
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'image', type: 'image', x: 0, y: 0, width: 50, height: 50, data: { fileId: 'image' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('media-local'))
  expect(readCanvasDocument(server).nodes.map((node) => node.id)).toEqual(['text'])
  const sent = socket.sent.length
  const synced = session.sync()
  await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(sent))
  for (const bytes of socket.sent.slice(sent)) {
    const message = readCanvasSyncMessage(bytes)
    if (message.kind === 'update') Y.applyUpdate(server, message.value)
  }
  const nodes = readCanvasDocument(server).nodes
  expect(nodes.map((node) => node.id).sort()).toEqual(['image', 'text'])
  expect(nodes.find((node) => node.id === 'image')?.data).toMatchObject({
    mediaId,
    fileId: `cloud-${mediaId}`,
  })
  expect(session.getSnapshot().status).toBe('syncing')
  socket.receive(canvasSyncAck(server))
  await synced
  expect(session.getSnapshot().status).toBe('saved')
  expect(Socket.instances).toHaveLength(1)
  expect(vi.mocked(uploadMediaSource).mock.calls.map(([value]) => value)).toEqual([source, source])
  record.dispose()
})

it('uploads several new images at once and shares one upload per original', async () => {
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const uploads = Array.from({ length: 4 }, () =>
    deferred<NonNullable<Awaited<ReturnType<typeof uploadMediaSource>>>>(),
  )
  const sources = uploads.map((_, index) => `data:image/png;base64,${btoa(`image-${index}`)}`)
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementation(async (source) => uploads[sources.indexOf(source)]!.promise)
  record.editor.doc.files = {
    ...Object.fromEntries(sources.map((source, index) => [`f${index}`, source])),
    copy: sources[0]!,
  }
  session.canvas!.doc.transact(() => {
    for (const [index, fileId] of ['f0', 'f1', 'f2', 'f3', 'copy'].entries())
      insertCanvasNode(
        session.canvas!.doc,
        {
          id: `n${index}`,
          type: 'image',
          x: index * 60,
          y: 0,
          width: 50,
          height: 50,
          data: { fileId },
        },
        session.canvas!.origin,
      )
  }, session.canvas!.origin)
  // All four originals are in flight together; the second node for the same original waits for it.
  await vi.waitFor(() => expect(uploadMediaSource).toHaveBeenCalledTimes(4))
  expect(vi.mocked(uploadMediaSource).mock.calls.map(([source]) => source)).toEqual(sources)
  for (const [index, upload] of [...uploads.entries()].reverse())
    upload.resolve({ id: `4444444${index}-4444-4444-8444-444444444444`, sha256: `s${index}` })
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('saved'))
  const saved = readCanvasDocument(server).nodes.filter((node) => node.type === 'image')
  expect(Object.fromEntries(saved.map((node) => [node.id, node.data.mediaId]))).toEqual({
    n0: '44444440-4444-4444-8444-444444444444',
    n1: '44444441-4444-4444-8444-444444444444',
    n2: '44444442-4444-4444-8444-444444444444',
    n3: '44444443-4444-4444-8444-444444444444',
    n4: '44444440-4444-4444-8444-444444444444',
  })
  expect(uploadMediaSource).toHaveBeenCalledTimes(4)
  record.dispose()
})

it('keeps uploading the other images when one fails and retries only the failed one', async () => {
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const sources = ['a', 'b', 'c'].map((name) => `data:image/png;base64,${btoa(name)}`)
  let failOnce = true
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementation(async (source) => {
      const index = sources.indexOf(source)
      if (index === 1 && failOnce) {
        failOnce = false
        throw new Error('upload unavailable')
      }
      return { id: `5555555${index}-5555-4555-8555-555555555555`, sha256: `s${index}` }
    })
  record.editor.doc.files = { a: sources[0]!, b: sources[1]!, c: sources[2]! }
  session.canvas!.doc.transact(() => {
    for (const [index, fileId] of ['a', 'b', 'c'].entries())
      insertCanvasNode(
        session.canvas!.doc,
        { id: fileId, type: 'image', x: index * 60, y: 0, width: 50, height: 50, data: { fileId } },
        session.canvas!.origin,
      )
  }, session.canvas!.origin)
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('media-local'))
  const local = readCanvasDocument(session.canvas!.doc).nodes
  expect(local.find((node) => node.id === 'a')?.data).toMatchObject({
    mediaId: '55555550-5555-4555-8555-555555555555',
  })
  expect(local.find((node) => node.id === 'c')?.data).toMatchObject({
    mediaId: '55555552-5555-4555-8555-555555555555',
  })
  expect(local.find((node) => node.id === 'b')?.data).toMatchObject({ fileId: 'b' })
  await session.sync()
  expect(
    vi
      .mocked(uploadMediaSource)
      .mock.calls.map(([source]) => source)
      .sort(),
  ).toEqual([...sources, sources[1]!].sort())
  expect(
    readCanvasDocument(server)
      .nodes.filter((node) => node.type === 'image')
      .map((node) => node.data.mediaId)
      .sort(),
  ).toEqual([
    '55555550-5555-4555-8555-555555555555',
    '55555551-5555-4555-8555-555555555555',
    '55555552-5555-4555-8555-555555555555',
  ])
  record.dispose()
})
it.each([
  [
    'an empty or undecodable file',
    () => new MediaRequestError(422, 'media_invalid_image'),
    'uploadRejected',
  ],
  ['an oversized image', () => new MediaRequestError(413, 'media_too_large'), 'uploadTooLarge'],
  [
    'an over-pixel image',
    () => new MediaRequestError(422, 'media_image_pixels_exceeded'),
    'uploadTooLarge',
  ],
  ['an unsupported local source', () => new Error('unsupported_local_media'), 'uploadRejected'],
])('saves the rest of the canvas when %s can never be uploaded (BUG-10)', async (_name, reject, toastKey) => {
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const zero = 'data:image/png;base64,'
  const ok = `data:image/png;base64,${btoa('ok')}`
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementation(async (source) => {
      if (source === zero) throw reject()
      return { id: '66666666-6666-4666-8666-666666666666', sha256: 'ok' }
    })
  const { doc } = session.canvas!
  record.editor.doc.files = { zero, ok }
  insertCanvasNode(
    doc,
    {
      id: 'zero',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: { fileId: 'zero', name: 'zero.png', naturalWidth: 1, naturalHeight: 1 },
    },
    session.canvas!.origin,
  )
  recordCanvasResult(
    doc,
    {
      id: 'zero-upload',
      nodeId: 'zero',
      kind: 'image',
      source: { type: 'file', fileId: 'zero' },
      createdAt: 1,
    },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('saved'))
  // 之后的正常上传也照样保存，不会被那张坏图一直挡住。
  insertCanvasNode(
    doc,
    { id: 'ok', type: 'image', x: 60, y: 0, width: 50, height: 50, data: { fileId: 'ok' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() =>
    expect(readCanvasDocument(server).nodes.find((n) => n.id === 'ok')?.data).toMatchObject({
      mediaId: '66666666-6666-4666-8666-666666666666',
    }),
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('saved'))
  const saved = readCanvasDocument(server).nodes.find((n) => n.id === 'zero')
  expect(saved?.data).toEqual({ name: 'zero.png' })
  expect(showToast).toHaveBeenCalledTimes(1)
  expect(showToast.mock.calls[0]?.[1]).toBe('error')
  // 超限的图不是坏图，提示不能说“为空或已损坏”。
  expect(String(showToast.mock.calls[0]?.[0])).toBe(
    i18next.t(toastKey === 'uploadTooLarge' ? 'nodes.uploadTooLarge' : 'nodes.uploadRejected', {
      ns: 'canvas',
      names: 'zero.png',
    }),
  )
  expect(canvasResults(server).some((r) => r.id === 'zero-upload')).toBe(false)
  // 坏图只试一次，不会每轮同步都再传一遍。
  expect(
    vi.mocked(uploadMediaSource).mock.calls.filter(([source]) => source === zero),
  ).toHaveLength(1)
  record.dispose()
})

it('drops an unusable image uploaded in the background once pending media is on (BUG-10)', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const zero = 'data:image/png;base64,'
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementation(async () => {
      throw new MediaRequestError(422, 'media_invalid_image')
    })
  record.editor.doc.files = { zero }
  insertCanvasNode(
    session.canvas!.doc,
    {
      id: 'zero',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: { fileId: 'zero', name: 'zero.png' },
    },
    session.canvas!.origin,
  )
  // 上传声明连同原图一起摘掉，别处不会一直显示「上传中」。
  await vi.waitFor(() =>
    expect(readCanvasDocument(server).nodes.find((n) => n.id === 'zero')?.data).toEqual({
      name: 'zero.png',
    }),
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('saved'))
  moveCanvasNodes(session.canvas!.doc, [{ id: 'text', x: 21, y: 12 }], session.canvas!.origin)
  await session.sync()
  expect(readCanvasDocument(server).nodes.find((n) => n.id === 'text')).toMatchObject({
    x: 21,
    y: 12,
  })
  expect(showToast).toHaveBeenCalledTimes(1)
  expect(uploadMediaSource).toHaveBeenCalledTimes(1)
  record.dispose()
})

it('tells the user when only a candidate used the unusable image', async () => {
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockRejectedValue(new MediaRequestError(422, 'media_invalid_image'))
  const { doc } = session.canvas!
  record.editor.doc.files = { bad: 'data:image/png;base64,' }
  insertCanvasNode(
    doc,
    { id: 'image', type: 'image', x: 0, y: 0, width: 50, height: 50, data: {} },
    session.canvas!.origin,
  )
  recordCanvasResult(
    doc,
    {
      id: 'bad',
      nodeId: 'image',
      kind: 'image',
      source: { type: 'file', fileId: 'bad' },
      createdAt: 1,
    },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('saved'))
  expect(canvasResults(server)).toEqual([])
  expect(showToast).toHaveBeenCalledTimes(1)
  record.dispose()
})

it('keeps the local image and retries when an upload fails for a reason that may pass later', async () => {
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockRejectedValue(new MediaRequestError(503, 'media_network_error'))
  record.editor.doc.files = { image: 'data:image/png;base64,aGVsbG8=' }
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'image', type: 'image', x: 0, y: 0, width: 50, height: 50, data: { fileId: 'image' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('media-local'))
  expect(
    readCanvasDocument(session.canvas!.doc).nodes.find((n) => n.id === 'image')?.data,
  ).toMatchObject({ fileId: 'image' })
  await expect(session.sync()).rejects.toMatchObject({ code: 'media_network_error' })
  expect(uploadMediaSource).toHaveBeenCalledTimes(2)
  record.dispose()
})

it('does not strip an image whose original is not on this device', async () => {
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource).mockClear()
  record.editor.doc.files = {}
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'image', type: 'image', x: 0, y: 0, width: 50, height: 50, data: { fileId: 'gone' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('media-local'))
  expect(
    readCanvasDocument(session.canvas!.doc).nodes.find((n) => n.id === 'image')?.data,
  ).toMatchObject({ fileId: 'gone' })
  expect(uploadMediaSource).not.toHaveBeenCalled()
  record.dispose()
})

const uploaded = '66666666-6666-4666-8666-666666666666'
function serverNode(server: Y.Doc, id: string) {
  return readCanvasDocument(server).nodes.find((node) => node.id === id)
}

it('never writes an image node without its media while pending media is switched off', async () => {
  // 开关关着（分阶段上线第一阶段）：旧版页面不能读到只有本机 fileId 的节点，文档等图片上云后才带上它。
  pendingMedia.supported = false
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const upload = deferred<NonNullable<Awaited<ReturnType<typeof uploadMediaSource>>>>()
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementationOnce(() => upload.promise)
  const seen: unknown[] = []
  server.on('update', () => {
    const node = serverNode(server, 'photo')
    if (node) seen.push(node.data)
  })
  record.editor.doc.files = { photo: 'data:image/png;base64,cGhvdG8=' }
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'photo', type: 'image', x: 0, y: 0, width: 50, height: 50, data: { fileId: 'photo' } },
    session.canvas!.origin,
  )
  const sync = session.sync()
  await vi.waitFor(() => expect(uploadMediaSource).toHaveBeenCalledTimes(1))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(serverNode(server, 'photo')).toBeUndefined()
  upload.resolve({ id: uploaded, sha256: 'photo' })
  await sync
  expect(serverNode(server, 'photo')?.data).toMatchObject({
    mediaId: uploaded,
    fileId: `cloud-${uploaded}`,
  })
  expect(serverNode(server, 'photo')?.data).not.toHaveProperty('meta.uploadDevice')
  expect(seen.length).toBeGreaterThan(0)
  for (const data of seen) expect(data).toMatchObject({ mediaId: uploaded })
  record.dispose()
})

it('saves edits while an image uploads, then the image once it lands', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const upload = deferred<NonNullable<Awaited<ReturnType<typeof uploadMediaSource>>>>()
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementationOnce(() => upload.promise)
  const doc = session.canvas!.doc
  record.editor.doc.files = { photo: 'data:image/png;base64,cGhvdG8=' }
  insertCanvasNode(
    doc,
    { id: 'photo', type: 'image', x: 0, y: 0, width: 50, height: 50, data: { fileId: 'photo' } },
    session.canvas!.origin,
  )
  // 节点和它的位置先到服务端：没有 mediaId，只带本机 fileId 和「本设备在传」的声明；服务端校验照收。
  await vi.waitFor(() =>
    expect(serverNode(server, 'photo')?.data).toEqual({
      fileId: 'photo',
      meta: {
        uploadDevice: getCanvasUploaderId(),
        uploadStartedAt: expect.any(String),
        uploadLeaseAt: expect.any(String),
        uploadLeaseFor: expect.any(String),
      },
    }),
  )
  validateCloudCanvas(server, { version: 1, elements: [] })
  await vi.waitFor(() =>
    expect(session.getSnapshot()).toEqual({
      status: 'syncing',
      message: null,
      upload: { done: 0, total: 1 },
    }),
  )
  let synced = false
  const sync = session.sync().then(() => {
    synced = true
  })
  moveCanvasNodes(doc, [{ id: 'photo', x: 70, y: 80 }], session.canvas!.origin)
  await vi.waitFor(() => expect(serverNode(server, 'photo')).toMatchObject({ x: 70, y: 80 }))
  // 挪动已经保存，但图片还没上云：sync() 的等待者照旧要等图片。
  await Promise.resolve()
  expect(synced).toBe(false)
  expect(session.getSnapshot().status).toBe('syncing')
  upload.resolve({ id: uploaded, sha256: 'photo' })
  await sync
  expect(serverNode(server, 'photo')).toMatchObject({
    x: 70,
    y: 80,
    data: { mediaId: uploaded, fileId: `cloud-${uploaded}` },
  })
  // 收成云媒体后去掉上传声明。
  expect(serverNode(server, 'photo')?.data).toMatchObject({ meta: { contentIdentity: 'photo' } })
  expect(serverNode(server, 'photo')?.data).not.toHaveProperty('meta.uploadDevice')
  expect(session.getSnapshot()).toEqual({ status: 'saved', message: null })
  expect(uploadMediaSource).toHaveBeenCalledTimes(1)
  record.dispose()
})

it.each([
  'claim',
  'release',
] as const)('uses a bound current lease after inheriting a future %s', async (kind) => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const future = String(now + 60 * 60_000)
  const meta: Record<string, string> =
    kind === 'claim'
      ? { uploadDevice: 'old-fast-device', uploadStartedAt: future }
      : { uploadReleasedAt: future }
  const upload = deferred<NonNullable<Awaited<ReturnType<typeof uploadMediaSource>>>>()
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementationOnce(() => upload.promise)
  record.editor.doc.files = { photo: 'data:image/png;base64,cGhvdG8=' }
  insertCanvasNode(
    session.canvas!.doc,
    {
      id: 'photo',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: { fileId: 'photo', meta },
    },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(uploadMediaSource).toHaveBeenCalledTimes(1))
  await vi.waitFor(() => {
    const image = readCanvasDocument(server).nodes.find((n) => n.type === 'image')!
    expect(Number(image.data.meta?.uploadStartedAt)).toBeGreaterThan(Number(future))
    expect(
      canvasUploadingElsewhere(image.data, 'observer', now, canvasUploadNodeKey(server, image.id)),
    ).toBe(true)
  })
  upload.resolve({ id: uploaded, sha256: 'photo' })
  await session.sync()
  expect(serverNode(server, 'photo')?.data).toMatchObject({ mediaId: uploaded })
  expect(serverNode(server, 'photo')?.data).not.toHaveProperty('meta.uploadLeaseFor')
  record.dispose()
})

it('keeps edits saved when a background upload fails, and retries the image on sync', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockRejectedValueOnce(new Error('upload unavailable'))
    .mockResolvedValueOnce({ id: uploaded, sha256: 'retry' })
  record.editor.doc.files = { photo: 'data:image/png;base64,cGhvdG8=' }
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'photo', type: 'image', x: 5, y: 6, width: 50, height: 50, data: { fileId: 'photo' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('media-local'))
  expect(session.getSnapshot().upload).toBeUndefined()
  expect(serverNode(server, 'photo')).toMatchObject({ x: 5, y: 6, data: { fileId: 'photo' } })
  await session.sync()
  expect(serverNode(server, 'photo')?.data).toMatchObject({ mediaId: uploaded })
  expect(session.getSnapshot().status).toBe('saved')
  expect(uploadMediaSource).toHaveBeenCalledTimes(2)
  record.dispose()
})

it('uploads an image added during a failed round without waiting for another edit', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  let failFirst!: (error: Error) => void
  const first = new Promise<never>((_, reject) => {
    failFirst = reject
  })
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementationOnce(() => first)
    .mockResolvedValue({ id: uploaded, sha256: 'retry' })
  const doc = session.canvas!.doc
  record.editor.doc.files = {
    photo: 'data:image/png;base64,cGhvdG8=',
    later: 'data:image/png;base64,bGF0ZXI=',
  }
  insertCanvasNode(
    doc,
    { id: 'photo', type: 'image', x: 0, y: 0, width: 50, height: 50, data: { fileId: 'photo' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(uploadMediaSource).toHaveBeenCalledTimes(1))
  insertCanvasNode(
    doc,
    { id: 'later', type: 'image', x: 60, y: 0, width: 50, height: 50, data: { fileId: 'later' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(serverNode(server, 'later')).toBeDefined())
  failFirst(new Error('upload unavailable'))
  // 第一轮失败了，但失败前加进来的新图不用等下一次编辑：失败后立即补一轮，连同失败的那张一起再传。
  await vi.waitFor(() =>
    expect(serverNode(server, 'later')?.data).toMatchObject({ mediaId: uploaded }),
  )
  await vi.waitFor(() =>
    expect(serverNode(server, 'photo')?.data).toMatchObject({ mediaId: uploaded }),
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('saved'))
  record.dispose()
})

it.each([
  20 * 60_000,
  -6 * 60_000,
])('renews a queued image lease after a clock change of %i ms', async (elapsed) => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const uploads = Array.from({ length: 5 }, () =>
    deferred<NonNullable<Awaited<ReturnType<typeof uploadMediaSource>>>>(),
  )
  const sources = uploads.map((_, index) => `data:image/png;base64,${btoa(`late-${index}`)}`)
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementation(async (source) => uploads[sources.indexOf(source)]!.promise)
  record.editor.doc.files = Object.fromEntries(
    sources.map((source, index) => [`f${index}`, source]),
  )
  const doc = session.canvas!.doc
  doc.transact(() => {
    for (let index = 0; index < 5; index++)
      insertCanvasNode(
        doc,
        {
          id: `n${index}`,
          type: 'image',
          x: index * 60,
          y: 0,
          width: 50,
          height: 50,
          data: { fileId: `f${index}` },
        },
        session.canvas!.origin,
      )
  }, session.canvas!.origin)
  await vi.waitFor(() => expect(uploadMediaSource).toHaveBeenCalledTimes(4))
  const startedAt = (id: string) =>
    Number(
      (serverNode(server, id)?.data as { meta?: Record<string, string> } | undefined)?.meta
        ?.uploadLeaseAt,
    )
  await vi.waitFor(() => expect(startedAt('n4')).toBeGreaterThan(0))
  const claimed = startedAt('n4')
  // 第五张开始前已过半个有效期，或本机时钟被调回：都要重新写可识别的有效声明。
  const later = Date.now() + elapsed
  const now = vi.spyOn(Date, 'now').mockReturnValue(later)
  try {
    // 第一张失败（不收进文档，这一轮就没有别的改动），空出的位置开始传第五张。
    uploads[0]!.reject(new Error('upload unavailable'))
    await vi.waitFor(() => expect(uploadMediaSource).toHaveBeenCalledTimes(5))
    await vi.waitFor(() => expect(startedAt('n4')).toBeGreaterThanOrEqual(later))
    await vi.waitFor(() => expect(startedAt('n4')).not.toBe(claimed))
    // 已经在传的那几张不跟着续：只有开始传的那张写文档。
    expect(startedAt('n1')).toBe(claimed)
    // 续期不算新改动：这一轮失败时照旧停下、撤掉声明，不会自己再传一轮。
    for (const upload of uploads.slice(1)) upload.reject(new Error('upload unavailable'))
    await vi.waitFor(() => expect(session.getSnapshot().status).toBe('media-local'))
    await vi.waitFor(() =>
      expect(serverNode(server, 'n4')?.data).not.toHaveProperty('meta.uploadDevice'),
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(uploadMediaSource).toHaveBeenCalledTimes(5)
  } finally {
    now.mockRestore()
  }
  vi.mocked(uploadMediaSource).mockReset()
  record.dispose()
})

it('does not keep retrying an upload that keeps failing when nothing new was added', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource).mockClear().mockRejectedValue(new Error('upload unavailable'))
  record.editor.doc.files = { photo: 'data:image/png;base64,cGhvdG8=' }
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'photo', type: 'image', x: 5, y: 6, width: 50, height: 50, data: { fileId: 'photo' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('media-local'))
  // 上传声明的写入也算改动：持续失败时不能因此一轮接一轮地重传。
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(vi.mocked(uploadMediaSource).mock.calls.length).toBeLessThanOrEqual(2)
  expect(session.getSnapshot().status).toBe('media-local')
  // 停下不再重传时去掉本标签页的上传声明并同步出去：别处不再一直显示「上传中」，复制也不再被挡。
  await vi.waitFor(() => {
    expect(serverNode(server, 'photo')?.data).toMatchObject({ fileId: 'photo' })
    expect(serverNode(server, 'photo')?.data).not.toHaveProperty('meta.uploadDevice')
    expect(serverNode(server, 'photo')?.data).not.toHaveProperty('meta.uploadStartedAt')
  })
  expect(vi.mocked(uploadMediaSource).mock.calls.length).toBeLessThanOrEqual(2)
  vi.mocked(uploadMediaSource).mockReset()
  record.dispose()
})

it('retries a background upload that stopped after failing once the browser comes back online', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource).mockClear().mockRejectedValue(new Error('offline'))
  record.editor.doc.files = { photo: 'data:image/png;base64,cGhvdG8=' }
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'photo', type: 'image', x: 5, y: 6, width: 50, height: 50, data: { fileId: 'photo' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('media-local'))
  await vi.waitFor(() =>
    expect(serverNode(server, 'photo')?.data).not.toHaveProperty('meta.uploadDevice'),
  )
  const failedCalls = vi.mocked(uploadMediaSource).mock.calls.length
  // 网络恢复：不用等用户再改动，重新上传一次。
  vi.mocked(uploadMediaSource).mockClear().mockResolvedValue({ id: uploaded, sha256: 'online' })
  window.dispatchEvent(new Event('online'))
  await vi.waitFor(() => expect(serverNode(server, 'photo')?.data).toHaveProperty('mediaId'))
  expect(failedCalls).toBeGreaterThan(0)
  expect(uploadMediaSource).toHaveBeenCalled()
  vi.mocked(uploadMediaSource).mockReset()
  record.dispose()
})

it('treats an upload claimed by another tab of the same browser as uploading elsewhere', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const vector = Y.encodeStateVector(server)
  // 同一浏览器的另一个标签页在传：设备 ID 相同，但原图只在那个标签页内存里。
  insertCanvasNode(
    server,
    {
      id: 'other-tab',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: {
        fileId: 'tab-photo',
        meta: { uploadDevice: `${getDeviceId()}:othertab`, uploadStartedAt: String(Date.now()) },
      },
    },
    origin,
  )
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  vi.mocked(uploadMediaSource).mockClear()
  moveCanvasNodes(session.canvas!.doc, [{ id: 'text', x: 21, y: 22 }], session.canvas!.origin)
  await session.sync()
  expect(serverNode(server, 'text')).toMatchObject({ x: 21, y: 22 })
  expect(session.getSnapshot().status).toBe('saved')
  expect(uploadMediaSource).not.toHaveBeenCalled()
  expect(getCanvasUploaderId()).not.toBe(getDeviceId())
  record.dispose()
})

it('does not take over or re-upload an image another tab is uploading even when its bitmap is cached here', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const vector = Y.encodeStateVector(server)
  const claim = { uploadDevice: `${getDeviceId()}:othertab`, uploadStartedAt: String(Date.now()) }
  insertCanvasNode(
    server,
    {
      id: 'other-tab',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: { fileId: 'tab-photo', meta: claim },
    },
    origin,
  )
  // 本标签页从 IndexedDB 场景缓存里也拿到了这张原图。
  record.editor.doc.files = { 'tab-photo': 'data:image/png;base64,cGhvdG8=' }
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  vi.mocked(uploadMediaSource).mockClear()
  moveCanvasNodes(session.canvas!.doc, [{ id: 'text', x: 23, y: 24 }], session.canvas!.origin)
  await session.sync()
  expect(serverNode(server, 'text')).toMatchObject({ x: 23, y: 24 })
  expect(uploadMediaSource).not.toHaveBeenCalled()
  expect(serverNode(server, 'other-tab')?.data).toMatchObject({ meta: claim })
  record.dispose()
})

it('still uploads a cached image claimed elsewhere when pending media is unsupported', async () => {
  pendingMedia.supported = false
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const vector = Y.encodeStateVector(server)
  const claim = { uploadDevice: `${getDeviceId()}:othertab`, uploadStartedAt: String(Date.now()) }
  insertCanvasNode(
    server,
    {
      id: 'other-tab',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: { fileId: 'tab-photo', meta: claim },
    },
    origin,
  )
  // 本标签页从 IndexedDB 场景缓存里也拿到了这张原图。
  record.editor.doc.files = { 'tab-photo': 'data:image/png;base64,cGhvdG8=' }
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  vi.mocked(uploadMediaSource).mockClear().mockResolvedValue({ id: uploaded, sha256: 'legacy' })
  moveCanvasNodes(session.canvas!.doc, [{ id: 'text', x: 23, y: 24 }], session.canvas!.origin)
  await session.sync()
  expect(serverNode(server, 'text')).toMatchObject({ x: 23, y: 24 })
  // 不支持上传中节点时服务端不收本机 fileId：照旧先传成云媒体再发。
  expect(uploadMediaSource).toHaveBeenCalled()
  expect(serverNode(server, 'other-tab')?.data).toHaveProperty('mediaId')
  vi.mocked(uploadMediaSource).mockReset()
  record.dispose()
})

it('clears an upload failure once the failed image is deleted', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource).mockClear().mockRejectedValueOnce(new Error('upload unavailable'))
  record.editor.doc.files = { photo: 'data:image/png;base64,cGhvdG8=' }
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'photo', type: 'image', x: 5, y: 6, width: 50, height: 50, data: { fileId: 'photo' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('media-local'))
  deleteCanvasNode(session.canvas!.doc, 'photo', session.canvas!.origin)
  await session.sync()
  expect(serverNode(server, 'photo')).toBeUndefined()
  expect(session.getSnapshot().status).toBe('saved')
  expect(uploadMediaSource).toHaveBeenCalledTimes(1)
  record.dispose()
})

it("saves around another device's image that is still uploading", async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const vector = Y.encodeStateVector(server)
  insertCanvasNode(
    server,
    {
      id: 'elsewhere',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: {
        fileId: 'x1',
        meta: { uploadDevice: 'other-device', uploadStartedAt: String(Date.now()) },
      },
    },
    origin,
  )
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  vi.mocked(uploadMediaSource).mockClear()
  moveCanvasNodes(session.canvas!.doc, [{ id: 'text', x: 33, y: 44 }], session.canvas!.origin)
  await session.sync()
  expect(serverNode(server, 'text')).toMatchObject({ x: 33, y: 44 })
  expect(session.getSnapshot().status).toBe('saved')
  expect(uploadMediaSource).not.toHaveBeenCalled()
  record.dispose()
})

it('saves around a server-held image whose original is gone and whose upload claim expired (BUG-15)', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const vector = Y.encodeStateVector(server)
  // 那台设备 31 分钟前声明在传，至今没收成云媒体，这台设备也没有原图。
  // 节点本身服务端早就存着：其余改动不带它，不该被它一直挡住（旧画布「还没保存完」消不掉）。
  const data = {
    fileId: 'x2',
    name: 'corrupt.png',
    meta: { uploadDevice: 'other-device', uploadStartedAt: String(Date.now() - 31 * 60_000) },
  }
  insertCanvasNode(
    server,
    { id: 'stale', type: 'image', x: 0, y: 0, width: 50, height: 50, data },
    origin,
  )
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  vi.mocked(uploadMediaSource).mockClear()
  moveCanvasNodes(session.canvas!.doc, [{ id: 'text', x: 5, y: 6 }], session.canvas!.origin)
  await session.sync()
  expect(serverNode(server, 'text')).toMatchObject({ x: 5, y: 6 })
  expect(session.getSnapshot().status).toBe('saved')
  // 节点原样留着：还有原图的那台设备之后照样能把它传上去。
  expect(serverNode(server, 'stale')?.data).toEqual(data)
  expect(serverNode(server, 'stale')?.data).not.toHaveProperty('mediaId')
  expect(uploadMediaSource).not.toHaveBeenCalled()
  expect(showToast).not.toHaveBeenCalled()
  record.dispose()
})

it('keeps a server-held unfinished image renamed on a device without its original (BUG-15)', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const vector = Y.encodeStateVector(server)
  const data = { fileId: 'el_far', name: 'far.png', createdAt: Date.now() - 2 * 60 * 60_000 }
  insertCanvasNode(
    server,
    { id: 'far', type: 'image', x: 0, y: 0, width: 50, height: 50, data },
    origin,
  )
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('saved'))
  vi.mocked(uploadMediaSource).mockClear()
  record.editor.doc.files = {}
  // 本机改名会写出一份新的 data，但服务端仍存着这张图的引用：别的设备还能补传，不能摘成空卡片。
  updateCanvasNode(
    session.canvas!.doc,
    'far',
    { data: { ...data, name: 'renamed.png' } },
    session.canvas!.origin,
  )
  await session.sync()
  expect(session.getSnapshot().status).toBe('saved')
  expect(serverNode(server, 'far')?.data).toMatchObject({ fileId: 'el_far', name: 'renamed.png' })
  expect(showToast).not.toHaveBeenCalled()
  expect(uploadMediaSource).not.toHaveBeenCalled()
  record.dispose()
})

it('saves new content on a canvas whose server copy already has an unfinished upload (BUG-15)', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  // 旧画布：坏节点在打开之前就已经在服务端，状态向量第一次回来时就包含它。
  const vector = Y.encodeStateVector(server)
  insertCanvasNode(
    server,
    {
      id: 'legacy-bad',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: { fileId: 'el_gone', createdAt: 1 },
    },
    origin,
  )
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource).mockClear()
  record.editor.doc.files = {}
  insertCanvasNode(
    session.canvas!.doc,
    {
      id: 'note',
      type: 'text',
      x: 9,
      y: 9,
      width: 50,
      height: 20,
      data: { text: 'VER-BUG15', fontSize: 16, fill: '#000' },
    },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(serverNode(server, 'note')).toBeDefined())
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('saved'))
  expect(serverNode(server, 'legacy-bad')?.data).toMatchObject({ fileId: 'el_gone' })
  expect(uploadMediaSource).not.toHaveBeenCalled()
  record.dispose()
})

it('drops a never-uploaded image whose original has been gone for long, keeping the rest (BUG-15)', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource).mockClear()
  record.editor.doc.files = {}
  const doc = session.canvas!.doc
  insertCanvasNode(
    doc,
    {
      id: 'lost',
      type: 'image',
      x: 1,
      y: 2,
      width: 50,
      height: 50,
      data: { fileId: 'lost-1', name: 'lost.png', createdAt: Date.now() - 31 * 60_000 },
    },
    session.canvas!.origin,
  )
  recordCanvasResult(
    doc,
    {
      id: 'lost-candidate',
      nodeId: 'lost',
      kind: 'image',
      source: { type: 'file', fileId: 'lost-2' },
      createdAt: 1,
    },
    session.canvas!.origin,
  )
  moveCanvasNodes(doc, [{ id: 'text', x: 7, y: 8 }], session.canvas!.origin)
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('saved'))
  expect(serverNode(server, 'text')).toMatchObject({ x: 7, y: 8 })
  // 谁都找不回这张原图：摘成空卡片（位置和名字还在），候选也去掉，提示用户重新上传。
  expect(serverNode(server, 'lost')).toMatchObject({ x: 1, y: 2 })
  expect(serverNode(server, 'lost')?.data).not.toHaveProperty('fileId')
  expect(serverNode(server, 'lost')?.data).toMatchObject({ name: 'lost.png' })
  expect(canvasResults(server).some((r) => r.id === 'lost-candidate')).toBe(false)
  expect(showToast).toHaveBeenCalledTimes(1)
  expect(String(showToast.mock.calls[0]?.[0])).toBe(
    i18next.t('nodes.uploadMissing', { ns: 'canvas', names: 'lost.png' }),
  )
  expect(uploadMediaSource).not.toHaveBeenCalled()
  record.dispose()
})
it('keeps a server-held missing candidate instead of deleting its reference (BUG-15)', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  const vector = Y.encodeStateVector(server)
  insertCanvasNode(
    server,
    { id: 'candidate-node', type: 'image', x: 0, y: 0, width: 50, height: 50, data: {} },
    origin,
  )
  recordCanvasResult(
    server,
    {
      id: 'server-candidate',
      nodeId: 'candidate-node',
      kind: 'image',
      source: { type: 'file', fileId: 'old-file' },
      createdAt: Date.now() - 2 * 60 * 60_000,
    },
    origin,
  )
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  socket.receive(canvasSyncAck(server))
  record.editor.doc.files = {}
  moveCanvasNodes(session.canvas!.doc, [{ id: 'text', x: 11, y: 12 }], session.canvas!.origin)
  await session.sync()
  expect(serverNode(server, 'text')).toMatchObject({ x: 11, y: 12 })
  expect(canvasResults(server).some((result) => result.id === 'server-candidate')).toBe(true)
  expect(session.getSnapshot().status).toBe('saved')
  record.dispose()
})
it('does not inherit a missing timer when a fileId is attached to a new node (BUG-15)', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  record.editor.doc.files = {}
  const doc = session.canvas!.doc
  insertCanvasNode(
    doc,
    {
      id: 'old-node',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: { fileId: 'reuse', createdAt: 1 },
    },
    session.canvas!.origin,
  )
  await session.sync()
  expect(serverNode(server, 'old-node')?.data).not.toHaveProperty('fileId')
  insertCanvasNode(
    doc,
    { id: 'new-node', type: 'image', x: 0, y: 0, width: 50, height: 50, data: { fileId: 'reuse' } },
    session.canvas!.origin,
  )
  await expect(session.sync()).rejects.toThrow('canvas_media_missing')
  expect(serverNode(server, 'new-node')).toBeUndefined()
  record.dispose()
})

it('isolates missing timers for undated candidates sharing a fileId (BUG-15)', async () => {
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const { doc, origin } = session.canvas!
  record.editor.doc.files = {}
  // Legacy Yjs records can lack createdAt even though new CanvasResult records require it.
  const candidate = (id: string) => ({
    id,
    nodeId: 'text',
    kind: 'image',
    source: { type: 'file', fileId: 'shared-missing' },
  })
  const vector = Y.encodeStateVector(server)
  server.getMap('nodeResults').set('server-held', candidate('server-held'))
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  socket.receive(canvasSyncAck(server))
  const started = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(started)
  doc.transact(() => doc.getMap('nodeResults').set('first', candidate('first')), origin)
  await expect(session.sync()).rejects.toThrow('canvas_media_missing')
  clock.mockReturnValue(started + 30_000)
  doc.transact(() => doc.getMap('nodeResults').set('second', candidate('second')), origin)
  await expect(session.sync()).rejects.toThrow('canvas_media_missing')
  clock.mockReturnValue(started + 61_000)
  await expect(session.sync()).rejects.toThrow('canvas_media_missing')
  expect(
    canvasResults(doc)
      .map((result) => result.id)
      .sort(),
  ).toEqual(['second', 'server-held'])
  expect(canvasResults(server).map((result) => result.id)).toEqual(['server-held'])
  clock.mockReturnValue(started + 91_000)
  await session.sync()
  expect(canvasResults(doc).map((result) => result.id)).toEqual(['server-held'])
  expect(canvasResults(server).map((result) => result.id)).toEqual(['server-held'])
  record.dispose()
})

it.each([
  'node',
  'candidate',
] as const)('resets an undated %s missing timer when its original returns (BUG-15)', async (kind) => {
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const { doc, origin } = session.canvas!
  record.editor.doc.files = {}
  const started = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(started)
  if (kind === 'node')
    insertCanvasNode(
      doc,
      {
        id: 'recovering',
        type: 'image',
        x: 0,
        y: 0,
        width: 50,
        height: 50,
        data: { fileId: 'returning' },
      },
      origin,
    )
  // Exercise an undated legacy record without changing the contract for new results.
  else
    doc.transact(
      () =>
        doc.getMap('nodeResults').set('recovering', {
          id: 'recovering',
          nodeId: 'text',
          kind: 'image',
          source: { type: 'file', fileId: 'returning' },
        }),
      origin,
    )
  await expect(session.sync()).rejects.toThrow('canvas_media_missing')
  clock.mockReturnValue(started + 30_000)
  record.editor.doc.files = { returning: 'data:image/png;base64,cGhvdG8=' }
  // The original is readable again, but a transient upload failure leaves its reference local.
  vi.mocked(uploadMediaSource).mockRejectedValue(new MediaRequestError(503, 'media_network_error'))
  await expect(session.sync()).rejects.toMatchObject({ code: 'media_network_error' })
  record.editor.doc.files = {}
  clock.mockReturnValue(started + 61_000)
  await expect(session.sync()).rejects.toThrow('canvas_media_missing')
  if (kind === 'node')
    expect(
      readCanvasDocument(doc).nodes.find((node) => node.id === 'recovering')?.data,
    ).toMatchObject({ fileId: 'returning' })
  else expect(canvasResults(doc).some((result) => result.id === 'recovering')).toBe(true)
  clock.mockReturnValue(started + 120_000)
  await expect(session.sync()).rejects.toThrow('canvas_media_missing')
  clock.mockReturnValue(started + 122_000)
  await session.sync()
  if (kind === 'node') expect(serverNode(server, 'recovering')?.data).not.toHaveProperty('fileId')
  else expect(canvasResults(server)).toEqual([])
  expect(session.getSnapshot().status).toBe('saved')
  record.dispose()
})

it('drops an undated never-uploaded image only after it stays missing for a while (BUG-15)', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource).mockClear()
  record.editor.doc.files = {}
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'lost', type: 'image', x: 1, y: 2, width: 50, height: 50, data: { fileId: 'lost-1' } },
    session.canvas!.origin,
  )
  await expect(session.sync()).rejects.toThrow('canvas_media_missing')
  expect(session.getSnapshot().status).toBe('media-local')
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 61_000)
  try {
    await session.sync()
  } finally {
    clock.mockRestore()
  }
  expect(session.getSnapshot().status).toBe('saved')
  expect(serverNode(server, 'lost')?.data).not.toHaveProperty('fileId')
  expect(String(showToast.mock.calls[0]?.[0])).toBe(
    i18next.t('nodes.uploadMissingUnnamed', { ns: 'canvas' }),
  )
  record.dispose()
})

it('still waits for a recently added image whose original is not readable yet (BUG-15)', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  record.editor.doc.files = {}
  insertCanvasNode(
    session.canvas!.doc,
    {
      id: 'fresh',
      type: 'image',
      x: 1,
      y: 2,
      width: 50,
      height: 50,
      data: { fileId: 'fresh-1', createdAt: Date.now() - 60_000 },
    },
    session.canvas!.origin,
  )
  await expect(session.sync()).rejects.toThrow('canvas_media_missing')
  expect(session.getSnapshot().status).toBe('media-local')
  expect(serverNode(server, 'fresh')).toBeUndefined()
  expect(showToast).not.toHaveBeenCalled()
  record.dispose()
})

it('waits for the background upload before falling back, and uploads each original once', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const upload = deferred<NonNullable<Awaited<ReturnType<typeof uploadMediaSource>>>>()
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementationOnce(() => upload.promise)
  const doc = session.canvas!.doc
  record.editor.doc.files = {
    photo: 'data:image/png;base64,cGhvdG8=',
    edit: 'data:image/png;base64,ZWRpdA==',
  }
  insertCanvasNode(
    doc,
    { id: 'photo', type: 'image', x: 0, y: 0, width: 50, height: 50, data: { fileId: 'photo' } },
    session.canvas!.origin,
  )
  await vi.waitFor(() =>
    expect(serverNode(server, 'photo')?.data).toHaveProperty('fileId', 'photo'),
  )
  expect(uploadMediaSource).toHaveBeenCalledTimes(1)
  // 图片还在后台传，又来了一个服务端不收的本机 file 候选：回到原流程，但先等在途的那张传完。
  recordCanvasResult(
    doc,
    {
      id: 'edit',
      nodeId: 'photo',
      kind: 'image',
      source: { type: 'file', fileId: 'edit' },
      createdAt: 1,
    },
    session.canvas!.origin,
  )
  const sync = session.sync()
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(uploadMediaSource).toHaveBeenCalledTimes(1)
  upload.resolve({ id: uploaded, sha256: 'photo' })
  await sync
  // 原图 photo 只传了一次，候选 edit 一次。
  expect(vi.mocked(uploadMediaSource).mock.calls.map(([source]) => source)).toEqual([
    'data:image/png;base64,cGhvdG8=',
    'data:image/png;base64,ZWRpdA==',
  ])
  expect(serverNode(server, 'photo')?.data).toMatchObject({ mediaId: uploaded })
  expect(canvasResults(server).find((result) => result.id === 'edit')?.source).toMatchObject({
    type: 'media',
  })
  expect(session.getSnapshot()).toEqual({ status: 'saved', message: null })
  record.dispose()
})

it('rechecks after the rename wait and holds back a local candidate added meanwhile', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  let finish!: () => void
  vi.mocked(authenticatedBffFetch).mockImplementation(async () => {
    await new Promise<void>((resolve) => {
      finish = resolve
    })
    return new Response('{}')
  })
  vi.mocked(uploadMediaSource).mockClear()
  const doc = session.canvas!.doc
  record.editor.doc.files = { edit: 'data:image/png;base64,ZWRpdA==' }
  const renamed = session.rename('Renamed')
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  // 发送走快速路径、卡在改名请求上；这时加了服务端不收的本机 file 候选。
  moveCanvasNodes(doc, [{ id: 'text', x: 9, y: 9 }], session.canvas!.origin)
  await new Promise((resolve) => setTimeout(resolve, 150))
  doc.transact(() => {
    insertCanvasNode(
      doc,
      { id: 'image', type: 'image', x: 0, y: 0, width: 50, height: 50, data: {} },
      session.canvas!.origin,
    )
    recordCanvasResult(
      doc,
      {
        id: 'edit',
        nodeId: 'image',
        kind: 'image',
        source: { type: 'file', fileId: 'edit' },
        createdAt: 1,
      },
      session.canvas!.origin,
    )
  }, session.canvas!.origin)
  finish()
  await renamed
  await session.sync()
  // 改名之后按最新文档重新判断：候选先收成云媒体，服务端从没收到本机 file 来源。
  expect(uploadMediaSource).toHaveBeenCalledTimes(1)
  expect(canvasResults(server).find((result) => result.id === 'edit')?.source).toMatchObject({
    type: 'media',
  })
  expect(serverNode(server, 'text')).toMatchObject({ x: 9, y: 9 })
  expect(session.getSnapshot().status).toBe('saved')
  record.dispose()
})

it("renews this device's old upload claim when a new upload round starts", async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const upload = deferred<NonNullable<Awaited<ReturnType<typeof uploadMediaSource>>>>()
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementationOnce(() => upload.promise)
  record.editor.doc.files = { photo: 'data:image/png;base64,cGhvdG8=' }
  // 上一轮失败留下的本设备声明，已经 29 分钟了。
  const old = Date.now() - 29 * 60_000
  insertCanvasNode(
    session.canvas!.doc,
    {
      id: 'photo',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: {
        fileId: 'photo',
        meta: { uploadDevice: getCanvasUploaderId(), uploadStartedAt: String(old) },
      },
    },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(uploadMediaSource).toHaveBeenCalledTimes(1))
  await vi.waitFor(() => {
    const data = serverNode(server, 'photo')?.data as { meta?: Record<string, string> } | undefined
    expect(Number(data?.meta?.uploadStartedAt)).toBeGreaterThan(Date.now() - 60_000)
  })
  upload.resolve({ id: uploaded, sha256: 'photo' })
  await session.sync()
  expect(serverNode(server, 'photo')?.data).toMatchObject({ mediaId: uploaded })
  record.dispose()
})

it('uploads a legacy image whose fileId the server would not accept before sending it', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const upload = deferred<NonNullable<Awaited<ReturnType<typeof uploadMediaSource>>>>()
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementationOnce(() => upload.promise)
  // 历史数据里带空格、斜杠的 fileId 不是服务端收的上传中格式：不能先发，照旧先收成云媒体。
  record.editor.doc.files = { 'old dir/photo.png': 'data:image/png;base64,cGhvdG8=' }
  insertCanvasNode(
    session.canvas!.doc,
    {
      id: 'legacy',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: { fileId: 'old dir/photo.png' },
    },
    session.canvas!.origin,
  )
  await vi.waitFor(() => expect(uploadMediaSource).toHaveBeenCalledTimes(1))
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(serverNode(server, 'legacy')).toBeUndefined()
  upload.resolve({ id: uploaded, sha256: 'photo' })
  await session.sync()
  expect(serverNode(server, 'legacy')?.data).toMatchObject({ mediaId: uploaded })
  expect(session.getSnapshot().status).toBe('saved')
  record.dispose()
})

it('reports a local image whose original is gone instead of passing it off as uploading', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource).mockClear()
  // 本机格式的 fileId，但本机没有原图、也没有别的设备声明在传：原图被清理或损坏。
  record.editor.doc.files = {}
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'lost', type: 'image', x: 1, y: 2, width: 50, height: 50, data: { fileId: 'lost-1' } },
    session.canvas!.origin,
  )
  await expect(session.sync()).rejects.toThrow('canvas_media_missing')
  expect(session.getSnapshot().status).toBe('media-local')
  expect(serverNode(server, 'lost')).toBeUndefined()
  expect(uploadMediaSource).not.toHaveBeenCalled()
  record.dispose()
})

it('still waits for media before sending a local candidate the server cannot accept', async () => {
  pendingMedia.supported = true
  const { session, record, socket, server } = await fixture()
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncAck(server))
  const upload = deferred<NonNullable<Awaited<ReturnType<typeof uploadMediaSource>>>>()
  vi.mocked(uploadMediaSource)
    .mockClear()
    .mockImplementationOnce(() => upload.promise)
  const doc = session.canvas!.doc
  record.editor.doc.files = { edit: 'data:image/png;base64,ZWRpdA==' }
  const sent = socket.sent.length
  doc.transact(() => {
    insertCanvasNode(
      doc,
      { id: 'image', type: 'image', x: 0, y: 0, width: 50, height: 50, data: {} },
      session.canvas!.origin,
    )
    recordCanvasResult(
      doc,
      {
        id: 'edit',
        nodeId: 'image',
        kind: 'image',
        source: { type: 'file', fileId: 'edit' },
        createdAt: 1,
      },
      session.canvas!.origin,
    )
  }, session.canvas!.origin)
  await vi.waitFor(() => expect(uploadMediaSource).toHaveBeenCalledTimes(1))
  expect(socket.sent).toHaveLength(sent)
  upload.resolve({ id: uploaded, sha256: 'edit' })
  await session.sync()
  expect(canvasResults(server).find((result) => result.id === 'edit')?.source).toEqual({
    type: 'media',
    mediaId: uploaded,
  })
  record.dispose()
})

it('refresh waits for the fetched document to reach the legacy editor', async () => {
  const { session, record, server } = await fixture()
  moveCanvasNodes(server, [{ id: 'text', x: 909, y: 808 }], origin)
  await session.refresh()
  expect(record.editor.doc.elements[0]).toMatchObject({ x: 909, y: 808 })
  record.dispose()
})

it('keeps hidden heartbeats running without reading history for unchanged binary Step2 replies', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  await session.refresh()
  const before = readCanvasDocument(session.canvas!.doc)
  const reads = commandReads().length
  const replies: Uint8Array[] = []
  const send = socket.send.bind(socket)
  vi.spyOn(socket, 'send').mockImplementation((data) => {
    send(data)
    const message = readCanvasSyncMessage(data)
    if (message.kind !== 'vector') return
    const reply = canvasSyncStep2(server, message.value)
    replies.push(reply)
    queueMicrotask(() => socket.receive(reply))
  })
  visibility.mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))

  await vi.advanceTimersByTimeAsync(60_000)

  expect(replies).toHaveLength(3)
  for (const reply of replies) {
    expect(readCanvasSyncMessage(reply).kind).toBe('update')
    expect(reply).toEqual(canvasSyncStep2(server, Y.encodeStateVector(server)))
  }
  expect(commandReads()).toHaveLength(reads)
  expect(readCanvasDocument(session.canvas!.doc)).toEqual(before)
  expect(session.getSnapshot().status).toBe('saved')
  record.dispose()
})

it('merges hidden remote updates and completes media writes after vector and ACK messages', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  await session.refresh()
  const reads = commandReads().length
  const upload = deferred<NonNullable<Awaited<ReturnType<typeof uploadMediaSource>>>>()
  vi.mocked(uploadMediaSource).mockImplementationOnce(() => upload.promise)
  visibility.mockReturnValue('hidden')
  const vector = Y.encodeStateVector(server)
  moveCanvasNodes(server, [{ id: 'text', x: 444, y: 555 }], origin)
  socket.receive(canvasSyncUpdate(Y.encodeStateAsUpdate(server, vector)))
  expect(readCanvasDocument(session.canvas!.doc).nodes[0]).toMatchObject({ x: 444, y: 555 })
  expect(record.editor.doc.elements[0]).toMatchObject({ x: 444, y: 555 })

  const sent = socket.sent.length
  record.editor.doc.files = { hidden: 'data:image/png;base64,aGlkZGVu' }
  insertCanvasNode(
    session.canvas!.doc,
    { id: 'hidden', type: 'image', x: 0, y: 0, width: 50, height: 50, data: { fileId: 'hidden' } },
    session.canvas!.origin,
  )
  socket.receive(canvasSyncStep1(server))
  await vi.waitFor(() =>
    expect(uploadMediaSource).toHaveBeenCalledWith(
      'data:image/png;base64,aGlkZGVu',
      expect.anything(),
    ),
  )
  expect(socket.sent).toHaveLength(sent)
  upload.resolve({ id: '11111111-1111-4111-8111-111111111111', sha256: 'hidden-image' })
  await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(sent))
  const update = readCanvasSyncMessage(socket.sent[socket.sent.length - 1]!)
  expect(update.kind).toBe('update')
  Y.applyUpdate(server, update.value)
  expect(readCanvasDocument(server).nodes.find((node) => node.id === 'hidden')?.data).toMatchObject(
    {
      mediaId: '11111111-1111-4111-8111-111111111111',
    },
  )
  expect(session.getSnapshot().status).toBe('syncing')
  socket.receive(canvasSyncAck(server))
  expect(session.getSnapshot().status).toBe('saved')
  expect(commandReads()).toHaveLength(reads)
  record.dispose()
})

it('does not start history reads after a visible snapshot completes while hidden', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const { session, record, server } = await fixture()
  await session.refresh()
  const reads = commandReads().length
  const snapshot = deferred<Response>()
  vi.mocked(authenticatedBffFetch).mockImplementationOnce(() => snapshot.promise)
  const refresh = session.refresh()
  await vi.waitFor(() =>
    expect(authenticatedBffFetch).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/canvas$/),
      expect.anything(),
    ),
  )
  visibility.mockReturnValue('hidden')
  moveCanvasNodes(server, [{ id: 'text', x: 909, y: 808 }], origin)
  snapshot.resolve(new Response(new Uint8Array(Y.encodeStateAsUpdate(server)).buffer))
  await refresh
  expect(record.editor.doc.elements[0]).toMatchObject({ x: 909, y: 808 })
  expect(commandReads()).toHaveLength(reads)
  record.dispose()
})

it('allows an existing history read to finish after hiding without starting another', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const { session, record, socket, server } = await fixture()
  await session.refresh()
  const reads = commandReads().length
  const history = deferred<Response>()
  vi.mocked(authenticatedBffFetch).mockImplementationOnce(() => history.promise)
  socket.receive(canvasSyncStep2(server, Y.encodeStateVector(server)))
  expect(commandReads()).toHaveLength(reads + 1)
  visibility.mockReturnValue('hidden')
  socket.receive(canvasSyncStep2(server, Y.encodeStateVector(server)))
  history.resolve(
    Response.json([
      {
        id: 'hidden-command',
        label: 'Remote',
        revision: 1,
        reversed: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ]),
  )
  await vi.waitFor(() => expect(session.canvas!.undo.undoStack).toHaveLength(1))
  socket.receive(canvasSyncStep2(server, Y.encodeStateVector(server)))
  expect(commandReads()).toHaveLength(reads + 1)
  record.dispose()
})

it.each([
  { reverseStatus: 200, oldReadStatus: 200 },
  { reverseStatus: 200, oldReadStatus: 503 },
  { reverseStatus: 409, oldReadStatus: 200 },
  { reverseStatus: 409, oldReadStatus: 503 },
])('reads a fresh revision after hidden reverse $reverseStatus overlaps history $oldReadStatus', async ({
  reverseStatus,
  oldReadStatus,
}) => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  await session.refresh()
  acknowledgeWrites(socket, server)
  let command: CanvasCommandSummary = {
    id: 'command',
    label: 'Remote edit',
    revision: 1,
    reversed: false,
    createdAt: 1,
    updatedAt: 1,
  }
  const oldRead = deferred<Response>()
  const reverse = deferred<Response>()
  const posted: unknown[] = []
  let reads = 0
  let inFlight = 0
  let maximumInFlight = 0
  let reverseReturned = false
  vi.mocked(authenticatedBffFetch).mockImplementation(async (url, init) => {
    if (url.endsWith('/reverse')) {
      posted.push(JSON.parse(String(init?.body)))
      if (posted.length === 1) {
        const response = await reverse.promise
        reverseReturned = true
        return response
      }
      command = { ...command, revision: 3, reversed: false, updatedAt: 3 }
      moveCanvasNodes(server, [{ id: 'text', x: 1, y: 2 }], origin)
      return new Response(new Uint8Array(Y.encodeStateAsUpdate(server)).buffer)
    }
    if (!url.endsWith('/canvas/commands'))
      return new Response(new Uint8Array(Y.encodeStateAsUpdate(server)).buffer)
    reads++
    inFlight++
    maximumInFlight = Math.max(maximumInFlight, inFlight)
    try {
      return reads === 2 ? await oldRead.promise : Response.json([command])
    } finally {
      inFlight--
    }
  })
  try {
    await session.refresh()
    const history = session.canvas!.undo
    expect(history.undoStack).toHaveLength(1)
    socket.receive(canvasSyncStep2(server, Y.encodeStateVector(server)))
    expect(reads).toBe(2)
    const stale = { ...command }
    history.undo()
    await vi.waitFor(() => expect(posted).toEqual([{ revision: 1 }]))
    visibility.mockReturnValue('hidden')
    command = { ...command, revision: 2, reversed: true, updatedAt: 2 }
    moveCanvasNodes(server, [{ id: 'text', x: 333, y: 444 }], origin)
    reverse.resolve(
      reverseStatus === 200
        ? new Response(new Uint8Array(Y.encodeStateAsUpdate(server)).buffer)
        : Response.json({ error: 'revision_conflict' }, { status: reverseStatus }),
    )
    await vi.waitFor(() => expect(reverseReturned).toBe(true))
    socket.receive(canvasSyncStep2(server, Y.encodeStateVector(server)))
    expect(reads).toBe(2)
    expect(inFlight).toBe(1)
    oldRead.resolve(Response.json([stale], { status: oldReadStatus }))
    await vi.waitFor(() => expect(history.redoStack).toHaveLength(1))
    expect(history.undoStack).toHaveLength(0)
    expect(reads).toBe(3)
    expect(posted).toEqual([{ revision: 1 }])

    history.redo()
    await vi.waitFor(() => expect(posted).toEqual([{ revision: 1 }, { revision: 2 }]))
    await vi.waitFor(() => expect(history.undoStack).toHaveLength(1))
    expect(history.redoStack).toHaveLength(0)
    expect(record.editor.doc.elements[0]).toMatchObject({ x: 1, y: 2 })
    expect(reads).toBe(4)
    expect(maximumInFlight).toBe(1)
  } finally {
    oldRead.resolve(Response.json([]))
    reverse.resolve(Response.json({}, { status: 503 }))
    record.dispose()
  }
})

it('reports a new history read failure after reverse instead of swallowing it as an old failure', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  await session.refresh()
  acknowledgeWrites(socket, server)
  const command: CanvasCommandSummary = {
    id: 'command',
    label: 'Remote edit',
    revision: 1,
    reversed: false,
    createdAt: 1,
    updatedAt: 1,
  }
  let reversed = false
  let reads = 0
  vi.mocked(authenticatedBffFetch).mockImplementation(async (url) => {
    if (url.endsWith('/reverse')) reversed = true
    if (url.endsWith('/canvas/commands')) {
      reads++
      return reversed ? Response.json({}, { status: 503 }) : Response.json([command])
    }
    return new Response(new Uint8Array(Y.encodeStateAsUpdate(server)).buffer)
  })
  await session.refresh()
  visibility.mockReturnValue('hidden')
  session.canvas!.undo.undo()
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('offline'))
  expect(reads).toBe(2)
  expect(session.canvas!.undo.undoStack).toHaveLength(1)
  record.dispose()
})

it.each([
  'dispose',
  'account switch',
])('does not read history after %s while reverse waits for an old GET', async (endScope) => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  await session.refresh()
  acknowledgeWrites(socket, server)
  const command: CanvasCommandSummary = {
    id: 'command',
    label: 'Remote edit',
    revision: 1,
    reversed: false,
    createdAt: 1,
    updatedAt: 1,
  }
  const oldRead = deferred<Response>()
  let reads = 0
  let reversals = 0
  vi.mocked(authenticatedBffFetch).mockImplementation(async (url) => {
    if (url.endsWith('/reverse')) reversals++
    if (url.endsWith('/canvas/commands')) {
      reads++
      return reads === 2 ? oldRead.promise : Response.json([command])
    }
    return new Response(new Uint8Array(Y.encodeStateAsUpdate(server)).buffer)
  })
  try {
    await session.refresh()
    const history = session.canvas!.undo
    socket.receive(canvasSyncStep2(server, Y.encodeStateVector(server)))
    expect(reads).toBe(2)
    history.undo()
    await vi.waitFor(() => expect(reversals).toBe(1))
    if (endScope === 'dispose') session.dispose()
    else setClientStorageScope('another-account')
    oldRead.resolve(Response.json([command]))
    await vi.waitFor(() => expect(history.undoStack).toHaveLength(1))
    expect(reads).toBe(2)
    expect(reversals).toBe(1)
  } finally {
    oldRead.resolve(Response.json([]))
    setClientStorageScope(null)
    record.dispose()
  }
})
it('preserves local failure placeholders through the legacy adapter', async () => {
  const { session, record } = await fixture()
  insertCanvasNode(
    session.canvas!.doc,
    {
      id: 'failed',
      type: 'image',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      data: {
        pending: {
          type: 'placeholder',
          status: 'error',
          message: 'Try again',
          meta: { nodeGeneration: true },
        },
      },
    },
    session.canvas!.origin,
  )
  expect(record.editor.doc.elements.find((el) => el.id === 'failed')).toMatchObject({
    type: 'placeholder',
    status: 'error',
    message: 'Try again',
    meta: { nodeGeneration: true },
  })
  record.dispose()
})
it('returns known Agent media without waiting for unrelated missing uploads', async () => {
  const { session, record } = await fixture()
  insertCanvasNode(
    session.canvas!.doc,
    {
      id: 'missing',
      type: 'image',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      data: { fileId: 'not-available' },
    },
    session.canvas!.origin,
  )
  const source = 'aip-media:11111111-1111-4111-8111-111111111111'
  expect(await session.mediaIdsFor([source])).toEqual(new Map([[source, source.slice(10)]]))
  record.dispose()
})
it('serializes overlapping renames so the latest name remains saved', async () => {
  const { session, record, project } = await fixture()
  const names: string[] = []
  let finish!: () => void
  vi.mocked(authenticatedBffFetch).mockImplementation(async (_url, init) => {
    names.push(JSON.parse(String(init?.body)).name)
    if (names.length === 1)
      await new Promise<void>((resolve) => {
        finish = resolve
      })
    return new Response('{}')
  })
  const first = session.rename('First')
  await vi.waitFor(() => expect(names).toEqual(['First']))
  const second = session.rename('Second')
  await vi.waitFor(async () =>
    expect((await projectRepository.list()).find((p) => p.id === project.id)?.name).toBe('Second'),
  )
  expect(names).toEqual(['First'])
  finish()
  await Promise.all([first, second])
  expect(names).toEqual(['First', 'Second'])
  record.dispose()
})

it.each([
  503, 403,
])('allows cached editing on a %i only when permission is still recoverable', async (status) => {
  const { session, record, project } = await fixture()
  session.dispose()
  vi.mocked(getCloudProject).mockRejectedValueOnce(new ProjectRequestError(status, 'unavailable'))
  const reopened = new CloudNodeProjectSession(project, record, () => {})
  sessions.push(reopened)
  if (status === 503) {
    await reopened.load()
    expect(readCanvasDocument(reopened.canvas!.doc).nodes[0]).toMatchObject({ id: 'text' })
  } else await expect(reopened.load()).rejects.toThrow('unavailable')
  record.dispose()
})

it('uploads only chosen candidates, including a previous main switched before the sync flush', async () => {
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  vi.mocked(uploadMediaSource).mockClear()
  const { doc, origin } = session.canvas!
  record.editor.doc.files = { a: 'data:image/png;base64,YQ==', b: 'data:image/png;base64,Yg==' }
  insertCanvasNode(
    doc,
    { id: 'image', type: 'image', x: 0, y: 0, width: 50, height: 50, data: {} },
    origin,
  )
  for (const id of ['a', 'b', 'unchosen'])
    recordCanvasResult(
      doc,
      {
        id,
        nodeId: 'image',
        kind: 'image',
        source: { type: 'queue', taskId: id, outputIndex: 0 },
        createdAt: 1,
      },
      origin,
    )
  chooseCanvasResult(doc, 'image', 'a', { data: { fileId: 'a' } }, origin)
  chooseCanvasResult(doc, 'image', 'b', { data: { fileId: 'b' } }, origin)
  await vi.waitFor(() => {
    expect(canvasResults(doc).filter((r) => r.display?.mediaId)).toHaveLength(2)
  })
  expect(
    vi
      .mocked(uploadMediaSource)
      .mock.calls.map(([source]) => source)
      .sort(),
  ).toEqual(['data:image/png;base64,YQ==', 'data:image/png;base64,Yg=='])
  expect(canvasResults(doc).find((r) => r.id === 'unchosen')?.display).toBeUndefined()
  expect(record.editor.doc.elements.find((e) => e.id === 'image')).toMatchObject({
    fileId: 'cloud-11111111-1111-4111-8111-111111111111',
  })
  record.dispose()
})

it('promotes adopted video originals but leaves unchosen candidates in temporary storage', async () => {
  const { session, record } = await fixture()
  const { doc, origin } = session.canvas!
  const promoted: string[] = []
  vi.mocked(authenticatedBffFetch).mockImplementation(async (url, init) => {
    expect(String(url)).toContain('/api/media/video-outputs')
    const { taskId } = JSON.parse(String(init?.body))
    promoted.push(taskId)
    return Response.json({ id: '22222222-2222-4222-8222-222222222222' })
  })
  insertCanvasNode(
    doc,
    { id: 'video', type: 'image', x: 0, y: 0, width: 50, height: 50, data: {} },
    origin,
  )
  for (const id of ['one', 'two', 'unused'])
    recordCanvasResult(
      doc,
      {
        id,
        nodeId: 'video',
        kind: 'video',
        createdAt: 1,
        source: { type: 'queue', taskId: id, outputIndex: 0 },
        display: { video: { taskId: id, outputIndex: 0 } },
      },
      origin,
    )
  for (const taskId of ['one', 'two'])
    chooseCanvasResult(
      doc,
      'video',
      taskId,
      { data: { video: { taskId, outputIndex: 0 } } },
      origin,
    )
  await vi.waitFor(() =>
    expect(canvasResults(doc).filter((r) => r.display?.video?.mediaId)).toHaveLength(2),
  )
  expect(promoted.sort()).toEqual(['one', 'two'])
  expect(readCanvasDocument(doc).nodes.find((n) => n.id === 'video')?.data).toMatchObject({
    video: { taskId: 'two', mediaId: '22222222-2222-4222-8222-222222222222' },
  })
  record.dispose()
})

it('saves edits around expired legacy videos, and clears the warning after removal', async () => {
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  const { doc, origin } = session.canvas!
  vi.mocked(authenticatedBffFetch)
    .mockClear()
    .mockResolvedValue(Response.json({ error: 'video_output_not_found' }, { status: 404 }))
  insertCanvasNode(
    doc,
    {
      id: 'expired',
      type: 'video',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      data: { video: { taskId: 'expired-task', outputIndex: 0 } },
    },
    origin,
  )
  await vi.waitFor(() =>
    expect(authenticatedBffFetch).toHaveBeenCalledWith(
      expect.stringContaining('/video-outputs'),
      expect.anything(),
    ),
  )
  await vi.waitFor(() => {
    const last = readCanvasSyncMessage(socket.sent[socket.sent.length - 1]!)
    expect(last.kind).toBe('update')
    Y.applyUpdate(server, last.value)
    expect(readCanvasDocument(server).nodes.some((n) => n.id === 'expired')).toBe(true)
  })
  socket.receive(canvasSyncAck(server))
  expect(session.getSnapshot().status).toBe('media-local')
  const promotions = vi
    .mocked(authenticatedBffFetch)
    .mock.calls.filter(([url]) => String(url).endsWith('/video-outputs'))
  expect(promotions).toHaveLength(1)
  const sent = socket.sent.length
  const synced = session.sync()
  await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(sent))
  Y.applyUpdate(server, readCanvasSyncMessage(socket.sent[socket.sent.length - 1]!).value)
  socket.receive(canvasSyncAck(server))
  await synced
  expect(session.getSnapshot().status).toBe('media-local')
  expect(
    vi
      .mocked(authenticatedBffFetch)
      .mock.calls.filter(([url]) => String(url).endsWith('/video-outputs')),
  ).toHaveLength(1)
  deleteCanvasNode(doc, 'expired', origin)
  await vi.waitFor(() => {
    Y.applyUpdate(server, readCanvasSyncMessage(socket.sent[socket.sent.length - 1]!).value)
    expect(readCanvasDocument(server).nodes.some((n) => n.id === 'expired')).toBe(false)
  })
  socket.receive(canvasSyncAck(server))
  expect(session.getSnapshot().status).toBe('saved')
  record.dispose()
})

it('does not send a saved version until videos selected during another promotion are retained', async () => {
  const { session, record, socket, server } = await fixture()
  socket.receive(canvasSyncAck(server))
  const { doc, origin } = session.canvas!
  const finishing = new Map<string, () => void>()
  vi.mocked(authenticatedBffFetch).mockImplementation(async (_url, init) => {
    const { taskId } = JSON.parse(String(init?.body))
    await new Promise<void>((resolve) => finishing.set(taskId, resolve))
    return Response.json({ id: '22222222-2222-4222-8222-222222222222' })
  })
  const sent = socket.sent.length
  insertCanvasNode(
    doc,
    { id: 'video', type: 'image', x: 0, y: 0, width: 50, height: 50, data: {} },
    origin,
  )
  for (const id of ['a', 'b'])
    recordCanvasResult(
      doc,
      {
        id,
        nodeId: 'video',
        kind: 'video',
        source: { type: 'queue', taskId: id, outputIndex: 0 },
        createdAt: 1,
        display: { video: { taskId: id, outputIndex: 0 } },
      },
      origin,
    )
  chooseCanvasResult(
    doc,
    'video',
    'a',
    { data: { video: { taskId: 'a', outputIndex: 0 } } },
    origin,
  )
  await vi.waitFor(() => expect(finishing.has('a')).toBe(true))
  chooseCanvasResult(
    doc,
    'video',
    'b',
    { data: { video: { taskId: 'b', outputIndex: 0 } } },
    origin,
  )
  finishing.get('a')!()
  await vi.waitFor(() => expect(finishing.has('b')).toBe(true))
  expect(socket.sent).toHaveLength(sent)
  finishing.get('b')!()
  await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(sent))
  Y.applyUpdate(server, readCanvasSyncMessage(socket.sent[socket.sent.length - 1]!).value)
  socket.receive(canvasSyncAck(server))
  expect(session.getSnapshot().status).toBe('saved')
  expect(canvasResults(server).every((r) => r.display?.video?.mediaId)).toBe(true)
  record.dispose()
})

it('projects posterless videos and unfinished shots for timeline preview and source navigation', async () => {
  const { session, record } = await fixture()
  const canvas = session.canvas!
  insertCanvasNode(
    canvas.doc,
    {
      id: 'posterless',
      type: 'video',
      x: 0,
      y: 0,
      width: 320,
      height: 180,
      data: { video: { taskId: 'posterless-task', outputIndex: 0 } },
    },
    canvas.origin,
  )
  insertCanvasNode(
    canvas.doc,
    {
      id: 'future',
      type: 'image',
      x: 400,
      y: 0,
      width: 320,
      height: 180,
      data: { meta: { nodeKind: 'video' } },
    },
    canvas.origin,
  )
  expect(record.editor.getElement('posterless')).toMatchObject({
    type: 'image',
    fileId: '',
    video: { taskId: 'posterless-task' },
  })
  expect(record.editor.getElement('future')).toMatchObject({
    type: 'image',
    fileId: '',
    meta: { nodeKind: 'video' },
  })
  deleteCanvasNode(canvas.doc, 'future', canvas.origin)
  expect(record.editor.getElement('future')).toBeUndefined()
  record.dispose()
})

it.each([
  false,
  true,
])('focuses a historical cloud result through its real Y.Doc without duplicate delivery (existing: %s)', async (existing) => {
  vi.mocked(artifactBitmap).mockClear()
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal(
    'Image',
    class {
      naturalWidth = 64
      naturalHeight = 64
      onload: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    },
  )
  const artifactId = 'agent_historical-task_0'
  const { session, record } = await fixture(async (_project, _record, server) => {
    if (!existing) return
    insertCanvasNode(
      server,
      {
        id: artifactId,
        type: 'image',
        x: 4_000,
        y: 3_000,
        width: 360,
        height: 240,
        data: { mediaId: '11111111-1111-4111-8111-111111111111' },
      },
      origin,
    )
  })
  const canvas = session.canvas!
  const sink = createAgentCanvasSink(record.editor, session.load(), {
    enabled: () => true,
    refresh: () => session.refresh(),
  })
  setAgentCanvasSink(sink)
  const focused: string[][] = []
  const unregister = registerNodeCanvasFocus(
    record.editor,
    (ids) => {
      const present = ids.filter((id) => canvas.doc.getMap('nodes').has(id))
      if (!present.length) return false
      focused.push(present)
      return true
    },
    () => false,
  )
  const message: AgentToolMessage = {
    kind: 'tool',
    id: 'historical-tool',
    turnId: 'historical-turn',
    toolCallId: 'historical-call',
    toolName: 'generateImage',
    title: '小狗',
    status: 'succeeded',
    artifacts: [
      {
        artifactId,
        taskId: 'historical-task',
        media: 'image',
        outputIndex: 0,
        mime: 'image/png',
      },
    ],
  }
  try {
    const changed = vi.fn()
    const delivery = createArtifactDelivery(changed)
    await delivery.restore([message])
    expect(artifactBitmap).not.toHaveBeenCalled()
    await delivery.placeOnCanvas(message)
    expect(changed).toHaveBeenLastCalledWith(message.id, 'placed')
    const nodes = readCanvasDocument(canvas.doc).nodes
    expect(nodes.filter((node) => node.id === artifactId)).toHaveLength(1)
    expect(record.editor.getElement(artifactId)).toMatchObject({ type: 'image' })
    expect(focused).toEqual([[artifactId]])
    if (existing)
      expect(nodes.find((node) => node.id === artifactId)).toMatchObject({
        x: 4_000,
        y: 3_000,
      })

    await delivery.placeOnCanvas(message)
    expect(readCanvasDocument(canvas.doc).nodes).toEqual(nodes)
    expect(focused).toEqual([[artifactId], [artifactId]])
    expect(artifactBitmap).toHaveBeenCalledTimes(existing ? 0 : 1)
    expect(await sink.syncArtifacts!(message.artifacts!)).toBe('placed')
  } finally {
    unregister()
    setAgentCanvasSink(null)
    record.dispose()
  }
})

it('does not add a rejected deferred image to either the editor or cloud node document', async () => {
  const { session, record } = await fixture()
  const canvas = session.canvas!
  const before = readCanvasDocument(canvas.doc)
  const sink = createAgentCanvasSink(record.editor, session.load(), {
    enabled: () => true,
    refresh: () => session.refresh(),
  })
  const ids = await sink.reserve({ count: 1, media: 'image', messageId: 'refused-image' })
  sink.markFailed(ids, 'Invalid parameters', 'invalid_params')
  expect(record.editor.getPlaceholders()).toEqual([])
  expect(readCanvasDocument(canvas.doc)).toEqual(before)
  record.dispose()
})

it('keeps a reserved cloud video in the node document when submission is rejected', async () => {
  const { session, record } = await fixture()
  const canvas = session.canvas!
  const sink = createAgentCanvasSink(record.editor, session.load(), {
    enabled: () => true,
    refresh: () => session.refresh(),
  })
  const ids = await sink.reserve({ count: 1, media: 'video', messageId: 'refused-video' })
  const node = () => readCanvasDocument(canvas.doc).nodes.find((one) => one.id === ids[0])
  expect(node()?.data).toMatchObject({ pending: { status: 'loading' } })
  sink.markFailed(ids, 'Invalid parameters', 'invalid_params')
  expect(node()?.data).toMatchObject({
    pending: { status: 'error', meta: { agentErrorCode: 'invalid_params' } },
  })
  expect(record.editor.getPlaceholder(ids[0]!)?.status).toBe('error')
  record.dispose()
})

it('opens a project created on this device by creating it first, without a 404 identity read', async () => {
  const project = await projectRepository.create('Fresh', undefined, true)
  const record = await openSceneRecord(project.sceneKey)
  let exists = false
  vi.mocked(putCloudProject).mockImplementationOnce(async () => {
    exists = true
    return { id: project.id, revision: 1, name: 'Fresh', elementCount: 0, updatedAt: 1 } as never
  })
  vi.mocked(getCloudProject).mockClear()
  vi.mocked(getCloudProject).mockImplementationOnce(async (id) => {
    if (!exists) throw new ProjectRequestError(404, 'project_not_found')
    return {
      id,
      revision: 1,
      name: 'Fresh',
      elementCount: 0,
      document: { version: 1, elements: [] },
    } as never
  })
  vi.mocked(authenticatedBffFetch).mockImplementation(async (url) =>
    String(url).endsWith('/canvas/commands')
      ? Response.json([])
      : new Response(new Uint8Array(Y.encodeStateAsUpdate(new Y.Doc())).buffer),
  )
  vi.stubGlobal('WebSocket', Socket)
  const session = new CloudNodeProjectSession(project, record, () => {})
  sessions.push(session)
  await session.load()
  expect(putCloudProject).toHaveBeenCalledWith(
    project.id,
    expect.objectContaining({ baseRevision: 0 }),
    expect.any(AbortSignal),
  )
  expect(getCloudProject).toHaveBeenCalledTimes(1)
  expect(await vi.mocked(getCloudProject).mock.results[0]!.value).toMatchObject({ revision: 1 })
  record.dispose()
})
it('does not send a rename for a project the server refused to create at the quota (BUG-54)', async () => {
  const project = await projectRepository.create('未命名', undefined, true)
  const record = await openSceneRecord(project.sceneKey)
  vi.mocked(authenticatedBffFetch).mockImplementation(async () => Response.json({}))
  vi.mocked(putCloudProject).mockRejectedValueOnce(
    new ProjectRequestError(413, 'project_quota_exceeded'),
  )
  vi.stubGlobal('WebSocket', Socket)
  const session = new CloudNodeProjectSession(project, record, () => {})
  sessions.push(session)
  const loading = session.load()
  const renamed = session.rename('第一句话')
  await expect(loading).rejects.toMatchObject({ status: 413 })
  await renamed
  expect(
    vi.mocked(authenticatedBffFetch).mock.calls.filter(([url]) => url.endsWith('/canvas/name')),
  ).toEqual([])
})

it('空白未命名项目延迟到首次同步才落云端；满额 413 保留本地内容并支持重试恢复', async () => {
  const { UNTITLED_PROJECT } = await import('../../../../features/canvas/lib/projectRepository')
  const project = await projectRepository.create(UNTITLED_PROJECT, undefined, true)
  const record = await openSceneRecord(project.sceneKey)
  const server = new Y.Doc()
  let quotaFull = true
  vi.mocked(putCloudProject).mockClear()
  vi.mocked(putCloudProject).mockImplementation(async () => {
    if (quotaFull)
      throw new ProjectRequestError(413, 'project_quota_exceeded', { count: 1000, limit: 1000 })
    return {
      id: project.id,
      revision: 1,
      name: UNTITLED_PROJECT,
      elementCount: 0,
      updatedAt: 1,
    } as never
  })
  vi.mocked(getCloudProject).mockClear()
  vi.mocked(getCloudProject).mockImplementation(
    async (id) =>
      ({
        id,
        revision: 1,
        name: UNTITLED_PROJECT,
        elementCount: 0,
        document: { version: 1, elements: [] },
      }) as never,
  )
  vi.mocked(authenticatedBffFetch).mockImplementation(async (url) =>
    String(url).endsWith('/canvas/commands')
      ? Response.json([])
      : new Response(new Uint8Array(Y.encodeStateAsUpdate(server)).buffer),
  )
  vi.stubGlobal('WebSocket', Socket)
  const session = new CloudNodeProjectSession(project, record, () => {})
  sessions.push(session)

  await session.load()
  expect(putCloudProject).not.toHaveBeenCalled()
  expect(Socket.instances).toHaveLength(0)
  expect(session.getSnapshot().status).toBe('saved')

  // 首次同步撞上限：不丢本地画布，状态带出当前数量与上限。
  await expect(session.sync()).rejects.toMatchObject({
    status: 413,
    code: 'project_quota_exceeded',
  })
  expect(session.getSnapshot()).toMatchObject({
    status: 'quota-error',
    message: 'errors:projectSync.project_quota_exceeded',
    quota: { count: 1000, limit: 1000 },
  })

  // 清理后重试同步：落云端并建立 WebSocket 确认保存。
  quotaFull = false
  const retrying = session.sync()
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(1))
  const socket = Socket.instances[0]!
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncStep1(server))
  await retrying
  expect(session.getSnapshot().status).toBe('saved')
  expect(session.getSnapshot().quota).toBeUndefined()
  record.dispose()
})

it('延迟上云的空白项目断网编辑后再联网会自动补建并同步', async () => {
  const { UNTITLED_PROJECT } = await import('../../../../features/canvas/lib/projectRepository')
  const project = await projectRepository.create(UNTITLED_PROJECT, undefined, true)
  const record = await openSceneRecord(project.sceneKey)
  const server = new Y.Doc()
  let networkDown = true
  vi.mocked(putCloudProject).mockClear()
  vi.mocked(putCloudProject).mockImplementation(async () => {
    if (networkDown) throw new TypeError('Failed to fetch')
    return {
      id: project.id,
      revision: 1,
      name: UNTITLED_PROJECT,
      elementCount: 0,
      updatedAt: 1,
    } as never
  })
  vi.mocked(getCloudProject).mockClear()
  vi.mocked(getCloudProject).mockImplementation(
    async (id) =>
      ({
        id,
        revision: 1,
        name: UNTITLED_PROJECT,
        elementCount: 0,
        document: { version: 1, elements: [] },
      }) as never,
  )
  vi.mocked(authenticatedBffFetch).mockImplementation(async (url) =>
    String(url).endsWith('/canvas/commands')
      ? Response.json([])
      : new Response(new Uint8Array(Y.encodeStateAsUpdate(server)).buffer),
  )
  vi.stubGlobal('WebSocket', Socket)
  const session = new CloudNodeProjectSession(project, record, () => {})
  sessions.push(session)

  await session.load()
  expect(putCloudProject).not.toHaveBeenCalled()

  // 断网期间编辑画布：首次落云端失败，等待联网恢复。
  session.canvas!.doc.transact(() => {
    session.canvas!.doc.getMap('meta').set('offlineEdit', true)
  }, session.canvas!.origin)
  await vi.waitFor(() => expect(putCloudProject).toHaveBeenCalledTimes(1))
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('media-local'))

  // 恢复联网触发 online 事件：无需再次编辑，自动补建上云并完成同步。
  networkDown = false
  window.dispatchEvent(new Event('online'))
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(1))
  const socket = Socket.instances[0]!
  acknowledgeWrites(socket, server)
  socket.receive(canvasSyncStep1(server))
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('saved'))
  expect(putCloudProject).toHaveBeenCalledTimes(2)
  record.dispose()
})

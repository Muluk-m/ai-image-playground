import { authenticatedBffFetch } from './authClient'
import { scopedStorageName } from './authScope'
import {
  type CachedMedia,
  dbTransaction,
  getCachedMedia,
  pruneCachedMedia,
  putCachedMedia,
  STORE_MEDIA,
} from './db'
import { bffBaseUrl } from './runtimeConfig'

export function mediaIdentity(source: string | undefined): string | undefined {
  return source?.match(/^aip-media:([0-9a-f-]{36})$/i)?.[1]
}
interface Access {
  originalUrl: string
  previewUrl: string
  expiresAt: number
}
type Variant = 'original' | 'preview'
const loaded = new Map<string, Blob>()
interface Loading {
  promise: Promise<Blob>
  /** 还有几处在等；归零且仍在排队的背景预览出队时直接放弃。 */
  wanted: number
}
const loading = new Map<string, Loading>()
const bypassDiskCache = new Set<string>()
let cacheSize = 0
const CACHE_BYTES = 32 * 1024 * 1024
/**
 * 落盘的云媒体上限。媒体身份不可变，所以缓存不失效，只按最久未用腾地方。
 * 省的是 R2 出口带宽与用户的等待：同一张图看第二次不该再下一次。
 */
let diskBudget = 512 * 1024 * 1024

/** 浏览器存储被清空或配额收紧时，缓存只是退化成回源，不该让取图失败。 */
export function setMediaDiskBudgetForTesting(bytes: number): void {
  diskBudget = bytes
}
interface Lane {
  readonly limit: number
  active: number
  readonly waiting: Waiting[]
}
/** 预览很小，可以多路铺满一屏；原图一张就占几十 MB 内存，仍只放两路，免得移动端页面被撑崩。 */
const lanes: Record<Variant, Lane> = {
  preview: { limit: 6, active: 0, waiting: [] },
  original: { limit: 2, active: 0, waiting: [] },
}
interface Waiting {
  readonly lane: Lane
  /** 用户点出来的取图排在前面。 */
  urgent: boolean
  resume: () => void
  /** 没人再要这张图了就放弃排队并返回 true。 */
  abandon: () => boolean
}

/**
 * 预览与原图各有回源上限。作品页一进来就在铺几十张预览，用户这时点「复用配置」「编辑」「看原图」，
 * 要取的那几张会排在整页预览后面——2026-09-22 生产实测，刚加载完就点复用要等 21s。
 * 所以队列分两档：用户点出来的插到所有背景预览之前，背景之间仍按先来后到。
 */
/** 还在排队的回源按缓存键记着，后来的 urgent 调用复用同一请求时能把它提到前面。 */
const queued = new Map<string, Waiting>()
/** urgent 来时同一请求还在查本机缓存、没进队列：先记下来，入队时就按 urgent 排。 */
const urgentIntent = new Set<string>()

function enqueue(entry: Waiting): void {
  const { waiting } = entry.lane
  const firstBackground = entry.urgent ? waiting.findIndex((item) => !item.urgent) : -1
  if (firstBackground >= 0) waiting.splice(firstBackground, 0, entry)
  else waiting.push(entry)
}

function promote(key: string): void {
  const entry = queued.get(key)
  if (!entry || entry.urgent) return
  const { waiting } = entry.lane
  const index = waiting.indexOf(entry)
  // 已出队、正等被唤醒的那一路不在 waiting 里了，不能 splice(-1) 误删队尾别人的请求。
  if (index < 0) return
  waiting.splice(index, 1)
  entry.urgent = true
  enqueue(entry)
}

/** 没人再要就同步摘掉登记：滑回来重新要这张图时必须另起一次，不能接到这个将被拒绝的请求上。 */
function dropUnwanted(key: string): boolean {
  if (loading.get(key)?.wanted !== 0) return false
  loading.delete(key)
  return true
}

const unwanted = () => new DOMException('Media preview no longer needed', 'AbortError')

async function bounded<T>(
  lane: Lane,
  work: () => Promise<T>,
  urgent: boolean,
  key: string,
): Promise<T> {
  // 查本机缓存那会儿就已经滑走的，不占名额。
  if (!urgent && dropUnwanted(key)) throw unwanted()
  if (lane.active >= lane.limit) {
    await new Promise<void>((resolve, reject) => {
      const entry: Waiting = {
        lane,
        urgent,
        resume: () => {
          // 出队即同步摘掉，避免唤醒前的微任务窗口里还能被 promote 找到。
          if (queued.get(key) === entry) queued.delete(key)
          resolve()
        },
        abandon: () => {
          if (entry.urgent || !dropUnwanted(key)) return false
          if (queued.get(key) === entry) queued.delete(key)
          reject(unwanted())
          return true
        },
      }
      queued.set(key, entry)
      enqueue(entry)
    })
  } else lane.active++
  try {
    return await work()
  } finally {
    let next = lane.waiting.shift()
    while (next?.abandon()) next = lane.waiting.shift()
    if (next) next.resume()
    else lane.active--
  }
}

export class MediaRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
  }
}

export async function mediaJson<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs = 30_000,
): Promise<T> {
  const response = await authenticatedBffFetch(`${bffBaseUrl()}/api/media${path}`, {
    ...init,
    cache: 'no-store',
    signal: init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string }
    throw new MediaRequestError(response.status, body.error ?? 'media_unavailable')
  }
  return response.json() as Promise<T>
}

export function blobDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

/** Discard only a failed preview; originals and attachment upload leases remain untouched. */
export async function invalidateMediaPreview(source: string): Promise<void> {
  const id = mediaIdentity(source)
  if (!id) return
  const scope = scopedStorageName('media')
  const cacheId = `${id}:preview`
  const key = `${scope}:${cacheId}`
  await loading.get(key)?.promise.catch(() => {})
  if (scope !== scopedStorageName('media')) throw new Error('media_scope_changed')
  const previous = loaded.get(key)
  if (previous) {
    cacheSize -= previous.size
    loaded.delete(key)
  }
  bypassDiskCache.add(key)
  // Until a replacement arrives, retries bypass disk and any original used for display.
  await dbTransaction(STORE_MEDIA, 'readwrite', (store) => store.delete(cacheId)).catch(() => {})
}

function want(entry: Loading, signal?: AbortSignal): void {
  if (signal?.aborted) return
  entry.wanted++
  signal?.addEventListener('abort', () => entry.wanted--, { once: true })
}

function remember(key: string, data: Blob): void {
  if (data.size > CACHE_BYTES) return
  while (cacheSize + data.size > CACHE_BYTES && loaded.size) {
    const oldest = loaded.keys().next().value!
    cacheSize -= loaded.get(oldest)!.size
    loaded.delete(oldest)
  }
  loaded.set(key, data)
  cacheSize += data.size
}

/** 本会话估算的缓存占用。覆盖写会多算、别的标签页写入会少算，下次扫表时归正。 */
let diskUsage: { scope: string; bytes: number } | undefined
/** 落盘排队做：几路同时写会各扫一遍表。 */
let persistTail: Promise<unknown> = Promise.resolve()

/** 缓存是尽力而为：配额满、隐私模式、库被清掉都只该退化成回源，不该让取图失败。 */
async function persist(media: CachedMedia): Promise<boolean> {
  const scope = scopedStorageName('media')
  const run = persistTail.then(async () => {
    try {
      // 排队期间可能已换账号：`prune` / `put` 都按此刻的 scope 开库，旧写入不能落到新库。
      if (scope !== scopedStorageName('media')) return false
      const known = diskUsage?.scope === scope ? diskUsage.bytes : undefined
      let bytes = known ?? Number.POSITIVE_INFINITY
      // 只在本会话第一次、或估算超限时才扫全表；多腾一成，免得缓存满了以后每张图都扫一遍。
      if (bytes + media.bytes > diskBudget)
        bytes = await pruneCachedMedia(
          Math.max((known === undefined ? diskBudget : diskBudget * 0.9) - media.bytes, 0),
        )
      if (scope !== scopedStorageName('media')) return false
      await putCachedMedia(media)
      diskUsage = { scope, bytes: bytes + media.bytes }
      return true
    } catch {
      diskUsage = undefined
      return false
    }
  })
  persistTail = run
  return run
}

// Only string consumers need Base64. Share their conversion without pinning evicted blobs.
const encoded = new WeakMap<Blob, Promise<string>>()
export async function resolveMediaSource(
  source: string,
  variant: Variant | 'display' = 'original',
  urgent = false,
  signal?: AbortSignal,
): Promise<string> {
  if (!mediaIdentity(source)) return source
  const scope = scopedStorageName('media')
  const blob = await resolveMediaBlob(source, variant, urgent, signal)
  let data = encoded.get(blob)
  if (!data) {
    data = blobDataUrl(blob).catch((error) => {
      encoded.delete(blob)
      throw error
    })
    encoded.set(blob, data)
  }
  const result = await data
  if (scope !== scopedStorageName('media')) throw new Error('media_scope_changed')
  return result
}

/**
 * Stable media identities remain in documents; expiring URLs only live for this request.
 *
 * 三级：会话热表 → 本机缓存（`media` 表）→ 回源。媒体身份不可变，所以本机命中不必校验新鲜度；
 * 只有真回源才占限流名额，`urgent` 是用户当场点出来的那几张，插在正在铺的背景预览之前。
 * `signal` 表示这处不再需要（卡片滑走）：所有等的人都走了，还没轮到的回源就不发。
 */
export async function resolveMediaBlob(
  source: string,
  variant: Variant | 'display' = 'original',
  urgent = false,
  signal?: AbortSignal,
): Promise<Blob> {
  const id = mediaIdentity(source)
  if (!id) throw new Error('invalid_media_ref')
  const reuseOriginal = variant === 'display'
  if (variant === 'display') variant = 'preview'
  const scope = scopedStorageName('media')
  const assertScope = () => {
    if (scope !== scopedStorageName('media')) throw new Error('media_scope_changed')
  }
  const cacheId = `${id}:${variant}`
  const key = `${scope}:${cacheId}`
  // Display can reuse already downloaded pixels; it never fetches an original for a thumbnail.
  const hitKey =
    reuseOriginal && !loaded.has(key) && !bypassDiskCache.has(key) ? `${scope}:${id}:original` : key
  const hit = loaded.get(hitKey)
  if (hit) {
    loaded.delete(hitKey)
    loaded.set(hitKey, hit)
    return hit
  }
  const pending = loading.get(key)
  if (pending) {
    if (urgent) {
      urgentIntent.add(key)
      promote(key)
    }
    want(pending, signal)
    return pending.promise
  }
  const operation = (async () => {
    const cached = bypassDiskCache.has(key)
      ? undefined
      : await getCachedMedia(cacheId).catch(() => undefined)
    assertScope()
    if (cached) {
      const data = new Blob([cached.data], { type: cached.contentType })
      remember(key, data)
      return data
    }
    return bounded(
      lanes[variant],
      async () => {
        assertScope()
        const deadline = variant === 'original' ? new AbortController() : undefined
        const timer = deadline
          ? setTimeout(
              () => deadline.abort(new DOMException('Media download timed out', 'TimeoutError')),
              300_000,
            )
          : undefined
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            let stage: 'access' | 'fetch' | 'body' = 'access'
            try {
              deadline?.signal.throwIfAborted()
              const access = await mediaJson<Access>(`/${id}/access`, { signal: deadline?.signal })
              assertScope()
              stage = 'fetch'
              const response = await fetch(
                variant === 'preview' ? access.previewUrl : access.originalUrl,
                {
                  credentials: 'omit',
                  signal: deadline?.signal ?? AbortSignal.timeout(30_000),
                },
              )
              assertScope()
              if (!response.ok) {
                void response.body?.cancel().catch(() => {})
                throw new MediaRequestError(response.status, 'media_download_failed')
              }
              stage = 'body'
              const bytes = await response.arrayBuffer()
              const contentType = response.headers.get('content-type') ?? 'application/octet-stream'
              const data = new Blob([bytes], { type: contentType })
              assertScope()
              deadline?.signal.throwIfAborted()
              remember(key, data)
              if (
                await persist({
                  id: cacheId,
                  data: bytes,
                  contentType,
                  bytes: bytes.byteLength,
                  lastUsedAt: Date.now(),
                })
              )
                bypassDiskCache.delete(key)
              return data
            } catch (error) {
              assertScope()
              deadline?.signal.throwIfAborted()
              // Refresh signed URLs on expiry; original downloads also recover interrupted bodies
              // and temporary API/storage failures, before any bytes enter the cache.
              const expired =
                stage === 'fetch' && error instanceof MediaRequestError && error.status === 403
              const network =
                error instanceof TypeError && (stage === 'fetch' || variant === 'original')
              const transientOriginal =
                variant === 'original' &&
                ((error instanceof MediaRequestError &&
                  [408, 429, 500, 502, 503, 504].includes(error.status)) ||
                  (error instanceof DOMException &&
                    (error.name === 'AbortError' || error.name === 'TimeoutError')))
              if (attempt === 0 && (expired || network || transientOriginal)) continue
              throw error
            }
          }
          throw new Error('media_download_failed')
        } finally {
          clearTimeout(timer)
        }
      },
      urgent || urgentIntent.has(key),
      key,
    )
  })()
  const entry: Loading = { promise: operation, wanted: 0 }
  loading.set(key, entry)
  want(entry, signal)
  try {
    return await operation
  } finally {
    // 被放弃后可能已经有新的一次在跑，别把它的登记抹掉。
    if (loading.get(key) === entry) {
      loading.delete(key)
      urgentIntent.delete(key)
    }
  }
}

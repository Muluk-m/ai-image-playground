import {
  accountScope,
  isUserStorageScope,
  onClientStorageScopeChange,
  scopedStorageName,
} from './authScope'
import {
  getAttachmentLimits,
  getMediaLimits,
  isClientCapabilityEnabled,
  supportsDirectSubmitExactMedia,
} from './clientCapabilities'
import { compressInputImageDataUrls, fingerprintDataUrl } from './compressInputImage'
import { getDataUrlDecodedByteSize, getDataUrlEncodedByteSize } from './imageApiShared'
import { imageMimeFromBytes } from './imageBytes'
import { uploadMediaSource } from './mediaUpload'
import { bffBaseUrl } from './runtimeConfig'

/**
 * 达到该编码体积的本地 data URL 提交时走预签名直传（转成 `aip-media:<id>`）。更小的图只用后台预传好的结果，
 * 没有就内联：现场直传要多跑几次往返，不如让服务端直接写。
 */
export const DIRECT_SUBMIT_UPLOAD_MIN_BYTES = 64 * 1024
export const DIRECT_SUBMIT_UPLOAD_TIMEOUT_MS = 30_000

const MAX_CACHE_ENTRIES = 24
const MAX_WARMUP_PER_BATCH = 4
const MAX_WARMUP_IN_FLIGHT = 2
const DEFAULT_UPLOAD_CONCURRENCY = 4
const LEASE_SAFETY_MARGIN_MS = 5 * 60_000
const DEFAULT_CACHE_TTL_MS = 10 * 60_000
const DIRECT_SUBMIT_HEADER_RE = /^data:(image\/(?:jpeg|png|webp));base64$/
const CANONICAL_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

interface CachedDirectMedia {
  readonly mediaId: string
  readonly expiresAt: number
}

interface InFlightDirectMedia {
  readonly controller: AbortController
  readonly promise: Promise<CachedDirectMedia | null>
  readonly generation: number
  waiters: number
  background: boolean
  backgroundTimer?: ReturnType<typeof setTimeout>
}

export interface DirectSubmitMediaResolution {
  readonly url: string
  readonly promoted: boolean
  readonly cacheHit: boolean
}

let cacheScope: string | null = null
let cacheGeneration = 0
let backgroundWarmupsInFlight = 0
const cached = new Map<string, CachedDirectMedia>()
const inFlight = new Map<string, InFlightDirectMedia>()

function currentCacheScope(): string {
  return `${scopedStorageName('media')}|${bffBaseUrl()}`
}

function syncCacheScope(): void {
  const next = currentCacheScope()
  if (cacheScope === null) {
    cacheScope = next
    return
  }
  if (next === cacheScope) return
  clearDirectSubmitMediaCache()
  cacheScope = next
}

/**
 * 依据服务端下发的附件上传并发度计算后台预热配额，始终至少为前台提交/附件留出 1 路并发；
 * 限制为 1 时禁用后台预热，防止慢网下前台请求被后台预热阻塞。
 */
function warmupConcurrencyBudget(): number {
  const configured = getAttachmentLimits()?.uploadConcurrency
  const effectiveLimit =
    typeof configured === 'number' && Number.isFinite(configured) && configured >= 1
      ? Math.floor(configured)
      : DEFAULT_UPLOAD_CONCURRENCY
  return Math.min(MAX_WARMUP_IN_FLIGHT, Math.max(0, effectiveLimit - 1))
}

function acquireBackgroundSlot(generation: number): boolean {
  if (generation !== cacheGeneration) return false
  if (backgroundWarmupsInFlight >= warmupConcurrencyBudget()) return false
  backgroundWarmupsInFlight += 1
  return true
}

function releaseBackgroundSlot(generation: number): void {
  if (generation !== cacheGeneration) return
  backgroundWarmupsInFlight = Math.max(0, backgroundWarmupsInFlight - 1)
}

/**
 * 仅当 data URL 的声明 MIME、文件头魔数与标准 RFC 4648 base64 编码都与 BFF
 * `exact(bytes, contentType)` 输出完全一致时才提升为预签名直传，避免回退内联时
 * 产生不同的 `commandHash`（导致同 `client_request_id` 重试返回 409）。
 */
function isCanonicalDirectUploadDataUrl(url: string): boolean {
  const comma = url.indexOf(',')
  if (comma < 0) return false
  const match = DIRECT_SUBMIT_HEADER_RE.exec(url.slice(0, comma))
  if (!match) return false
  const b64 = url.slice(comma + 1)
  if (b64.length < 16 || b64.length % 4 !== 0 || !CANONICAL_BASE64_RE.test(b64)) return false
  try {
    const tail = b64.slice(-4)
    if (btoa(atob(tail)) !== tail) return false
    const headRaw = atob(b64.slice(0, Math.min(24, b64.length)))
    const headBytes = new Uint8Array(headRaw.length)
    for (let i = 0; i < headRaw.length; i += 1) headBytes[i] = headRaw.charCodeAt(i)
    return imageMimeFromBytes(headBytes.buffer) === match[1]
  } catch {
    return false
  }
}

export function canUseDirectSubmitUpload(): boolean {
  return (
    isUserStorageScope() &&
    supportsDirectSubmitExactMedia() &&
    isClientCapabilityEnabled('accounts:sync') &&
    isClientCapabilityEnabled('agent:attachments')
  )
}

function isEligibleDataUrl(url: string): boolean {
  if (!url.startsWith('data:image/') || !isCanonicalDirectUploadDataUrl(url)) {
    return false
  }
  const attachmentByteLimit = getAttachmentLimits()?.imageBytes ?? getMediaLimits()?.imageBytes
  if (attachmentByteLimit !== undefined && getDataUrlDecodedByteSize(url) > attachmentByteLimit) {
    return false
  }
  return true
}

function pruneExpired(now: number): void {
  for (const [key, entry] of cached) {
    if (entry.expiresAt <= now) cached.delete(key)
  }
}

function readCached(key: string, now = Date.now()): CachedDirectMedia | undefined {
  const entry = cached.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= now) {
    cached.delete(key)
    return undefined
  }
  // LRU: touch on read so repeatedly reused reference images stay hot.
  cached.delete(key)
  cached.set(key, entry)
  return entry
}

function writeCached(key: string, entry: CachedDirectMedia, now: number): void {
  pruneExpired(now)
  cached.delete(key)
  cached.set(key, entry)
  while (cached.size > MAX_CACHE_ENTRIES) {
    const oldest = cached.keys().next().value
    if (oldest === undefined) break
    cached.delete(oldest)
  }
}

function clearBackgroundTimer(entry: InFlightDirectMedia): void {
  if (entry.backgroundTimer !== undefined) {
    clearTimeout(entry.backgroundTimer)
    entry.backgroundTimer = undefined
  }
}

function releaseEntryBackground(entry: InFlightDirectMedia): void {
  if (!entry.background) return
  entry.background = false
  releaseBackgroundSlot(entry.generation)
}

/**
 * 启动一次直传。若 `background === true`，调用方已提前通过 `acquireBackgroundSlot(generation)`
 * 占好后台槽位，所有权移交给本条目（结束/超时/清缓存时释放）。
 */
function startUpload(
  key: string,
  url: string,
  background: boolean,
  generation: number,
): InFlightDirectMedia {
  const sameAccount = accountScope()
  const expectedScope = cacheScope ?? currentCacheScope()
  const controller = new AbortController()

  const cleanup = () => {
    clearBackgroundTimer(entry)
    releaseEntryBackground(entry)
    if (inFlight.get(key) === entry) inFlight.delete(key)
  }

  const entry: InFlightDirectMedia = {
    controller,
    generation,
    waiters: 0,
    background,
    promise: uploadMediaSource(url, {
      signal: controller.signal,
      purpose: 'conversation-attachment',
    }).then(
      (uploaded): CachedDirectMedia | null => {
        cleanup()
        if (
          generation !== cacheGeneration ||
          !uploaded?.id ||
          !sameAccount() ||
          currentCacheScope() !== expectedScope
        ) {
          return null
        }
        const now = Date.now()
        if (typeof uploaded.leaseExpiresAt === 'number') {
          // 服务端明确给了过期时刻：已过期时绝不回退默认 TTL，也不交给当前提交复用。
          if (uploaded.leaseExpiresAt <= now) return null
          const cacheUntil = uploaded.leaseExpiresAt - LEASE_SAFETY_MARGIN_MS
          const record: CachedDirectMedia = {
            mediaId: uploaded.id,
            expiresAt: Math.max(0, cacheUntil),
          }
          if (cacheUntil > now) writeCached(key, record, now)
          return record
        }
        const record: CachedDirectMedia = {
          mediaId: uploaded.id,
          expiresAt: now + DEFAULT_CACHE_TTL_MS,
        }
        writeCached(key, record, now)
        return record
      },
      () => {
        cleanup()
        return null
      },
    ),
  }

  if (background) {
    entry.backgroundTimer = setTimeout(() => {
      entry.backgroundTimer = undefined
      if (entry.waiters > 0) return
      releaseEntryBackground(entry)
      if (inFlight.get(key) === entry) inFlight.delete(key)
      controller.abort()
    }, DIRECT_SUBMIT_UPLOAD_TIMEOUT_MS)
  }

  inFlight.set(key, entry)
  return entry
}

/**
 * 附参考图时在后台静默预传到对象存储并写入会话缓存，把点击发送时的直传 RTT 提前到打字阶段。
 * 容量准入位于压缩之前：按 `uploadConcurrency - 1` 共享有界后台配额（压缩与上传共用同一槽位），
 * 满载、单批超 4 张或并发限制为 1 时直接跳过，避免触发多余的 Canvas 解码编码或挤占前台上传槽位。
 */
export function warmDirectSubmitMedia(
  urls: readonly string[],
  options?: { readonly compress?: boolean },
): void {
  syncCacheScope()
  if (!urls.length || urls.length > MAX_WARMUP_PER_BATCH || !canUseDirectSubmitUpload()) return
  const budget = warmupConcurrencyBudget()
  if (budget <= 0) return
  const generation = cacheGeneration
  const sameAccount = accountScope()
  const expectedScope = cacheScope ?? currentCacheScope()
  // 大图先占后台名额：小图没预传上，提交时内联的代价也小。
  const unique = [...new Set(urls)]
    .filter((url) => url.startsWith('data:image/'))
    .sort((a, b) => b.length - a.length)
  if (!unique.length) return
  const compress = options?.compress !== false

  const startPreparedWithSlot = (preparedUrl: string): boolean => {
    if (generation !== cacheGeneration || !sameAccount() || currentCacheScope() !== expectedScope) {
      return false
    }
    if (!isEligibleDataUrl(preparedUrl)) return false
    const key = fingerprintDataUrl(preparedUrl)
    if (readCached(key)) return false
    const existing = inFlight.get(key)
    if (existing && !existing.controller.signal.aborted) return false
    startUpload(key, preparedUrl, true, generation)
    return true
  }

  if (!compress) {
    for (const url of unique) {
      if (!acquireBackgroundSlot(generation)) break
      if (!startPreparedWithSlot(url)) releaseBackgroundSlot(generation)
    }
    return
  }

  // 在每次压缩前申请 1 个后台配额；若压缩后无需上传（不合规/已缓存）立即释放并继续检查后续图片，
  // 若槽位已满则直接停止，不在满载时做无用压缩。
  if (!acquireBackgroundSlot(generation)) return

  void (async () => {
    let holdingSlot = true
    try {
      for (const rawUrl of unique) {
        if (
          generation !== cacheGeneration ||
          !sameAccount() ||
          currentCacheScope() !== expectedScope
        ) {
          break
        }
        if (!holdingSlot) {
          if (!acquireBackgroundSlot(generation)) break
          holdingSlot = true
        }
        const [preparedUrl] = await compressInputImageDataUrls([rawUrl])
        if (preparedUrl && startPreparedWithSlot(preparedUrl)) {
          // 槽位所有权已移交给 in-flight 上传条目。
          holdingSlot = false
        } else {
          releaseBackgroundSlot(generation)
          holdingSlot = false
        }
      }
    } catch {
      // 后台预热失败一律静默忽略。
    } finally {
      if (holdingSlot) releaseBackgroundSlot(generation)
    }
  })()
}

/**
 * 将单张本地参考图解析为预签名直传后的 `aip-media:<id>`；优先命中会话缓存或复用后台预传，
 * 超时或失败立即回退原 data URL，并在无其他等待者时中止底层上传请求。
 */
export function resolveDirectSubmitMedia(
  url: string,
  options?: { readonly timeoutMs?: number },
): Promise<DirectSubmitMediaResolution> {
  syncCacheScope()
  if (!canUseDirectSubmitUpload() || !isEligibleDataUrl(url)) {
    return Promise.resolve({ url, promoted: false, cacheHit: false })
  }
  const key = fingerprintDataUrl(url)
  const hit = readCached(key)
  if (hit) {
    return Promise.resolve({
      url: `aip-media:${hit.mediaId}`,
      promoted: true,
      cacheHit: true,
    })
  }
  if (getDataUrlEncodedByteSize(url) < DIRECT_SUBMIT_UPLOAD_MIN_BYTES) {
    // 本次内联不等待；顺手预传，同一张图下次提交就能命中。
    warmDirectSubmitMedia([url], { compress: false })
    return Promise.resolve({ url, promoted: false, cacheHit: false })
  }
  const candidate = inFlight.get(key)
  const existing = candidate && !candidate.controller.signal.aborted ? candidate : undefined
  const reused = existing !== undefined
  const entry = existing ?? startUpload(key, url, false, cacheGeneration)
  // 前台提交接管后立即取消后台预热短超时，避免提交过程中被后台计时器提前掐断。
  clearBackgroundTimer(entry)
  entry.waiters += 1
  const timeoutMs = options?.timeoutMs ?? DIRECT_SUBMIT_UPLOAD_TIMEOUT_MS
  return new Promise<DirectSubmitMediaResolution>((resolve) => {
    let settled = false
    const finish = (result: DirectSubmitMediaResolution, timedOut = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      entry.waiters = Math.max(0, entry.waiters - 1)
      if (timedOut && entry.waiters === 0) {
        clearBackgroundTimer(entry)
        releaseEntryBackground(entry)
        if (inFlight.get(key) === entry) inFlight.delete(key)
        entry.controller.abort()
      }
      resolve(result)
    }
    // 独立超时竞争：即使 uploadMediaSource 正在等全局上传并发槽位（不监听 signal），
    // 超时也能立刻回退原始 data URL，不阻塞提交流程，同时中止无等待者的后台上传。
    const timer = setTimeout(() => {
      finish({ url, promoted: false, cacheHit: false }, true)
    }, timeoutMs)
    void entry.promise.then((uploaded) => {
      finish(
        uploaded?.mediaId
          ? { url: `aip-media:${uploaded.mediaId}`, promoted: true, cacheHit: reused }
          : { url, promoted: false, cacheHit: false },
      )
    })
  })
}

/** 提交收到 BFF `invalid_input_image` 时淘汰可能已过期/被清理的缓存项。 */
export function evictDirectSubmitMedia(urls: readonly string[]): void {
  for (const url of urls) {
    if (!url.startsWith('data:image/')) continue
    cached.delete(fingerprintDataUrl(url))
  }
}

export function clearDirectSubmitMediaCache(): void {
  cacheGeneration += 1
  for (const entry of inFlight.values()) {
    clearBackgroundTimer(entry)
    entry.background = false
    entry.controller.abort()
  }
  inFlight.clear()
  cached.clear()
  backgroundWarmupsInFlight = 0
  cacheScope = null
}

onClientStorageScopeChange(clearDirectSubmitMediaCache)

import {
  type AttachmentLimits,
  CAPABILITIES,
  type CapabilityKey,
  type ClientCapabilityKey,
  type ClientCapabilityManifest,
  type ClientPostHogConfig,
  canvasUploadConflictsSupported,
  type MediaLimits,
} from '@image-playground/shared'
import { takeEarlyCapabilities } from '../boot/earlyRequests'

function disabledManifest(): ClientCapabilityManifest {
  const manifest: Partial<Record<ClientCapabilityKey, boolean>> = {}
  for (const [key, definition] of Object.entries(CAPABILITIES)) {
    if (definition.clientExposed) manifest[key as ClientCapabilityKey] = false
  }
  return manifest as ClientCapabilityManifest
}

function parseManifest(input: unknown): ClientCapabilityManifest | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  const manifest = { ...disabledManifest() }
  for (const [key, definition] of Object.entries(CAPABILITIES)) {
    if (!definition.clientExposed) continue
    // Older BFFs omit newer flags; leave those disabled without hiding existing features.
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue
    if (typeof record[key] !== 'boolean') return null
    manifest[key as ClientCapabilityKey] = record[key]
  }
  return manifest
}

export interface GenerationRetention {
  readonly days: number
  readonly startsAt: number
}

let currentManifest = disabledManifest()
let attachmentLimits: AttachmentLimits | undefined
let mediaLimits: MediaLimits | undefined
let generationRetention: GenerationRetention | undefined
let directSubmitExactMedia = false
let posthogConfig: ClientPostHogConfig | undefined
const CAPABILITY_RETRY_DELAYS_MS = [5000, 10_000]
const CAPABILITY_DEADLINE_MS = 30_000

export async function bootstrapClientCapabilities(
  bffEnabled: boolean,
  bffBaseUrl: string,
  required = false,
): Promise<ClientCapabilityManifest> {
  currentManifest = disabledManifest()
  attachmentLimits = undefined
  mediaLimits = undefined
  generationRetention = undefined
  directSubmitExactMedia = false
  posthogConfig = undefined
  if (!bffEnabled) return currentManifest

  let result: { body: unknown; parsed: ClientCapabilityManifest | null } | null = null
  try {
    result = await requestManifest(bffBaseUrl)
    if (!result?.parsed && required) throw new Error('capability_manifest_unavailable')
    if (result?.parsed) {
      currentManifest = result.parsed
    }
    const body = result?.body
    if (
      result?.parsed?.['agent:attachments'] &&
      result.parsed['agent:bulk-attachments'] === true &&
      typeof body === 'object' &&
      body !== null &&
      'attachmentLimits' in body
    ) {
      const limits = body.attachmentLimits as AttachmentLimits | null
      if (
        limits &&
        [
          limits.logicalReferences,
          limits.imageBytes,
          limits.imagePixels,
          limits.uploadConcurrency,
        ].every((value) => Number.isSafeInteger(value) && value > 0) &&
        limits.logicalReferences <= 100 &&
        limits.uploadConcurrency <= 4
      )
        attachmentLimits = limits
    }
    if (
      result?.parsed?.['accounts:sync'] &&
      typeof body === 'object' &&
      body !== null &&
      'mediaLimits' in body
    ) {
      const limits = body.mediaLimits as MediaLimits | null
      if (
        limits &&
        [limits.imageBytes, limits.imagePixels].every(
          (value) => Number.isSafeInteger(value) && value > 0,
        )
      )
        mediaLimits = { imageBytes: limits.imageBytes, imagePixels: limits.imagePixels }
    }
    if (
      result?.parsed?.['accounts:sync'] &&
      typeof body === 'object' &&
      body !== null &&
      'generationRetentionDays' in body
    ) {
      const { generationRetentionDays: days, generationRetentionStartsAt: startsAt } = body as {
        generationRetentionDays?: unknown
        generationRetentionStartsAt?: unknown
      }
      if (
        typeof days === 'number' &&
        Number.isSafeInteger(days) &&
        days > 0 &&
        typeof startsAt === 'number' &&
        Number.isSafeInteger(startsAt)
      )
        generationRetention = { days, startsAt }
    }
    if (
      typeof body === 'object' &&
      body !== null &&
      'directSubmitExactMedia' in body &&
      (body as { directSubmitExactMedia?: unknown }).directSubmitExactMedia === true
    ) {
      directSubmitExactMedia = true
    }
    if (typeof body === 'object' && body !== null && 'posthog' in body) {
      const candidate = (body as { posthog?: unknown }).posthog
      if (
        typeof candidate === 'object' &&
        candidate !== null &&
        typeof (candidate as { apiKey?: unknown }).apiKey === 'string' &&
        (candidate as { apiKey: string }).apiKey.trim().length > 0 &&
        typeof (candidate as { apiHost?: unknown }).apiHost === 'string' &&
        (candidate as { apiHost: string }).apiHost.trim().length > 0
      ) {
        const environment = (candidate as { environment?: unknown }).environment
        posthogConfig = {
          apiKey: (candidate as { apiKey: string }).apiKey.trim(),
          apiHost: (candidate as { apiHost: string }).apiHost.trim().replace(/\/+$/, ''),
          ...(typeof environment === 'string' && environment.trim()
            ? { environment: environment.trim() }
            : {}),
        }
      }
    }
  } catch (error) {
    // A missing capability response must never enable a feature.
    if (required) throw error
  }
  return currentManifest
}

async function requestManifest(
  bffBaseUrl: string,
): Promise<{ body: unknown; parsed: ClientCapabilityManifest } | null> {
  const base = bffBaseUrl.replace(/\/+$/, '')
  const controller = new AbortController()
  let early = takeEarlyCapabilities(base)
  const cancelEarly = early?.cancel
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise((resolve, reject) => {
      let started = 0
      let pending = 0
      let settled = false
      let retryable = true
      const finish = (deliver: () => void) => {
        if (settled) return
        settled = true
        deliver()
      }
      const start = () => {
        if (settled || !retryable || started > CAPABILITY_RETRY_DELAYS_MS.length) return
        clearTimeout(retryTimer)
        const delay = CAPABILITY_RETRY_DELAYS_MS[started++]
        pending++
        if (delay !== undefined) retryTimer = setTimeout(start, delay)
        // Keep earlier requests alive: cancelling at 5/10/15s discards every 16s response.
        const usedEarly = early !== undefined
        void (async () => {
          const first = early?.response
          early = undefined
          const response = await (first ??
            fetch(`${base}/api/capabilities`, {
              cache: 'no-store',
              signal: controller.signal,
            }))
          if (!response.ok) {
            if ([408, 429, 500, 502, 503, 504].includes(response.status))
              throw new Error('capability_manifest_unavailable')
            return null
          }
          const body: unknown = await response.json()
          const parsed = parseManifest(body)
          if (!parsed) return null
          return { body, parsed }
        })().then(
          (result) => {
            pending--
            if (settled) return
            if (result) finish(() => resolve(result))
            else {
              retryable = false
              clearTimeout(retryTimer)
              if (pending === 0) finish(() => resolve(null))
            }
          },
          (error: unknown) => {
            pending--
            if (settled) return
            // 提前请求已经失败时立刻发正式请求，不要按第 0 次尝试干等 5 秒。
            if (usedEarly && retryable && started === 1) {
              clearTimeout(retryTimer)
              start()
              return
            }
            if (pending === 0 && (!retryable || started > CAPABILITY_RETRY_DELAYS_MS.length))
              finish(() => reject(error))
          },
        )
      }
      deadline = setTimeout(
        () => finish(() => reject(new Error('capability_request_timeout'))),
        CAPABILITY_DEADLINE_MS,
      )
      start()
    })
  } finally {
    clearTimeout(retryTimer)
    clearTimeout(deadline)
    controller.abort()
    cancelEarly?.()
  }
}

/**
 * 是否在图片上传完之前就同步画布文档。服务端自 #1496（10-25）起都接受带本机 fileId 的节点，不再看握手。
 * 先发文档要靠并发覆盖后的补写（依赖 Yjs 内部结构）；装上的 yjs 自检不通过时照旧等图片上云再同步。
 */
export function supportsCanvasPendingMedia(): boolean {
  return canvasUploadConflictsSupported()
}

export function getClientCapabilityManifest(): Readonly<ClientCapabilityManifest> {
  return currentManifest
}

export function isClientCapabilityEnabled(key: CapabilityKey): boolean {
  const definition = CAPABILITIES[key]
  if (!definition.clientExposed) return false
  return currentManifest[key as ClientCapabilityKey]
}

/** 普通云媒体单张上限（服务端 `sync:asset-image-bytes`）；服务端没有给就是 undefined。 */
export function getMediaLimits(): Readonly<MediaLimits> | undefined {
  return mediaLimits
}

/** 作品到期删除的天数与开始时间；没启用或旧服务端是 undefined。 */
export function getGenerationRetention(): GenerationRetention | undefined {
  return generationRetention
}

export function getAttachmentLimits(): Readonly<AttachmentLimits> | undefined {
  return attachmentLimits
}

/** 服务端是否支持队列提交原字节媒体直通（避免旧代 BFF 二次压缩破坏幂等哈希）。 */
export function supportsDirectSubmitExactMedia(): boolean {
  return directSubmitExactMedia
}

/** 服务端下发的 PostHog 前端配置；未配置或未启用时返回 undefined。 */
export function getClientPostHogConfig(): Readonly<ClientPostHogConfig> | undefined {
  return posthogConfig
}

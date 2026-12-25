import { createHash } from 'node:crypto'
import {
  type AnalyticsEvent,
  analyticsProperties,
  type ClientPostHogConfig,
  isAnalyticsProjectKey,
  normalizeAnalyticsHost,
} from '@image-playground/shared'
import { appVersion } from './app-version'
import { isCapabilityEnabled } from './capabilities'
import { log } from './logger'

/**
 * 服务端产品分析，事件目录见 packages/shared/src/analytics.ts。
 *
 * - 部署没给 `POSTHOG_API_KEY`，或后台 `analytics:product` 关着：所有调用都是空操作。
 * - 上报只进内存队列，定时批量发 `/batch/`；网络失败只记一条节流的 warn，事件丢掉，
 *   绝不重试到阻塞或拖慢业务，也绝不抛给调用方。
 * - 只收标量属性；调用方负责不传提示词、正文、地址、邮箱这类内容（见目录里的说明）。
 */

interface AnalyticsSettings {
  readonly projectKey: string
  readonly host: string
  readonly environment: string
}

interface QueuedEvent {
  readonly event: string
  readonly distinct_id: string
  readonly timestamp: string
  readonly uuid: string
  readonly properties: Record<string, unknown>
}

export type ServerAnalyticsEvent = AnalyticsEvent<'server'> & {
  readonly distinctId: string | null | undefined
  readonly set?: { is_paying: boolean; last_paid_at: string }
  readonly setOnce?: { signup_method: string; signed_up_at: string } | { first_paid_at: string }
  /** 事件实际发生的时刻（毫秒）；缺省为现在。 */
  readonly timestamp?: number
  /**
   * 业务上的唯一键（任务 id、订单 id）。同一个键生成同一个事件 uuid，配合业务时刻作 timestamp，
   * 重放或重试的上报在 PostHog 里会被合并成一条。
   */
  readonly dedupeKey?: string
}

const MAX_QUEUE = 2000
const BATCH_SIZE = 200
const FLUSH_INTERVAL_MS = 10_000
const REQUEST_TIMEOUT_MS = 5_000
/** 进行中的查账最多 2 秒（见 generation-analytics），再留一次完整请求的时间。 */
const SHUTDOWN_WINDOW_MS = 2_000 + REQUEST_TIMEOUT_MS
const WARN_INTERVAL_MS = 60_000

let settings: AnalyticsSettings | null | undefined
let queue: QueuedEvent[] = []
let timer: ReturnType<typeof setInterval> | undefined
let inFlight: Promise<void> | null = null
let lastWarnAt = 0
let droppedSinceWarn = 0
type FetchLike = (input: string, init: RequestInit) => Promise<Response>
let fetchImpl: FetchLike = (input, init) => fetch(input, init)

export function readAnalyticsSettings(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AnalyticsSettings | null {
  const projectKey = env.POSTHOG_API_KEY?.trim() ?? ''
  if (!projectKey) return null
  if (!isAnalyticsProjectKey(projectKey)) {
    log.warn({ event: 'analytics.invalid_project_key' }, 'POSTHOG_API_KEY ignored')
    return null
  }
  const host = normalizeAnalyticsHost(env.POSTHOG_HOST?.trim() || 'https://us.i.posthog.com')
  if (!host) {
    log.warn({ event: 'analytics.invalid_host' }, 'POSTHOG_HOST must be an https origin')
    return null
  }
  const environment = env.POSTHOG_ENVIRONMENT?.trim() || 'unknown'
  return { projectKey, host, environment }
}

function currentSettings(): AnalyticsSettings | null {
  if (settings === undefined) settings = readAnalyticsSettings()
  return settings
}

/** 本进程是否在上报：部署配了 key 且运营开关开着。开关是热切换，每次都现读。 */
export function analyticsEnabled(): boolean {
  return currentSettings() !== null && isCapabilityEnabled('analytics:product')
}

export function clientPostHogConfig(): ClientPostHogConfig | undefined {
  const settings = currentSettings()
  if (!settings || !isCapabilityEnabled('analytics:product')) return undefined
  return { apiKey: settings.projectKey, apiHost: settings.host, environment: settings.environment }
}

/** 由事件名和业务键算出稳定的 UUID（版本位按 v4 写，只用作去重键）。 */
export function analyticsEventUuid(event: string, key: string): string {
  const hex = createHash('sha256')
    .update(`${event}\u0000${key}`)
    .digest('hex')
    .slice(0, 32)
    .split('')
  hex[12] = '4'
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  const s = hex.join('')
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`
}

function warn(message: string, fields: Record<string, unknown>): void {
  const now = Date.now()
  if (now - lastWarnAt < WARN_INTERVAL_MS) return
  lastWarnAt = now
  log.warn({ event: 'analytics.capture_failed', dropped: droppedSinceWarn, ...fields }, message)
  droppedSinceWarn = 0
}

/** 记一个服务端事件。永不抛错、永不等待网络。 */
export function captureServerEvent(input: ServerAnalyticsEvent): void {
  try {
    if (!input.distinctId || !analyticsEnabled()) return
    const current = currentSettings()!
    const properties: Record<string, unknown> = {
      ...analyticsProperties(input),
      schema_version: 1,
      environment: current.environment,
      app_version: appVersion(),
      event_source: 'server',
      $lib: 'muvloom-bff',
      // 请求来自我们的服务器，按它的 IP 解析地区只会把所有人都算到机房所在地。
      $geoip_disable: true,
    }
    if (input.set)
      properties.$set = { is_paying: input.set.is_paying, last_paid_at: input.set.last_paid_at }
    if (input.setOnce)
      properties.$set_once =
        'first_paid_at' in input.setOnce
          ? { first_paid_at: input.setOnce.first_paid_at }
          : { signup_method: input.setOnce.signup_method, signed_up_at: input.setOnce.signed_up_at }
    if (queue.length >= MAX_QUEUE) {
      queue.shift()
      droppedSinceWarn++
    }
    queue.push({
      event: input.event,
      distinct_id: input.distinctId,
      timestamp: new Date(input.timestamp ?? Date.now()).toISOString(),
      uuid: input.dedupeKey
        ? analyticsEventUuid(input.event, input.dedupeKey)
        : crypto.randomUUID(),
      properties,
    })
    ensureTimer()
    if (queue.length >= BATCH_SIZE) void flushAnalytics()
  } catch (error) {
    warn('analytics capture skipped', { err: error instanceof Error ? error.message : 'unknown' })
  }
}

function ensureTimer(): void {
  if (timer) return
  timer = setInterval(() => void flushAnalytics(), FLUSH_INTERVAL_MS)
  ;(timer as { unref?: () => void }).unref?.()
}

async function sendBatch(current: AnalyticsSettings, batch: QueuedEvent[]): Promise<void> {
  try {
    const response = await fetchImpl(`${current.host}/batch/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: current.projectKey, batch }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    await response.body?.cancel()
    if (!response.ok) {
      droppedSinceWarn += batch.length
      warn('analytics batch rejected', { status: response.status })
    }
  } catch (error) {
    droppedSinceWarn += batch.length
    warn('analytics batch failed', { err: error instanceof Error ? error.name : 'unknown' })
  }
}

/** 把队列里的事件发出去；同一时刻只有一个批次在路上。 */
export async function flushAnalytics(): Promise<void> {
  if (inFlight) return inFlight
  if (queue.length === 0) return
  inFlight = (async () => {
    while (queue.length > 0) {
      // 每批发送前重查开关：运营在 Admin 关掉 analytics:product 后，已入队的事件也立即丢弃。
      const current = currentSettings()
      if (!current || !isCapabilityEnabled('analytics:product')) {
        queue = []
        return
      }
      const batch = queue.splice(0, BATCH_SIZE)
      await sendBatch(current, batch)
    }
  })().finally(() => {
    inFlight = null
  })
  return inFlight
}

const pendingWork = new Set<Promise<unknown>>()

/** 登记还没入队的异步上报（例如先查实扣积分再上报），退出前一起等。 */
export function trackAnalyticsWork(work: Promise<unknown>): void {
  const settled = work.catch(() => {})
  pendingWork.add(settled)
  void settled.finally(() => pendingWork.delete(settled))
}

/**
 * 进程退出前尽量发掉剩下的事件；须在关闭数据库之前调用。窗口 = 查账超时 2 秒 + 一次请求超时 5 秒，
 * 覆盖最坏时延。PostHog 一直不可达时仍会丢事件：分析是尽力而为，不为它拖长退出。
 */
export async function shutdownAnalytics(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = undefined
  const drain = (async () => {
    await Promise.all([...pendingWork])
    await flushAnalytics()
  })().catch(() => {})
  await Promise.race([drain, Bun.sleep(SHUTDOWN_WINDOW_MS)])
}

export function _resetAnalyticsForTesting(options?: {
  env?: Readonly<Record<string, string | undefined>>
  fetch?: FetchLike
}): void {
  if (timer) clearInterval(timer)
  timer = undefined
  queue = []
  inFlight = null
  pendingWork.clear()
  lastWarnAt = 0
  droppedSinceWarn = 0
  settings = options?.env ? readAnalyticsSettings(options.env) : undefined
  fetchImpl = options?.fetch ?? ((input, init) => fetch(input, init))
}

export function _pendingAnalyticsEventsForTesting(): readonly QueuedEvent[] {
  return queue
}

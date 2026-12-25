import { isIPv6 } from 'node:net'
import {
  type AlertMessage,
  DEFAULT_REACHABILITY_SETTINGS,
  EMPTY_REACHABILITY_ALERT_STATE,
  REACHABILITY_THRESHOLDS,
  type ReachabilityAlertDelivery,
  type ReachabilityAlertState,
  type ReachabilitySettings,
  type ReachabilityTarget,
  type ReachabilityTrigger,
  reachabilityScheduleReached,
  reachabilityScheduleSlot,
  redactLogText,
  stepReachabilityAlerts,
} from '@image-playground/shared'
import { and, desc, eq, isNotNull, lt, ne } from 'drizzle-orm'
import { config } from '../config'
import { db, schema } from '../db/client'
import type { AlertSender } from '../ops/alert-sender'
import type { ReachabilityProber } from '../ops/reachability-probe'
import { log } from './logger'

/**
 * 每日网络可达性检查的落库与调度。探测本身在 ops/reachability-probe.ts，判定与告警去重在
 * shared/network-reachability.ts。worker 每天北京时间 10 点后跑一次；运营者也可以在后台手动触发
 * （手动的那次由 BFF 进程在后台跑）。两边靠同一张表的唯一索引互斥：同一时刻最多一条在跑。
 */

const checks = schema.network_reachability_checks
const settingsTable = schema.network_reachability_settings
const SETTINGS_ID = 1
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i
const ERROR_MAX_LENGTH = 300
/** 单次检查的整体时限，短于 RUNNING_STALE_MS，为告警发送与落库留足安全余量。 */
const RUN_TIMEOUT_MS = REACHABILITY_THRESHOLDS.RUNNING_STALE_MS - 60_000
/** 告警发送超时上限；小于租约余量，确保发送期间不会被另一进程按过期回收。 */
const ALERT_SEND_TIMEOUT_MS = 15_000
const LEASE_HEADROOM_MS = 30_000

const manualControllers = new Set<AbortController>()
const manualInFlight = new Set<Promise<unknown>>()

/** BFF 优雅退出时调用：中止所有在途手动检查并等待其把运行中记录收敛为失败。 */
export async function stopManualReachabilityChecks(): Promise<void> {
  for (const controller of manualControllers) controller.abort()
  await Promise.allSettled([...manualInFlight])
}

/** 仅允许公网全球单播 IPv6（2000::/3，排除 2001:db8::/32 文档保留段），拒绝回环、链路本地、ULA 等不可公网探测地址。 */
export function isPublicIpv6(address: string): boolean {
  if (!isIPv6(address)) return false
  // 排除带 IPv4 尾部的混合写法（如 ::ffff:127.0.0.1）与 zone index。
  if (address.includes('.') || address.includes('%')) return false
  const parts = address.split('::')
  if (parts.length > 2) return false
  const head = parts[0] ? parts[0].split(':') : []
  const tail = parts[1] ? parts[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (parts.length === 1 ? head.length !== 8 : missing < 1) return false
  const groups = [...head, ...Array<string>(parts.length === 2 ? missing : 0).fill('0'), ...tail]
  const first = Number.parseInt(groups[0]!, 16)
  const second = Number.parseInt(groups[1]!, 16)
  if (!Number.isFinite(first) || !Number.isFinite(second)) return false
  // Global Unicast: 2000::/3 (0x2000..0x3fff)
  if (first < 0x2000 || first > 0x3fff) return false
  // RFC 3849 Documentation prefix: 2001:db8::/32
  if (first === 0x2001 && second === 0x0db8) return false
  return true
}

export interface ReachabilityDeps {
  prober: ReachabilityProber
  send: AlertSender
  now?: () => number
}

export class ReachabilitySettingsError extends Error {
  readonly name = 'ReachabilitySettingsError'
  constructor(readonly code: string) {
    super(code)
  }
}

function hostnameOf(origin: string): string | null {
  try {
    const { hostname } = new URL(origin)
    return HOSTNAME.test(hostname) && hostname !== 'localhost' ? hostname.toLowerCase() : null
  } catch {
    return null
  }
}

function originsOf(read: () => string[]): string[] {
  try {
    return read()
  } catch {
    // 某个 origin 配置写错时 config 会抛错；巡检少测那一组，不连累别的。
    return []
  }
}

/**
 * 要检查的站点：部署的全部 API 域名（访问 /health）、全部前端域名（访问 /）以及公开素材域名（访问 /_health）。
 * 本机、IP 与写错的地址跳过。
 */
export function reachabilitySiteTargets(): ReachabilityTarget[] {
  const targets = new Map<string, ReachabilityTarget>()
  const apis = originsOf(() => [config.auth.publicOrigin, ...config.auth.publicOrigins])
  for (const origin of apis) {
    const host = hostnameOf(origin)
    if (host) targets.set(host, { kind: 'site', id: host, host, path: '/health' })
  }
  for (const origin of originsOf(() => config.auth.frontendOrigins)) {
    const host = hostnameOf(origin)
    if (host && !targets.has(host)) targets.set(host, { kind: 'site', id: host, host, path: '/' })
  }
  const assetHost = config.publicAssets.baseUrl ? hostnameOf(config.publicAssets.baseUrl) : null
  if (assetHost && !targets.has(assetHost)) {
    targets.set(assetHost, { kind: 'site', id: assetHost, host: assetHost, path: '/_health' })
  }
  return [...targets.values()]
}

/** 观察中的 IPv6 地址：带着一个站点的主机名直连地址，Cloudflare 才会把请求交给那个站点。 */
export function reachabilityTargets(
  settings: ReachabilitySettings,
  sites = reachabilitySiteTargets(),
): ReachabilityTarget[] {
  const via =
    sites.find((site) => site.host === settings.ipv6_host) ??
    (settings.ipv6_host
      ? { kind: 'site' as const, id: settings.ipv6_host, host: settings.ipv6_host, path: '/' }
      : (sites.find((site) => site.path === '/health') ?? sites[0]))
  const ipv6: ReachabilityTarget[] = via
    ? settings.ipv6_addresses.map((address) => ({
        kind: 'ipv6',
        id: address,
        host: via.host,
        path: via.path,
      }))
    : []
  return [...sites, ...ipv6]
}

export async function readReachabilitySettings(): Promise<ReachabilitySettings> {
  const [row] = await db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.id, SETTINGS_ID))
    .limit(1)
  if (!row) return DEFAULT_REACHABILITY_SETTINGS
  return {
    enabled: row.enabled,
    ipv6_addresses: Array.isArray(row.ipv6_addresses) ? row.ipv6_addresses : [],
    ipv6_host: row.ipv6_host,
    updated_at: row.updated_at,
    operator_id: row.operator_id,
  }
}

function normalizeAddresses(addresses: readonly string[]): string[] {
  const normalized = [
    ...new Set(addresses.map((address) => address.trim().toLowerCase()).filter(Boolean)),
  ]
  if (normalized.some((address) => !isPublicIpv6(address))) {
    throw new ReachabilitySettingsError('invalid_ipv6_address')
  }
  if (normalized.length > REACHABILITY_THRESHOLDS.MAX_IPV6_ADDRESSES) {
    throw new ReachabilitySettingsError('too_many_ipv6_addresses')
  }
  return normalized
}

export async function updateReachabilitySettings(input: {
  enabled: boolean
  ipv6Addresses: readonly string[]
  ipv6Host: string | null
  operatorId: string
}): Promise<ReachabilitySettings> {
  const ipv6Addresses = normalizeAddresses(input.ipv6Addresses)
  const ipv6Host = input.ipv6Host?.trim().toLowerCase() || null
  if (ipv6Host && !HOSTNAME.test(ipv6Host)) throw new ReachabilitySettingsError('invalid_host')
  const operatorId = input.operatorId.trim().slice(0, 320) || 'admin'
  const now = Date.now()
  await db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(settingsTable)
      .where(eq(settingsTable.id, SETTINGS_ID))
      .for('update')
    const values = {
      enabled: input.enabled,
      ipv6_addresses: ipv6Addresses,
      ipv6_host: ipv6Host,
      operator_id: operatorId,
      updated_at: now,
    }
    await tx
      .insert(settingsTable)
      .values({ id: SETTINGS_ID, ...values })
      .onConflictDoUpdate({ target: settingsTable.id, set: values })
    await tx.insert(schema.operator_audits).values({
      id: crypto.randomUUID(),
      operator_id: operatorId,
      action: 'ops.reachability.settings',
      target_type: 'ops',
      target_id: 'network-reachability',
      details: {
        before: before
          ? {
              enabled: before.enabled,
              ipv6_addresses: before.ipv6_addresses,
              ipv6_host: before.ipv6_host,
            }
          : null,
        after: { enabled: input.enabled, ipv6_addresses: ipv6Addresses, ipv6_host: ipv6Host },
      },
      created_at: now,
    })
  })
  return readReachabilitySettings()
}

/**
 * 占一条「在跑」的记录；有别的检查在跑、或今天的定时检查已经有了，就返回 null。
 * 跑了太久还没结束的记录先收成失败（进程在中途被换掉了），免得永远占着位置。
 */
async function claimCheck(input: {
  trigger: ReachabilityTrigger
  now: number
  operatorId: string | null
  slot: string | null
}): Promise<string | null> {
  return db.transaction(async (tx) => {
    await tx
      .update(checks)
      .set({
        status: 'failed',
        finished_at: input.now,
        error: '检查中途中断（进程重启或发布）',
        schedule_slot: null,
      })
      .where(
        and(
          eq(checks.status, 'running'),
          lt(checks.started_at, input.now - REACHABILITY_THRESHOLDS.RUNNING_STALE_MS),
        ),
      )
    const [row] = await tx
      .insert(checks)
      .values({
        id: crypto.randomUUID(),
        trigger: input.trigger,
        schedule_slot: input.slot,
        status: 'running',
        started_at: input.now,
        operator_id: input.operatorId,
      })
      .onConflictDoNothing()
      .returning({ id: checks.id })
    return row?.id ?? null
  })
}

async function previousAlertState(excludeId: string): Promise<ReachabilityAlertState | null> {
  const [row] = await db
    .select({ alert_state: checks.alert_state })
    .from(checks)
    .where(
      and(eq(checks.status, 'completed'), isNotNull(checks.alert_state), ne(checks.id, excludeId)),
    )
    .orderBy(desc(checks.started_at))
    .limit(1)
  return row?.alert_state ?? null
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return redactLogText(message).slice(0, ERROR_MAX_LENGTH)
}

/** 面向后台展示与告警的受控失败文案；非预期异常只写日志，不把内部细节落到展示字段。 */
class SafeRunFailure extends Error {
  readonly name = 'SafeRunFailure'
}

async function sendWithTimeout(send: AlertSender, messages: AlertMessage[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      send(messages),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('alert send timed out')), ALERT_SEND_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 跑完一条已占好的检查并落库。保持 running 互斥占位直到告警发送与 alert_state 落库完成。 */
export async function runReachabilityCheck(
  id: string,
  deps: ReachabilityDeps,
  signal?: AbortSignal,
): Promise<'completed' | 'failed'> {
  const now = deps.now ?? Date.now
  const timeoutSignal = AbortSignal.timeout(RUN_TIMEOUT_MS)
  const runSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  try {
    const settings = await readReachabilitySettings()
    const targets = reachabilityTargets(settings)
    if (targets.length === 0) {
      throw new SafeRunFailure('没有可检查的站点：部署没有配置任何公网域名')
    }
    const results = await deps.prober.probe(targets, runSignal)
    // 停机或总时限到达时中途收手：这一次不算数，不拿残缺结果推进告警状态。
    if (signal?.aborted) throw new SafeRunFailure('检查被中止（进程停止）')
    if (timeoutSignal.aborted) throw new SafeRunFailure('检查超时未完成')
    // 全部目标的全部运营商一个探针都没拿到（Globalping 不可用/限流等）算检查失败，好触发自检告警。
    if (results.every((entry) => entry.carriers.every((carrier) => carrier.total === 0))) {
      const sample = results
        .flatMap((entry) => entry.carriers)
        .map((carrier) => carrier.error)
        .find(Boolean)
      throw new SafeRunFailure(
        sample ? `所有运营商均未取到探测结果：${sample}` : '所有运营商均未取到探测结果',
      )
    }
    const [active] = await db
      .select({ status: checks.status, started_at: checks.started_at })
      .from(checks)
      .where(eq(checks.id, id))
      .limit(1)
    if (!active || active.status !== 'running') return 'failed'
    const currentNow = now()
    // 确认租约还剩足够余量，保证告警发送期间（≤15s）不会被其他进程按超时回收，同时保持 running 唯一锁不释放。
    if (
      currentNow - active.started_at >=
      REACHABILITY_THRESHOLDS.RUNNING_STALE_MS - LEASE_HEADROOM_MS
    ) {
      throw new SafeRunFailure('检查超时未完成')
    }
    const prior = await previousAlertState(id)
    const stepped = stepReachabilityAlerts(results, prior, currentNow)
    let delivery: ReachabilityAlertDelivery = 'none'
    let state = stepped.state
    if (stepped.messages.length > 0) {
      try {
        await sendWithTimeout(deps.send, stepped.messages)
        delivery = 'sent'
      } catch (error) {
        // 没送到就不推进状态：下一次检查会把同样的变化再报一遍。
        delivery = 'failed'
        state = prior ?? EMPTY_REACHABILITY_ALERT_STATE
        log.warn(
          { event: 'ops.reachability_alert_failed', err: errorText(error) },
          'network reachability alert was not delivered; it will be retried on the next check',
        )
      }
    }
    const committed = await db
      .update(checks)
      .set({
        status: 'completed',
        finished_at: now(),
        results,
        alerts: stepped.messages,
        alert_delivery: delivery,
        alert_state: state,
      })
      .where(and(eq(checks.id, id), eq(checks.status, 'running')))
      .returning({ id: checks.id })
    return committed.length > 0 ? 'completed' : 'failed'
  } catch (error) {
    const safeMessage = error instanceof SafeRunFailure ? error.message : '检查执行异常'
    log.warn(
      { event: 'ops.reachability_check_failed', check_id: id, err: errorText(error) },
      'network reachability check failed',
    )
    await db
      .update(checks)
      .set({
        status: 'failed',
        finished_at: now(),
        error: safeMessage,
        // 进程停机导致的中断释放当天的定时槽位，重启后的 worker 会补跑这一次。
        ...(signal?.aborted ? { schedule_slot: null } : {}),
      })
      .where(and(eq(checks.id, id), eq(checks.status, 'running')))
      .catch((err) =>
        log.warn(
          { event: 'ops.reachability_check_persist_failed', check_id: id, err: errorText(err) },
          'could not record the failed network reachability check',
        ),
      )
    return 'failed'
  }
}

/** 后台「立即检查」：占好位置后纳入生命周期管理并在后台跑，立即返回 id；已有检查在跑时返回 null。 */
export async function startManualReachabilityCheck(
  operatorId: string,
  deps: ReachabilityDeps,
): Promise<{ id: string } | null> {
  const now = deps.now ?? Date.now
  const id = await claimCheck({
    trigger: 'manual',
    now: now(),
    operatorId: operatorId.trim().slice(0, 320) || 'admin',
    slot: null,
  })
  if (!id) return null
  const controller = new AbortController()
  manualControllers.add(controller)
  const task = runReachabilityCheck(id, deps, controller.signal).finally(() => {
    manualControllers.delete(controller)
    manualInFlight.delete(task)
  })
  manualInFlight.add(task)
  return { id }
}

export type ScheduledReachabilityOutcome = 'not-due' | 'disabled' | 'busy' | 'completed' | 'failed'

/**
 * 给 worker 的维护循环调：到点、开启了、今天还没跑过才跑。从不抛出。
 * 定时检查失败（Globalping 不可用等）发一条告警：巡检自己坏了不能悄无声息。
 */
export async function runScheduledReachabilityCheck(
  deps: ReachabilityDeps,
  signal?: AbortSignal,
): Promise<ScheduledReachabilityOutcome> {
  const now = deps.now ?? Date.now
  try {
    const at = now()
    if (!reachabilityScheduleReached(at)) return 'not-due'
    const settings = await readReachabilitySettings()
    if (!settings.enabled) return 'disabled'
    const slot = reachabilityScheduleSlot(at)
    const [existing] = await db
      .select({ id: checks.id, status: checks.status, started_at: checks.started_at })
      .from(checks)
      .where(eq(checks.schedule_slot, slot))
      .limit(1)
    if (
      existing &&
      (existing.status !== 'running' ||
        at - existing.started_at < REACHABILITY_THRESHOLDS.RUNNING_STALE_MS)
    ) {
      return 'not-due'
    }
    const id = await claimCheck({ trigger: 'schedule', now: at, operatorId: null, slot })
    if (!id) return 'busy'
    const outcome = await runReachabilityCheck(id, deps, signal)
    await db
      .delete(checks)
      .where(lt(checks.started_at, at - REACHABILITY_THRESHOLDS.RETENTION_DAYS * 86_400_000))
    if (outcome === 'failed' && !signal?.aborted) {
      const [row] = await db
        .select({ error: checks.error })
        .from(checks)
        .where(eq(checks.id, id))
        .limit(1)
      const message: AlertMessage = {
        rule: 'reachability',
        kind: 'firing',
        text: `每日网络可达性检查没有完成：${row?.error ?? '未知原因'}`,
      }
      await deps
        .send([message])
        .catch((error) =>
          log.warn(
            { event: 'ops.reachability_alert_failed', err: errorText(error) },
            'could not report the failed network reachability check',
          ),
        )
    }
    return outcome
  } catch (error) {
    log.warn(
      { event: 'ops.reachability_schedule_failed', err: errorText(error) },
      'network reachability schedule step failed',
    )
    return 'failed'
  }
}

import type { NetworkReachabilityCheckRow } from '@image-playground/db'
import {
  DEFAULT_REACHABILITY_SETTINGS,
  nextReachabilitySchedule,
  REACHABILITY_THRESHOLDS,
  type ReachabilityCheck,
  type ReachabilityOverview,
  type ReachabilitySettings,
  type ReachabilityTargetResult,
} from '@image-playground/shared'
import { desc, eq, isNotNull } from 'drizzle-orm'
import { getDbHandle } from './db'

/** 后台页面列出的历史检查条数（约一个月的每日检查加上手动触发的）。 */
const HISTORY_LIMIT = 40

/** 历史记录只留每格的汇总：探针明细只给最新一次，免得一页带上几千条探针。 */
function withoutProbes(
  results: ReachabilityTargetResult[] | null,
): ReachabilityTargetResult[] | null {
  return (
    results?.map((result) => ({
      ...result,
      carriers: result.carriers.map((carrier) => ({ ...carrier, probes: [] })),
    })) ?? null
  )
}

function toCheck(row: NetworkReachabilityCheckRow, includeProbes: boolean): ReachabilityCheck {
  const results = Array.isArray(row.results) ? row.results : null
  return {
    id: row.id,
    trigger: row.trigger,
    status: row.status,
    started_at: row.started_at,
    finished_at: row.finished_at,
    operator_id: row.operator_id,
    error: row.error,
    results: includeProbes ? results : withoutProbes(results),
    alerts: Array.isArray(row.alerts) ? row.alerts : null,
    alert_delivery: row.alert_delivery,
  }
}

export async function readReachabilityOverview(now = Date.now()): Promise<ReachabilityOverview> {
  const { db, schema } = getDbHandle()
  const checks = schema.network_reachability_checks
  const [settingsRows, rows, lastScheduled] = await Promise.all([
    db
      .select()
      .from(schema.network_reachability_settings)
      .where(eq(schema.network_reachability_settings.id, 1))
      .limit(1),
    db.select().from(checks).orderBy(desc(checks.started_at)).limit(HISTORY_LIMIT),
    db
      .select({ slot: checks.schedule_slot })
      .from(checks)
      .where(isNotNull(checks.schedule_slot))
      .orderBy(desc(checks.started_at))
      .limit(1),
  ])
  const row = settingsRows[0]
  const settings: ReachabilitySettings = row
    ? {
        enabled: row.enabled,
        ipv6_addresses: Array.isArray(row.ipv6_addresses) ? row.ipv6_addresses : [],
        ipv6_host: row.ipv6_host,
        updated_at: row.updated_at,
        operator_id: row.operator_id,
      }
    : DEFAULT_REACHABILITY_SETTINGS
  // 进程在中途被换掉的检查会停在 running，超过时限就不再当成在跑（下一次占位时后端会把它收成失败）。
  const running = rows.some(
    (check) =>
      check.status === 'running' &&
      now - check.started_at < REACHABILITY_THRESHOLDS.RUNNING_STALE_MS,
  )
  const latestIndex = rows.findIndex((check) => check.status !== 'running')
  return {
    settings,
    latest: latestIndex >= 0 ? toCheck(rows[latestIndex]!, true) : null,
    history: rows.map((check) => toCheck(check, false)),
    running,
    next_scheduled_at: settings.enabled
      ? nextReachabilitySchedule(now, lastScheduled[0]?.slot ?? null)
      : null,
  }
}

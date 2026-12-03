import {
  type AlertMessage,
  DEFAULT_REACHABILITY_SETTINGS,
  nextReachabilitySchedule,
  REACHABILITY_THRESHOLDS,
  type ReachabilityAlertDelivery,
  type ReachabilityCheck,
  type ReachabilityCheckStatus,
  type ReachabilityOverview,
  type ReachabilitySettings,
  type ReachabilityTargetResult,
  type ReachabilityTrigger,
} from '@image-playground/shared'
import { desc, eq, isNotNull, ne, sql } from 'drizzle-orm'
import { getDbHandle } from './db'

/** 后台页面列出的历史检查条数（约一个月的每日检查加上手动触发的）。 */
const HISTORY_LIMIT = 40

/** 在 PostgreSQL 侧剥离每条历史记录里的探针明细数组，轮询时不再向应用层传输和反序列化数千条历史探针。 */
const resultsWithoutProbesSql = sql<ReachabilityTargetResult[] | null>`
  CASE
    WHEN network_reachability_checks.results IS NULL THEN NULL
    ELSE (
      SELECT COALESCE(
        jsonb_agg(
          jsonb_set(
            target_entry,
            '{carriers}',
            COALESCE(
              (
                SELECT jsonb_agg(
                  jsonb_set(carrier_entry, '{probes}', '[]'::jsonb)
                )
                FROM jsonb_array_elements(target_entry->'carriers') AS carrier_entry
              ),
              '[]'::jsonb
            )
          )
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(network_reachability_checks.results) AS target_entry
    )
  END
`

interface ProjectedCheckRow {
  id: string
  trigger: ReachabilityTrigger
  status: ReachabilityCheckStatus
  started_at: number
  finished_at: number | null
  operator_id: string | null
  error: string | null
  results: ReachabilityTargetResult[] | null
  alerts: AlertMessage[] | null
  alert_delivery: ReachabilityAlertDelivery | null
}

function toCheck(row: ProjectedCheckRow, now: number): ReachabilityCheck {
  // 进程异常退出后尚未被下次巡检回收的过期 running 记录，在展示层直接收敛为失败，避免界面永久卡在「进行中」。
  const staleRunning =
    row.status === 'running' && now - row.started_at >= REACHABILITY_THRESHOLDS.RUNNING_STALE_MS
  return {
    id: row.id,
    trigger: row.trigger,
    status: staleRunning ? 'failed' : row.status,
    started_at: row.started_at,
    finished_at: row.finished_at,
    operator_id: row.operator_id,
    error: staleRunning ? '检查中途中断（进程重启或发布）' : row.error,
    results: Array.isArray(row.results) ? row.results : null,
    alerts: Array.isArray(row.alerts) ? row.alerts : null,
    alert_delivery: row.alert_delivery,
  }
}

export async function readReachabilityOverview(now = Date.now()): Promise<ReachabilityOverview> {
  const { db, schema } = getDbHandle()
  const checks = schema.network_reachability_checks
  const [settingsRows, historyRows, latestRows, lastScheduled] = await Promise.all([
    db
      .select()
      .from(schema.network_reachability_settings)
      .where(eq(schema.network_reachability_settings.id, 1))
      .limit(1),
    db
      .select({
        id: checks.id,
        trigger: checks.trigger,
        status: checks.status,
        started_at: checks.started_at,
        finished_at: checks.finished_at,
        operator_id: checks.operator_id,
        error: checks.error,
        results: resultsWithoutProbesSql,
        alerts: checks.alerts,
        alert_delivery: checks.alert_delivery,
      })
      .from(checks)
      .orderBy(desc(checks.started_at))
      .limit(HISTORY_LIMIT),
    // 只有最新一条已结束的检查需要完整探针明细，单独读 1 行、不读 alert_state。
    db
      .select({
        id: checks.id,
        trigger: checks.trigger,
        status: checks.status,
        started_at: checks.started_at,
        finished_at: checks.finished_at,
        operator_id: checks.operator_id,
        error: checks.error,
        results: checks.results,
        alerts: checks.alerts,
        alert_delivery: checks.alert_delivery,
      })
      .from(checks)
      .where(ne(checks.status, 'running'))
      .orderBy(desc(checks.started_at))
      .limit(1),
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
  const running = historyRows.some(
    (check) =>
      check.status === 'running' &&
      now - check.started_at < REACHABILITY_THRESHOLDS.RUNNING_STALE_MS,
  )
  return {
    settings,
    latest: latestRows[0] ? toCheck(latestRows[0], now) : null,
    history: historyRows.map((entry) => toCheck(entry, now)),
    running,
    next_scheduled_at: settings.enabled
      ? nextReachabilitySchedule(now, lastScheduled[0]?.slot ?? null)
      : null,
  }
}

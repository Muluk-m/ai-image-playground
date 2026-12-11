import { CLIENT_ERROR_RECOVERY_OPERATIONS } from '@image-playground/shared'
import { sql } from 'drizzle-orm'
import type {
  ClientErrorEvent,
  ClientErrorEventsResult,
  ClientErrorGroup,
  ClientErrorKind,
  ClientErrorSource,
  ClientErrorsResult,
  Range,
} from '../../contracts'
import { config } from '../config'
import { getDbHandle } from './db'
import { volumeBucketUnit } from './queries'

const GROUP_LIMIT = 100
const EVENT_LIMIT = 50

type Row = Record<string, unknown>

function since(range: Range) {
  return range === '1d'
    ? sql`NOW() - INTERVAL '1 day'`
    : range === '7d'
      ? sql`NOW() - INTERVAL '7 days'`
      : sql`NOW() - INTERVAL '30 days'`
}

function epochMs(value: unknown): number {
  return value instanceof Date ? value.getTime() : new Date(String(value)).getTime()
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

/** Keep all reports; provenance is a label, not proof that a failure is harmless. */
function classifiedErrors(range: Range) {
  return sql`SELECT e.*,
    CASE
      WHEN url ~* '^https?://(localhost|127\\.[0-9]+\\.[0-9]+\\.[0-9]+|\\[::1\\])(:[0-9]+)?(/|$)' THEN 'local'
      WHEN context->>'diagnostic' = 'true' OR message ~ '(^|_)synthetic(_|$)' THEN 'marked_test'
      WHEN user_agent LIKE '%HeadlessChrome/%' THEN 'automation'
      ELSE 'unclassified'
    END AS source,
    (SELECT GREATEST(MIN(r.received_at), e.received_at)
      FROM client_error_recoveries r
      WHERE r.incident_id = e.context->>'incidentId'
        AND r.operation = e.context->>'operation'
        AND r.operation IN (${sql.join(
          CLIENT_ERROR_RECOVERY_OPERATIONS.map((operation) => sql`${operation}`),
          sql`, `,
        )})
        AND r.device_id = e.device_id
        AND r.user_id IS NOT DISTINCT FROM e.user_id
        AND r.received_at <= NOW()
      HAVING COUNT(*) > 0
    ) AS recovered_at
    FROM client_errors e WHERE e.received_at >= ${since(range)}`
}

/**
 * 1 天按小时、其余按天，空桶补零。窗口与汇总、分组一样从 NOW() 往回滚动：首桶从窗口起点所在的
 * 整点或整天开始，只计窗口内的事件，各桶加起来等于汇总的错误次数。
 */
async function trend(range: Range): Promise<ClientErrorsResult['trend']> {
  const { db } = getDbHandle()
  const unit = range === '1d' ? sql`'hour'` : sql`'day'`
  const step = range === '1d' ? sql`INTERVAL '1 hour'` : sql`INTERVAL '1 day'`
  const rows = (await db.execute(sql`
    WITH buckets AS (
      SELECT GENERATE_SERIES(
        DATE_TRUNC(${unit}, ${since(range)}),
        DATE_TRUNC(${unit}, NOW()),
        ${step}
      ) AS bucket
    )
    SELECT
      EXTRACT(EPOCH FROM b.bucket) * 1000 AS bucket_at,
      COUNT(e.id) FILTER (WHERE e.kind = 'boot') AS boot,
      COUNT(e.id) FILTER (WHERE e.kind <> 'boot') AS runtime
    FROM buckets b
    LEFT JOIN client_errors e
      ON e.received_at >= b.bucket
     AND e.received_at < b.bucket + ${step}
     AND e.received_at >= ${since(range)}
    GROUP BY b.bucket
    ORDER BY b.bucket
  `)) as unknown as Row[]
  return rows.map((row) => ({
    bucket_at: Number(row.bucket_at),
    boot: Number(row.boot),
    runtime: Number(row.runtime),
  }))
}

export async function getClientErrors(range: Range): Promise<ClientErrorsResult> {
  const { db } = getDbHandle()
  const [summaryRows, groupRows, buckets] = await Promise.all([
    db.execute(sql`
      SELECT
        COUNT(*) AS events,
        COUNT(DISTINCT device_id) AS devices,
        COUNT(*) FILTER (WHERE kind = 'boot') AS boot_events,
        COUNT(DISTINCT fingerprint) AS groups
      FROM client_errors
      WHERE received_at >= ${since(range)}
    `),
    db.execute(sql`
      WITH classified AS (${classifiedErrors(range)})
      SELECT g.*, l.kind, l.name, l.message, l.url, l.release
      FROM (
        SELECT
          fingerprint,
          COUNT(*) AS count,
          COUNT(DISTINCT device_id) AS devices,
          COUNT(DISTINCT user_id) AS users,
          COUNT(*) FILTER (WHERE source = 'local') AS local_events,
          COUNT(*) FILTER (WHERE source = 'automation') AS automation_events,
          COUNT(*) FILTER (WHERE source = 'marked_test') AS marked_test_events,
          COUNT(*) FILTER (WHERE source = 'unclassified') AS unclassified_events,
          COUNT(recovered_at) AS recovered,
          MIN(received_at) AS first_seen,
          MAX(received_at) AS last_seen
        FROM classified
        GROUP BY fingerprint
        ORDER BY count DESC, last_seen DESC
        LIMIT ${GROUP_LIMIT}
      ) g
      CROSS JOIN LATERAL (
        SELECT kind, name, message, url, release
        FROM client_errors c
        WHERE c.fingerprint = g.fingerprint
        ORDER BY c.received_at DESC
        LIMIT 1
      ) l
      ORDER BY g.count DESC, g.last_seen DESC
    `),
    trend(range),
  ])
  const summary = (summaryRows as unknown as Row[])[0] ?? {}
  const posthogProjectUrl = config.posthogProjectUrl
  return {
    range,
    bucket_unit: volumeBucketUnit(range),
    ...(posthogProjectUrl ? { posthog_project_url: posthogProjectUrl } : {}),
    summary: {
      events: Number(summary.events ?? 0),
      devices: Number(summary.devices ?? 0),
      boot_events: Number(summary.boot_events ?? 0),
      groups: Number(summary.groups ?? 0),
    },
    trend: buckets,
    groups: (groupRows as unknown as Row[]).map(
      (row): ClientErrorGroup => ({
        sources: {
          local: Number(row.local_events),
          automation: Number(row.automation_events),
          marked_test: Number(row.marked_test_events),
          unclassified: Number(row.unclassified_events),
        },
        recovered: Number(row.recovered),
        fingerprint: String(row.fingerprint),
        kind: row.kind as ClientErrorKind,
        name: text(row.name),
        message: String(row.message),
        count: Number(row.count),
        devices: Number(row.devices),
        users: Number(row.users),
        first_seen: epochMs(row.first_seen),
        last_seen: epochMs(row.last_seen),
        last_url: text(row.url),
        last_release: text(row.release),
      }),
    ),
  }
}

export async function getClientErrorEvents(
  fingerprint: string,
  range: Range,
): Promise<ClientErrorEventsResult> {
  const { db } = getDbHandle()
  const rows = (await db.execute(sql`
    WITH classified AS (${classifiedErrors(range)})
    SELECT id, received_at, kind, name, message, stack, url, release, device_id, user_id,
           user_agent, context, source, recovered_at
    FROM classified
    WHERE fingerprint = ${fingerprint}
    ORDER BY received_at DESC
    LIMIT ${EVENT_LIMIT}
  `)) as unknown as Row[]
  return {
    fingerprint,
    events: rows.map(
      (row): ClientErrorEvent => ({
        source: row.source as ClientErrorSource,
        recovered_at: row.recovered_at == null ? null : epochMs(row.recovered_at),
        id: String(row.id),
        received_at: epochMs(row.received_at),
        kind: row.kind as ClientErrorKind,
        name: text(row.name),
        message: String(row.message),
        stack: text(row.stack),
        url: text(row.url),
        release: text(row.release),
        device_id: text(row.device_id),
        user_id: text(row.user_id),
        user_agent: text(row.user_agent),
        context:
          row.context && typeof row.context === 'object'
            ? (row.context as Record<string, unknown>)
            : null,
      }),
    ),
  }
}

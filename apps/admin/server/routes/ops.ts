import { Elysia, t } from 'elysia'
import { parseHealthIncludePolicy, parseHealthRange, parseOpsRange } from '../../contracts'
import { readHealthMonitor } from '../lib/health'
import { forwardInternalBff } from '../lib/internal-bff'
import { requireAuth } from '../lib/middleware'
import { readReachabilityOverview } from '../lib/network-reachability'
import { buildOpsSnapshot } from '../lib/ops'
import {
  LogQueryError,
  LogsUnavailableError,
  parseLogQuery,
  readLogContext,
  readServerLogs,
  readTaskTraces,
  readTrace,
} from '../lib/server-logs'

/** 没开 OpenObserve 的部署：给页面一个可识别的原因，不当成临时故障。 */
const OBSERVABILITY_OFF = 'observability_off'

export const opsRoutes = new Elysia()
  .use(requireAuth)
  .get('/api/ops', ({ query }) =>
    buildOpsSnapshot(undefined, undefined, parseOpsRange(query.range)),
  )

  .get('/api/ops/reachability', () => readReachabilityOverview())

  // 设置与手动触发都由后端写入：Admin 只有只读库权限。
  .put(
    '/api/ops/reachability/settings',
    ({ admin, body }) =>
      forwardInternalBff({
        method: 'PUT',
        path: '/internal/admin/ops/reachability/settings',
        body,
        operator: admin.operatorId,
      }),
    {
      body: t.Object({
        enabled: t.Boolean(),
        ipv6_addresses: t.Array(t.String({ maxLength: 64 }), { maxItems: 32 }),
        ipv6_host: t.Nullable(t.String({ maxLength: 253 })),
      }),
    },
  )

  .post('/api/ops/reachability/run', ({ admin }) =>
    forwardInternalBff({
      method: 'POST',
      path: '/internal/admin/ops/reachability/run',
      operator: admin.operatorId,
    }),
  )

  .get('/api/ops/health', ({ query }) =>
    readHealthMonitor(parseHealthRange(query.range), parseHealthIncludePolicy(query.includePolicy)),
  )

  .get('/api/ops/logs', async ({ query, status }) => {
    try {
      return await readServerLogs(parseLogQuery(query))
    } catch (error) {
      if (error instanceof LogQueryError) return status(400, { error: error.message })
      if (error instanceof LogsUnavailableError)
        return status(503, { error: error.message, code: OBSERVABILITY_OFF })
      console.error('[ops] server logs read failed', error)
      return status(503, { error: '日志暂时无法读取，请稍后刷新' })
    }
  })

  .get('/api/ops/logs/context', async ({ query, status }) => {
    try {
      return { entries: await readLogContext(query.id ?? '') }
    } catch (error) {
      if (error instanceof LogQueryError) return status(400, { error: error.message })
      if (error instanceof LogsUnavailableError)
        return status(503, { error: error.message, code: OBSERVABILITY_OFF })
      return status(503, { error: '日志上下文暂时无法读取' })
    }
  })

  .get('/api/ops/tasks/:taskId/traces', async ({ params, query, status }) => {
    try {
      return await readTaskTraces(params.taskId, Number(query.from), Number(query.to), {
        trees: query.trees === '1',
      })
    } catch (error) {
      if (error instanceof LogQueryError) return status(400, { error: error.message })
      if (error instanceof LogsUnavailableError)
        return status(503, { error: error.message, code: OBSERVABILITY_OFF })
      console.error('[ops] task traces read failed', error)
      return status(503, { error: '链路暂时无法读取' })
    }
  })

  .get('/api/ops/traces/:traceId', async ({ params, query, status }) => {
    try {
      return await readTrace(params.traceId, query.at === undefined ? undefined : Number(query.at))
    } catch (error) {
      if (error instanceof LogQueryError) return status(400, { error: error.message })
      if (error instanceof LogsUnavailableError)
        return status(503, { error: error.message, code: OBSERVABILITY_OFF })
      console.error('[ops] trace read failed', error)
      return status(503, { error: '链路暂时无法读取' })
    }
  })

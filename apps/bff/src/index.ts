import { QUEUE_TIMEOUTS } from '@image-playground/shared'
import { MODEL_CATALOG } from '@image-playground/shared/model-catalog'
import './bootstrap/agent-runtime'
import { config } from './config'
import { close as closeDb, db, schema } from './db/client'
import { shutdownAnalytics } from './lib/analytics'
import { loadAccountLifecyclePort } from './lib/billing-ports'
import { canvasSyncRooms } from './lib/canvasSyncRooms'
import { isCapabilityEnabled } from './lib/capabilities'
import { initChannels, refreshChannelsIfChanged } from './lib/channels'
import { purgeOldClientErrors } from './lib/client-errors'
import { bffDrain } from './lib/drain'
import { purgeStaleHeartbeats, startHeartbeat } from './lib/heartbeat'
import { startHttpServer } from './lib/httpServer'
import { log } from './lib/logger'
import {
  purgeAbandonedTaskInputs,
  purgeExpiredRecycledProjects,
  purgeOldTasks,
  purgeOrphanedAssetObjects,
} from './lib/maintenance'
import { runMediaRetention } from './lib/mediaRetention'
import { stopManualReachabilityChecks } from './lib/network-reachability'
import {
  refreshOperatorConfig,
  refreshOperatorConfigIfChanged,
} from './lib/operator-config-overrides'
import { startPeriodicSteps } from './lib/periodic'
import {
  purgeDeletingUnreferencedMedia,
  purgeExpiredAttachmentMedia,
  reclaimUnreferencedAssetMedia,
} from './lib/projectMedia'
import { initTelemetry, shutdownTelemetry } from './lib/telemetry'
import { refreshUpstreamKeySources } from './lib/upstream/gpt-direct-admin'
import { logFingerprintMacSourceOnce } from './lib/upstream/gpt-key-config'
import { UPSTREAM_SECRET_REFRESH_MS } from './lib/upstream-secrets'
import { userEventsHub } from './lib/user-events'
import { purgeOldAgentTurnEvents } from './modules/agent'
import { expireStaleStageAuthorizations } from './modules/agent/orchestration'

initTelemetry('bff')
config.assertValid()
log.info(
  {
    event: 'capabilities.resolved',
    file: config.operator.file,
    loaded: config.operator.loaded,
    capabilities: Object.fromEntries(
      Object.entries(config.operator.capabilities).map(([key, value]) => [
        key,
        {
          value,
          source:
            config.operator.capabilitySources[key as keyof typeof config.operator.capabilities],
        },
      ]),
    ),
    quotas: Object.fromEntries(
      Object.entries(config.operator.quotas).map(([key, value]) => [
        key,
        {
          value,
          source: config.operator.quotaSources[key as keyof typeof config.operator.quotas],
        },
      ]),
    ),
  },
  'operator capabilities resolved',
)
const accountsLoginEnabled = isCapabilityEnabled('accounts:login')
const syncEnabled = isCapabilityEnabled('accounts:sync')
const agentEnabled = isCapabilityEnabled('agent:chat')

// 能力目录在导入时按 schema 校验，不合法会在这里之前就抛错，进程起不来。
log.info({ event: 'model_catalog.loaded', count: MODEL_CATALOG.length }, 'model catalog validated')

logFingerprintMacSourceOnce()
await refreshUpstreamKeySources().catch((error) =>
  log.error(
    {
      event: 'upstream_secrets.startup_refresh_failed',
      err: error instanceof Error ? error.message : 'unknown',
    },
    'upstream secret refresh failed',
  ),
)
const channelsResult = initChannels(config.channelsFile ?? undefined)
for (const warning of channelsResult.warnings) {
  log.warn({ event: 'channels.warning' }, warning)
}
log.info(
  { event: 'channels.loaded', count: channelsResult.channels.length },
  channelsResult.channels.length > 0
    ? `loaded ${channelsResult.channels.length} channel(s)`
    : 'no channels loaded; generation is unavailable',
)

// 技能目录读一次就缓存。放在启动而不是第一轮：镜像漏打 `apps/bff/skills` 时，
// loader 只会静默跳过缺席目录，起跑时的这条日志是唯一看得见的信号。
if (agentEnabled) {
  // 动态引入：`skills` 静态依赖 pi，`agent:chat` 关着的部署不该在启动时付那 60-90ms。
  const { ensureAgentSkills } = await import('./lib/agent/skills')
  const skills = await ensureAgentSkills()
  log.info(
    { event: 'agent.skills_ready', image: skills.image.length, video: skills.video.length },
    'agent skills ready',
  )
}

// Importing the app loads optional private routes. Public migrations and
// channel discovery must be ready before that overlay initializes.
const { app, apiMetrics } = await import('./app')

await refreshOperatorConfig().catch((error) =>
  log.error(
    { event: 'operator_config.startup_refresh_failed', error },
    'operator config refresh failed',
  ),
)
// 开机清理在后台跑，不等它：过期任务一多要逐条删对象存储，曾用掉 3 分多钟，
// 新实例迟迟不监听、过不了发布的健康检查。失败只记一条，定时清理会接着清。
const runAccountLifecycleMaintenance = async () => {
  await (await loadAccountLifecyclePort()).runMaintenance(Date.now())
}
const startupMaintenance = [
  { event: 'startup.private_maintenance_failed', run: runAccountLifecycleMaintenance },
  {
    event: 'startup.purge_tasks_failed',
    run: async (signal: AbortSignal) => {
      const removed = await purgeOldTasks(undefined, signal)
      if (removed > 0) log.info({ event: 'startup.purged', count: removed }, 'purged old tasks')
    },
  },
]
const stopMaintenance = startPeriodicSteps(
  QUEUE_TIMEOUTS.PURGE_INTERVAL_MS,
  [
    {
      event: 'periodic.purge_tasks_failed',
      run: async (signal: AbortSignal) => {
        const removed = await purgeOldTasks(undefined, signal)
        if (removed > 0) log.info({ event: 'periodic.purged', count: removed }, 'purged old tasks')
      },
    },
    { event: 'periodic.private_maintenance_failed', run: runAccountLifecycleMaintenance },
    {
      event: 'periodic.purge_client_errors_failed',
      run: async () => {
        const removed = await purgeOldClientErrors()
        if (removed > 0) {
          log.info(
            { event: 'periodic.purged_client_errors', count: removed },
            'purged client errors',
          )
        }
      },
    },
    // worker 的维护循环也清；没有 worker 的部署只有这里清。
    { event: 'periodic.purge_heartbeats_failed', run: () => purgeStaleHeartbeats() },
    ...(syncEnabled
      ? [
          {
            event: 'periodic.purge_attachments_failed',
            run: async () => {
              await purgeExpiredAttachmentMedia()
            },
          },
          {
            event: 'periodic.purge_deleting_media_failed',
            run: async (signal: AbortSignal) => {
              await purgeDeletingUnreferencedMedia(signal)
            },
          },
          {
            event: 'periodic.reclaim_asset_media_failed',
            run: async (signal: AbortSignal) => {
              const reclaimed = await reclaimUnreferencedAssetMedia(Date.now(), undefined, signal)
              if (reclaimed > 0) {
                log.info(
                  { event: 'periodic.reclaimed_asset_media', count: reclaimed },
                  'reclaimed unreferenced synced asset media',
                )
              }
            },
          },
          {
            event: 'periodic.purge_recycled_projects_failed',
            run: async (signal: AbortSignal) => {
              const purged = await purgeExpiredRecycledProjects(Date.now(), signal)
              if (purged > 0) {
                log.info(
                  { event: 'periodic.purged_recycled_projects', count: purged },
                  'purged expired recycled projects',
                )
              }
            },
          },
          {
            // 生成记录保留期与孤儿媒体回收（#440）；`sync:media-cleanup` / `sync:media-retention` 关着的部分只统计（dry-run）。
            event: 'periodic.media_retention_failed',
            run: async (signal: AbortSignal) => {
              await runMediaRetention({ signal })
            },
          },
          {
            event: 'periodic.purge_abandoned_inputs_failed',
            run: async (signal: AbortSignal) => {
              const count = await purgeAbandonedTaskInputs(Date.now(), signal)
              if (count > 0) {
                log.info(
                  { event: 'periodic.purged_abandoned_inputs', count },
                  'purged inputs whose task was never created',
                )
              }
            },
          },
          {
            event: 'periodic.purge_asset_owners_failed',
            run: async () => {
              const orphaned = await purgeOrphanedAssetObjects()
              if (orphaned > 0) {
                log.info(
                  { event: 'periodic.purged_asset_owners', count: orphaned },
                  'purged asset objects',
                )
              }
            },
          },
        ]
      : []),
    ...(agentEnabled
      ? [
          {
            event: 'periodic.expire_stage_authorizations_failed',
            run: async () => {
              const expired = await expireStaleStageAuthorizations()
              if (expired > 0) {
                log.info(
                  { event: 'periodic.expired_stage_authorizations', count: expired },
                  'expired idle stage authorizations',
                )
              }
            },
          },
          {
            event: 'periodic.purge_agent_events_failed',
            run: async () => {
              const expired = await purgeOldAgentTurnEvents()
              if (expired > 0) {
                log.info(
                  { event: 'periodic.purged_agent_events', count: expired },
                  'purged agent events',
                )
              }
            },
          },
        ]
      : []),
  ],
  { initial: startupMaintenance },
)

if (config.corsOrigins === '*') {
  log.warn(
    { event: 'config.cors_wildcard' },
    'CORS_ALLOWED_ORIGINS=* — login and billing are off; any origin can hit BFF. Set an explicit list before enabling accounts:login or billing:credits',
  )
}

const server = startHttpServer(app, { port: config.port })
log.info(
  {
    event: 'listen',
    port: server.port,
    upstream: config.upstream.baseUrl,
    corsOrigins: config.corsOrigins,
    staticDir: config.staticDir,
    accountsLoginEnabled,
  },
  'bff listening',
)

// 运维看板靠心跳判断后端死活与线上版本；写失败只记日志，不影响请求处理。
const stopHeartbeat = startHeartbeat({ service: 'bff' })

// 排队消息与唤醒的兜底：收尾那个实例正在下线或半路没了时由这里接着开轮；worker 写进收件箱的
// 唤醒、等太久先唤醒的那一批也由这里起轮。开机先巡一次。
const stopInboxPickup = agentEnabled
  ? (await import('./lib/agent/inbox-pickup')).startInboxPickup()
  : () => {}

// 重试队列的推进：前一条重试的任务结束时没有请求在场，由这里按先后提交下一条。开机先扫一遍。
const stopRetryPickup = agentEnabled
  ? (await import('./lib/agent/retry')).startRetryQueuePickup()
  : () => {}

// 接口统计：每分钟把已经结束的那几分钟写成行。写失败的那一分钟就丢了，不重试——
// 它只是看板上的一个点，不值得为它把内存攒大。
async function flushApiMinutes(all = false): Promise<void> {
  const rows = apiMetrics.drain(Date.now(), all)
  if (rows.length === 0) return
  try {
    await db.insert(schema.api_minutes).values(rows).onConflictDoNothing()
  } catch (err) {
    log.warn(
      { event: 'ops.api_minutes_failed', err: err instanceof Error ? err.message : String(err) },
      'could not store API statistics',
    )
  }
}
const apiMinutesTimer = setInterval(() => void flushApiMinutes(), 60_000)
const operatorConfigTimer = setInterval(() => {
  void refreshOperatorConfigIfChanged().catch((error) =>
    log.error(
      { event: 'operator_config.periodic_refresh_failed', error },
      'operator config refresh failed',
    ),
  )
}, 10_000)
let upstreamRefreshRunning = false
const upstreamSecretTimer = setInterval(() => {
  if (upstreamRefreshRunning) return
  upstreamRefreshRunning = true
  // 刷新失败只记日志，渠道清单照样重建（否则一次读库失败会让这个定时器每轮都白跑）。
  void refreshUpstreamKeySources()
    .catch((error) =>
      log.error(
        {
          event: 'upstream_secrets.periodic_refresh_failed',
          err: error instanceof Error ? error.message : 'unknown',
        },
        'upstream secret refresh failed',
      ),
    )
    .then(() => refreshChannelsIfChanged(config.channelsFile ?? undefined))
    .catch((error) =>
      log.error(
        {
          event: 'channels.periodic_refresh_failed',
          err: error instanceof Error ? error.message : 'unknown',
        },
        'channels refresh failed',
      ),
    )
    .finally(() => {
      upstreamRefreshRunning = false
    })
}, UPSTREAM_SECRET_REFRESH_MS)

let shuttingDown = false

async function finalize(exitCode = 0): Promise<never> {
  // 先发完分析事件：生成结束事件要先查实扣积分，DB 关了就只能丢掉或缺字段。
  await shutdownAnalytics()
  await closeDb()
  await shutdownTelemetry()
  // pino async transport：log.flush() 同步刷盘，防 process.exit 吞最后几行。
  log.flush()
  process.exit(exitCode)
}

async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  log.info({ event: 'shutdown.start', signal }, 'stopping bff')
  bffDrain.begin()
  stopInboxPickup()
  stopRetryPickup()
  while (!bffDrain.status().safeToStop) await Bun.sleep(250)
  stopHeartbeat()
  clearInterval(apiMinutesTimer)
  clearInterval(operatorConfigTimer)
  clearInterval(upstreamSecretTimer)
  // 开机或定时清理还在跑时先中止它：清理在批次与逐条删对象之间看停机信号收手，等它退出再关库。
  // 单次对象存储调用挂住时不无限等，上限远小于容器 75 秒的停机宽限；
  // 清理本就按崩溃安全写（先删对象再删行，或行删后对象交给桶生命周期），被截断不丢数据。
  await Promise.race([
    Promise.all([stopMaintenance(), stopManualReachabilityChecks()]),
    Bun.sleep(30_000),
  ])

  try {
    // Close idle canvas sockets and user event SSE streams after task drain so HTTP shutdown can finish.
    await Promise.all([canvasSyncRooms.close(), userEventsHub.close()])
    await server.stop()
  } catch (err) {
    log.error(
      { event: 'shutdown.stop_failed', err: err instanceof Error ? err.message : String(err) },
      'server.stop failed',
    )
  }

  await flushApiMinutes(true)
  log.info({ event: 'shutdown.done' }, 'bff stopped')
  await finalize()
}

process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM')
})

process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT')
})

import { QUEUE_TIMEOUTS } from '@image-playground/shared'
import './bootstrap/billing'
import './bootstrap/task-execution'
import './bootstrap/task-lifecycle'
import './bootstrap/task-submission'
import { config } from './config'
import { close as closeDb } from './db/client'
import { recoverAnalysisTasks } from './lib/analysis-tasks'
import { shutdownAnalytics } from './lib/analytics'
import { autoReconcileTasks } from './lib/auto-reconcile'
import { loadAccountLifecyclePort } from './lib/billing-ports'
import { isCapabilityEnabled } from './lib/capabilities'
import { initChannels, refreshChannelsIfChanged } from './lib/channels'
import { purgeStaleHeartbeats, startHeartbeat } from './lib/heartbeat'
import { log } from './lib/logger'
import { purgeOldHostSamples, recoverAbandonedTasks, recoverTasksByIds } from './lib/maintenance'
import { runScheduledReachabilityCheck } from './lib/network-reachability'
import {
  refreshOperatorConfig,
  refreshOperatorConfigIfChanged,
} from './lib/operator-config-overrides'
import { startPeriodicSteps } from './lib/periodic'
import { assertPrivateBffOverlayPresent, loadPrivateBffOverlay } from './lib/private-overlay'
import { startSharedMaintenance } from './lib/shared-maintenance'
import { initTelemetry, shutdownTelemetry } from './lib/telemetry'
import { refreshUpstreamKeySources } from './lib/upstream/gpt-direct-admin'
import { logFingerprintMacSourceOnce } from './lib/upstream/gpt-key-config'
import { UPSTREAM_SECRET_REFRESH_MS } from './lib/upstream-secrets'
import { registerAppAlertScan } from './ops/alert-kick'
import { alertTargetsConfigured, createAlertSenderFromEnv } from './ops/alert-sender'
import { createAppAlerting } from './ops/app-alerts'
import { createGlobalpingProber } from './ops/reachability-probe'
import { AgentBatchLoop } from './workers/agent-batch-loop'
import { abortAllRunningAnalysisTasks, runningAnalysisTaskIds } from './workers/analysis-runner'
import { abortAllRunningTasks, runningTaskIds } from './workers/task-execution'
import { TaskScheduler } from './workers/task-scheduler'
import { startWorkerHealthServer } from './workers/worker-health'

initTelemetry('worker')
config.assertValid()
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

if (isCapabilityEnabled('billing:credits')) {
  assertPrivateBffOverlayPresent(await loadPrivateBffOverlay(), 'billing:credits')
}

// 启动扫一次只覆盖「重启之后」那一瞬间，SIGKILL 随时可能再留下无主行，所以要持续扫。
if (!config.worker.startPaused) {
  await recoverAbandonedTasks()
  await recoverAnalysisTasks()
}
await refreshOperatorConfig().catch((error) =>
  log.error(
    { event: 'operator_config.startup_refresh_failed', error },
    'operator config refresh failed',
  ),
)
const scheduler = new TaskScheduler()
const batchLoop = new AgentBatchLoop()
if (config.worker.startPaused) {
  scheduler.drain()
  batchLoop.drain()
}
scheduler.start()
batchLoop.start()
const activationTimer =
  config.worker.startPaused && config.worker.activationFile
    ? setInterval(() => {
        if (!config.worker.startPaused) {
          scheduler.resume()
          batchLoop.resume()
          clearInterval(activationTimer!)
        }
      }, 1000)
    : undefined
// 活着不等于在干活：把最后一次成功轮询的时间一并写进心跳，看板才分得清两者。
const stopHeartbeat = startHeartbeat({
  service: 'worker',
  detail: () => ({
    last_successful_poll_at: scheduler.lastSuccessfulPollAt(),
    alerts_configured: alertTargetsConfigured(),
  }),
})
// 队列积压、备份断了、后端心跳断了：每次维护循环看一眼，该发就发。没配地址就安静跳过。
const sendOpsAlerts = createAlertSenderFromEnv({
  deployment: process.env.OPS_DEPLOYMENT_NAME?.trim() || 'deployment',
  onPartialFailure: (error) =>
    log.warn({ event: 'ops.alert_target_failed', err: error.message }, 'an alert target failed'),
})
const checkAppAlerts = createAppAlerting({ send: sendOpsAlerts })
registerAppAlertScan(checkAppAlerts)
// 每日网络可达性检查：每 10 分钟看一眼是否到点（北京时间 10 点后、今天还没跑过、后台已开启）。
const reachabilityDeps = { prober: createGlobalpingProber(), send: sendOpsAlerts }
const stopReachabilitySchedule = startPeriodicSteps(10 * 60_000, [
  {
    event: 'ops.reachability_schedule_failed',
    run: async (signal) => {
      await runScheduledReachabilityCheck(reachabilityDeps, signal)
    },
  },
])
let privateMaintenance: Promise<void> | undefined
let operatorConfigRefresh: Promise<unknown> | undefined
const stopOpsMaintenance = startSharedMaintenance({
  job: 'operations-history',
  work: async (transaction) => {
    const now = Date.now()
    await purgeStaleHeartbeats(now, transaction)
    await purgeOldHostSamples(now, transaction)
  },
  onError: (err) => {
    log.warn(
      { event: 'worker.ops_purge_failed', err: err instanceof Error ? err.message : String(err) },
      'operations board table purge failed',
    )
  },
})
const staleScanTimer = setInterval(() => {
  if (!operatorConfigRefresh) {
    operatorConfigRefresh = refreshOperatorConfigIfChanged()
      .catch((error) =>
        log.error(
          { event: 'operator_config.periodic_refresh_failed', error },
          'operator config refresh failed',
        ),
      )
      .finally(() => {
        operatorConfigRefresh = undefined
      })
  }
  if (!scheduler.drainStatus().draining && !privateMaintenance) {
    privateMaintenance = loadAccountLifecyclePort()
      .then((port) => port.runWorkerMaintenance?.(Date.now()))
      .catch((err) =>
        log.warn({ event: 'worker.private_maintenance_failed', err }, 'private maintenance failed'),
      )
      .finally(() => {
        privateMaintenance = undefined
      })
  }
  // 任务恢复和告警扫描仍是 10 秒一次。备份和演练的 ListObjects 在告警里按
  // BACKUP_WATCH_INTERVAL_MS（默认 5 分钟）节流，避免每 10 秒打两次 R2。
  void checkAppAlerts()
  if (!scheduler.drainStatus().draining)
    Promise.all([
      recoverAbandonedTasks(runningTaskIds()),
      recoverAnalysisTasks(),
      autoReconcileTasks(),
    ]).catch((err) => {
      log.error(
        {
          event: 'worker.stale_scan_failed',
          err: err instanceof Error ? err.message : String(err),
        },
        'abandoned in-progress scan failed',
      )
    })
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
const workerHealthServer = startWorkerHealthServer({
  port: config.worker.healthPort,
  drain: () => {
    scheduler.drain()
    batchLoop.drain()
  },
  resume: () => {
    scheduler.resume()
    batchLoop.resume()
  },
  drainStatus: () => {
    const status = scheduler.drainStatus()
    return {
      ...status,
      maintenanceActive: privateMaintenance !== undefined,
      safeToStop: status.safeToStop && batchLoop.isIdle() && privateMaintenance === undefined,
    }
  },
  staleAfterMs: config.worker.healthStaleAfterMs,
  lastSuccessfulPollAt: () => scheduler.lastSuccessfulPollAt(),
})
log.info(
  {
    event: 'worker.started',
    pollIntervalMs: config.worker.pollIntervalMs,
    healthPort: config.worker.healthPort,
    healthStaleAfterMs: config.worker.healthStaleAfterMs,
    openaiConcurrency: config.worker.concurrency.openaiCompat,
    geminiConcurrency: config.worker.concurrency.gemini,
  },
  'task worker started',
)

let shuttingDown = false

async function finalize(exitCode = 0): Promise<never> {
  // 先发完分析事件：生成结束事件要先查实扣积分，DB 关了就只能丢掉或缺字段。
  await shutdownAnalytics()
  await closeDb()
  await shutdownTelemetry()
  log.flush()
  process.exit(exitCode)
}

async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  scheduler.stop()
  batchLoop.stop()
  if (activationTimer) clearInterval(activationTimer)
  stopHeartbeat()
  clearInterval(staleScanTimer)
  clearInterval(upstreamSecretTimer)
  const opsMaintenanceStopped = stopOpsMaintenance()
  const reachabilityStopped = stopReachabilitySchedule()
  await workerHealthServer.stop()
  const drainTimeoutMs = config.worker.drainTimeoutMs
  log.info(
    { event: 'worker.shutdown_start', signal, inflight: scheduler.activeCount(), drainTimeoutMs },
    'stopping task worker',
  )

  let maintenanceTimeout: ReturnType<typeof setTimeout> | undefined
  const [schedulerIdle, batchIdle] = await Promise.all([
    scheduler.waitForIdle(drainTimeoutMs),
    batchLoop.waitForIdle(drainTimeoutMs),
    Promise.race([
      privateMaintenance,
      new Promise<void>((resolve) => {
        maintenanceTimeout = setTimeout(resolve, drainTimeoutMs)
      }),
    ]).finally(() => clearTimeout(maintenanceTimeout)),
    opsMaintenanceStopped,
    reachabilityStopped,
  ])
  let batchSettled = batchIdle
  if (!schedulerIdle || !batchIdle) {
    // id 必须在 abort 之前取：runner settle 之后会把自己从 runningTasks 摘掉。
    const aborted = schedulerIdle ? [] : runningTaskIds()
    const abortedAnalysis = schedulerIdle ? [] : runningAnalysisTaskIds()
    if (!schedulerIdle) {
      abortAllRunningTasks()
      abortAllRunningAnalysisTasks()
    }
    log.warn(
      {
        event: 'worker.shutdown_drain_timeout',
        drainTimeoutMs,
        aborted: aborted.length,
        abortedAnalysis: abortedAnalysis.length,
        batchInFlight: !batchIdle,
      },
      'drain window expired, waiting for inflight shutdown settle',
    )
    const [, batchSettledAfterAbort] = await Promise.all([
      schedulerIdle
        ? Promise.resolve(true)
        : scheduler.waitForIdle(QUEUE_TIMEOUTS.SHUTDOWN_ABORT_SETTLE_MS),
      batchIdle
        ? Promise.resolve(true)
        : batchLoop.waitForIdle(QUEUE_TIMEOUTS.SHUTDOWN_ABORT_SETTLE_MS),
    ])
    batchSettled = batchSettledAfterAbort
    if (aborted.length > 0) await recoverTasksByIds(aborted)
    if (abortedAnalysis.length > 0) await recoverAnalysisTasks(Date.now(), abortedAnalysis)
    if (!batchSettled) {
      log.warn(
        { event: 'worker.shutdown_batch_timeout', drainTimeoutMs },
        'agent batch advancement still active at shutdown; exiting non-zero for stale recovery',
      )
    }
  }

  log.info({ event: 'worker.shutdown_done', batchSettled }, 'task worker stopped')
  await finalize(batchSettled ? 0 : 1)
}

process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => void gracefulShutdown('SIGINT'))

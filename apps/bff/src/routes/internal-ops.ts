import type { ContainerSample, HostSample } from '@image-playground/shared'
import { Elysia, t } from 'elysia'
import {
  type ReachabilityDeps,
  ReachabilitySettingsError,
  startManualReachabilityCheck,
  updateReachabilitySettings,
} from '../lib/network-reachability'
import { readBackups } from '../lib/ops-backups'
import { recordHostSample } from '../lib/ops-host-samples'
import { requireInternalService } from '../lib/user-auth'
import { createAlertSenderFromEnv } from '../ops/alert-sender'
import { createGlobalpingProber } from '../ops/reachability-probe'

/** 采集方的时钟允许的超前量；再往后的读数只可能是坏数据。 */
const CLOCK_SKEW_MS = 5 * 60 * 1000

/** 形状由 schema 管，这里管的是数值说不说得通：负数、零容量、可用量大过总量、来自未来。 */
function isPlausibleHostSample(sample: HostSample): boolean {
  const counts = [
    sample.disk_total_bytes,
    sample.disk_available_bytes,
    sample.mem_total_bytes,
    sample.mem_available_bytes,
  ]
  if (!counts.every((value) => Number.isSafeInteger(value) && value >= 0)) return false
  if (sample.disk_total_bytes === 0 || sample.mem_total_bytes === 0) return false
  if (sample.disk_available_bytes > sample.disk_total_bytes) return false
  if (sample.mem_available_bytes > sample.mem_total_bytes) return false
  const optionalCounts = [sample.swap_total_bytes, sample.swap_free_bytes, sample.cpu_count]
  if (
    !optionalCounts.every((value) => value == null || (Number.isSafeInteger(value) && value >= 0))
  )
    return false
  const ratio = sample.cpu_busy_ratio
  if (ratio != null && !(ratio >= 0 && ratio <= 1)) return false
  const loads = [sample.load_1, sample.load_5, sample.load_15]
  if (!loads.every((value) => value == null || (Number.isFinite(value) && value >= 0))) return false
  if (
    sample.booted_at != null &&
    !(Number.isSafeInteger(sample.booted_at) && sample.booted_at <= sample.sampled_at)
  )
    return false
  if (!(sample.containers ?? []).every(isPlausibleContainer)) return false
  return Number.isSafeInteger(sample.sampled_at) && sample.sampled_at <= Date.now() + CLOCK_SKEW_MS
}

function isPlausibleContainer(container: ContainerSample): boolean {
  if (!/^[0-9a-f]{64}$/.test(container.container_id)) return false
  if (!(Number.isSafeInteger(container.mem_bytes) && container.mem_bytes >= 0)) return false
  if (!(Number.isSafeInteger(container.oom_kills) && container.oom_kills >= 0)) return false
  const limit = container.mem_limit_bytes
  if (limit != null && !(Number.isSafeInteger(limit) && limit > 0)) return false
  const cores = container.cpu_cores
  return cores == null || (Number.isFinite(cores) && cores >= 0)
}

let reachabilityDeps: ReachabilityDeps | undefined
/** 后台手动触发的检查在 BFF 进程里跑，告警出口与 worker 用同一套部署配置。 */
function manualReachabilityDeps(): ReachabilityDeps {
  reachabilityDeps ??= {
    prober: createGlobalpingProber(),
    send: createAlertSenderFromEnv({
      deployment: process.env.OPS_DEPLOYMENT_NAME?.trim() || 'deployment',
    }),
  }
  return reachabilityDeps
}

/** 测试注入：换掉探测与告警出口；传 undefined 恢复默认。 */
export function setManualReachabilityDepsForTesting(deps: ReachabilityDeps | undefined): void {
  reachabilityDeps = deps
}

function operatorOf(request: Request): string {
  return request.headers.get('x-admin-operator')?.trim() || 'admin'
}

/** 一台机器上的容器数有限；再多只可能是坏数据或被人拿来灌库。 */
const MAX_CONTAINERS_PER_SAMPLE = 200

/** 运维看板要的、只有后端够得着的现状。读的部分经后台代理给运营者，写的部分只收采集容器的读数；都由内部令牌保护。 */
export const internalOpsRoutes = new Elysia({ prefix: '/internal/admin/ops' })
  .use(requireInternalService)
  .get('/backups', () => readBackups())
  .post(
    '/host-samples',
    async ({ body, status }) => {
      if (!isPlausibleHostSample(body)) return status(400, { error: 'invalid_host_sample' })
      await recordHostSample(body)
      return status(204)
    },
    {
      body: t.Object({
        sampled_at: t.Number(),
        disk_total_bytes: t.Number(),
        disk_available_bytes: t.Number(),
        mem_total_bytes: t.Number(),
        mem_available_bytes: t.Number(),
        cpu_count: t.Optional(t.Nullable(t.Number())),
        cpu_busy_ratio: t.Optional(t.Nullable(t.Number())),
        load_1: t.Optional(t.Nullable(t.Number())),
        load_5: t.Optional(t.Nullable(t.Number())),
        load_15: t.Optional(t.Nullable(t.Number())),
        swap_total_bytes: t.Optional(t.Nullable(t.Number())),
        swap_free_bytes: t.Optional(t.Nullable(t.Number())),
        booted_at: t.Optional(t.Nullable(t.Number())),
        containers: t.Optional(
          t.Array(
            t.Object({
              container_id: t.String(),
              name: t.Nullable(t.String({ maxLength: 200 })),
              mem_bytes: t.Number(),
              mem_limit_bytes: t.Nullable(t.Number()),
              cpu_cores: t.Nullable(t.Number()),
              oom_kills: t.Number(),
            }),
            { maxItems: MAX_CONTAINERS_PER_SAMPLE },
          ),
        ),
      }),
    },
  )
  .put(
    '/reachability/settings',
    async ({ body, request, status }) => {
      try {
        return await updateReachabilitySettings({
          enabled: body.enabled,
          ipv6Addresses: body.ipv6_addresses,
          ipv6Host: body.ipv6_host,
          operatorId: operatorOf(request),
        })
      } catch (error) {
        if (error instanceof ReachabilitySettingsError) return status(400, { error: error.code })
        throw error
      }
    },
    {
      body: t.Object({
        enabled: t.Boolean(),
        ipv6_addresses: t.Array(t.String({ maxLength: 64 }), { maxItems: 32 }),
        ipv6_host: t.Nullable(t.String({ maxLength: 253 })),
      }),
    },
  )
  .post('/reachability/run', async ({ request, status }) => {
    const started = await startManualReachabilityCheck(
      operatorOf(request),
      manualReachabilityDeps(),
    )
    return started ? status(202, started) : status(409, { error: 'reachability_check_running' })
  })

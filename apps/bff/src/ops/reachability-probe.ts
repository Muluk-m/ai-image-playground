import {
  REACHABILITY_CARRIER_LOCATIONS,
  type ReachabilityCarrier,
  type ReachabilityCarrierResult,
  type ReachabilityProbe,
  type ReachabilityTarget,
  type ReachabilityTargetResult,
  reachabilityVerdict,
} from '@image-playground/shared'

/**
 * 用 Globalping（https://globalping.io，公开的分布式探针网络）从国内三家运营商访问目标。
 * 只发 HEAD 请求，拿到任何 HTTP 响应就算网络可达；连接被重置、超时算不可达。
 *
 * 同一家运营商同类型（站点 / IPv6）的第一个目标选出探针后，其余目标按受控并发复用那批探针：
 * 既保证对比口径一致，也避免多目标串行拉长整次检查耗时。
 */

const API = 'https://api.globalping.io/v1/measurements'
const REQUEST_TIMEOUT_MS = 15_000
const POLL_INTERVAL_MS = 1_000
/** 单次测量的总时限：探针侧 HTTP 超时是 15 秒，留出排队与回传的余量。 */
const MEASUREMENT_DEADLINE_MS = 60_000
/** 同一家运营商内复用探针后的最大并发目标数。 */
const TARGET_CONCURRENCY = 3

export class GlobalpingError extends Error {
  readonly name = 'GlobalpingError'
  constructor(readonly safeReason: string) {
    super(safeReason)
  }
}

export interface ReachabilityProbeOptions {
  fetchImpl?: typeof fetch
  /** 可选的 Globalping 令牌：匿名额度是每小时 250 次探测，一次检查用不到一半。 */
  token?: string
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

interface GlobalpingResult {
  probe?: { city?: string; asn?: number; network?: string }
  result?: {
    status?: string
    statusCode?: number | null
    resolvedAddress?: string | null
    rawOutput?: string | null
    timings?: { total?: number | null } | null
  }
}

interface GlobalpingMeasurement {
  id?: string
  status?: string
  results?: GlobalpingResult[]
}

/** 将探针原始输出归类为有限的安全原因文案，不把上游原始输出或内部细节写入库、告警或后台页面。 */
export function classifyProbeError(
  rawOutput: string | null | undefined,
  status: string | undefined,
): string {
  const text = `${rawOutput ?? ''} ${status ?? ''}`
  if (/econnreset|connection.*reset|socket hang up/i.test(text)) return '连接被重置 (ECONNRESET)'
  if (/tls|ssl|cert|handshake/i.test(text)) {
    if (/timed?\s*out|etimedout/i.test(text)) return 'TLS 握手超时'
    return 'TLS 握手失败'
  }
  if (/timed?\s*out|etimedout/i.test(text)) return '连接超时'
  if (/econnrefused/i.test(text)) return '连接被拒绝 (ECONNREFUSED)'
  if (/enotfound|eai_again|enodata|nxdomain|dns/i.test(text)) return 'DNS 解析失败'
  if (/ehostunreach|enetunreach|unreachable/i.test(text)) return '网络不可达'
  if (/private ip/i.test(text)) return '探针解析到内网地址'
  return '连接失败'
}

function classifyHttpFailure(status: number): string {
  if (status === 429) return '探测服务限流 (HTTP 429)'
  if (status === 422) return '当前运营商暂无可用探针'
  if (status >= 500) return `探测服务异常 (HTTP ${status})`
  return `探测请求被拒绝 (HTTP ${status})`
}

function safeCarrierError(error: unknown): string {
  if (error instanceof GlobalpingError) return error.safeReason
  return '探测服务请求失败'
}

export function probeFromGlobalping(entry: GlobalpingResult): ReachabilityProbe {
  const result = entry.result ?? {}
  const statusCode = typeof result.statusCode === 'number' ? result.statusCode : null
  const total = result.timings?.total
  return {
    city: entry.probe?.city?.slice(0, 64) ?? '',
    asn: typeof entry.probe?.asn === 'number' ? entry.probe.asn : null,
    network: entry.probe?.network?.slice(0, 96) ?? '',
    reachable: statusCode !== null,
    status_code: statusCode,
    address: result.resolvedAddress ?? null,
    total_ms: typeof total === 'number' && Number.isFinite(total) ? Math.round(total) : null,
    error: statusCode === null ? classifyProbeError(result.rawOutput, result.status) : null,
  }
}

function carrierResult(
  carrier: ReachabilityCarrier,
  probes: ReachabilityProbe[],
  error: string | null,
): ReachabilityCarrierResult {
  const reachable = probes.filter((probe) => probe.reachable).length
  return {
    carrier,
    reachable,
    total: probes.length,
    verdict: error ? 'unknown' : reachabilityVerdict(reachable, probes.length),
    error,
    probes,
  }
}

function measurementBody(target: ReachabilityTarget, locations: unknown) {
  const request: Record<string, string> = { method: 'HEAD', path: target.path }
  // 目标是 IPv6 字面量时必须带 Host（SNI），且不能传 measurementOptions.ipVersion：
  // Globalping 校验器拒绝非域名目标设置 ipVersion（400），并自动按 IPv6 目标路由至支持 IPv6 的探针。
  if (target.kind === 'ipv6') request.host = target.host
  return {
    type: 'http',
    target: target.kind === 'ipv6' ? target.id : target.host,
    locations,
    measurementOptions: { protocol: 'HTTPS', request },
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      await worker(items[index]!)
    }
  })
  await Promise.all(workers)
}

export function createGlobalpingProber(options: ReachabilityProbeOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
  }

  async function request(url: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS)]
    if (signal) signals.push(signal)
    let response: Response
    try {
      response = await fetchImpl(url, { ...init, headers, signal: AbortSignal.any(signals) })
    } catch {
      if (signal?.aborted) throw new GlobalpingError('检查已中止')
      throw new GlobalpingError('探测服务网络超时或不可达')
    }
    const body = (await response.json().catch(() => null)) as unknown
    if (!response.ok) throw new GlobalpingError(classifyHttpFailure(response.status))
    return body
  }

  /** 发起一次测量并等到结束。locations 可以是选点数组，也可以是之前一次测量的 id（复用那批探针）。 */
  async function measure(
    target: ReachabilityTarget,
    locations: unknown,
    signal?: AbortSignal,
  ): Promise<{ id: string; probes: ReachabilityProbe[] }> {
    const created = (await request(
      API,
      { method: 'POST', body: JSON.stringify(measurementBody(target, locations)) },
      signal,
    )) as GlobalpingMeasurement | null
    const id = created?.id
    if (!id) throw new GlobalpingError('探测服务未返回测量编号')
    const deadline = now() + MEASUREMENT_DEADLINE_MS
    for (;;) {
      await sleep(POLL_INTERVAL_MS)
      if (signal?.aborted) throw new GlobalpingError('检查已中止')
      const measurement = (await request(
        `${API}/${encodeURIComponent(id)}`,
        { method: 'GET' },
        signal,
      )) as GlobalpingMeasurement | null
      if (!measurement || typeof measurement !== 'object') {
        throw new GlobalpingError('探测服务返回格式异常')
      }
      if (measurement.status === 'finished') {
        if (!Array.isArray(measurement.results)) {
          throw new GlobalpingError('探测服务返回格式异常')
        }
        // 探针自身断线（offline）或未完成（in-progress）不代表目标不可达，剔除出样本。
        const valid = measurement.results.filter(
          (entry) => entry.result?.status !== 'offline' && entry.result?.status !== 'in-progress',
        )
        return { id, probes: valid.map(probeFromGlobalping) }
      }
      if (measurement.status !== 'in-progress') {
        throw new GlobalpingError('探测服务测量失败')
      }
      if (now() >= deadline) throw new GlobalpingError('单次探测等待超时')
    }
  }

  /**
   * 按类型（站点 / IPv6）分别用首个目标选出探针，随后并发复用该批探针测完同类型其余目标，
   * 避免多目标串行拖超时限。
   */
  async function probeCarrierKind(
    carrier: ReachabilityCarrier,
    indexed: ReadonlyArray<{ index: number; target: ReachabilityTarget }>,
    output: ReachabilityCarrierResult[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (indexed.length === 0) return
    let reuse: string | undefined
    let startAt = 0
    // 直到找到一个拿得到探针的目标为止，建立该类型的探针复用 id。
    for (; startAt < indexed.length; startAt += 1) {
      const item = indexed[startAt]!
      if (signal?.aborted) {
        output[item.index] = carrierResult(carrier, [], '检查已中止')
        continue
      }
      try {
        const { id, probes } = await measure(
          item.target,
          REACHABILITY_CARRIER_LOCATIONS[carrier],
          signal,
        )
        output[item.index] = carrierResult(carrier, probes, null)
        if (probes.length > 0) {
          reuse = id
          startAt += 1
          break
        }
      } catch (error) {
        output[item.index] = carrierResult(carrier, [], safeCarrierError(error))
      }
    }
    const rest = indexed.slice(startAt)
    await runWithConcurrency(rest, TARGET_CONCURRENCY, async (item) => {
      if (signal?.aborted) {
        output[item.index] = carrierResult(carrier, [], '检查已中止')
        return
      }
      try {
        const { probes } = await measure(
          item.target,
          reuse ?? REACHABILITY_CARRIER_LOCATIONS[carrier],
          signal,
        )
        output[item.index] = carrierResult(carrier, probes, null)
      } catch (error) {
        output[item.index] = carrierResult(carrier, [], safeCarrierError(error))
      }
    })
  }

  async function probeCarrier(
    carrier: ReachabilityCarrier,
    targets: readonly ReachabilityTarget[],
    signal?: AbortSignal,
  ): Promise<ReachabilityCarrierResult[]> {
    const output = new Array<ReachabilityCarrierResult>(targets.length)
    const indexed = targets.map((target, index) => ({ index, target }))
    const sites = indexed.filter((item) => item.target.kind === 'site')
    const ipv6s = indexed.filter((item) => item.target.kind === 'ipv6')
    await Promise.all([
      probeCarrierKind(carrier, sites, output, signal),
      probeCarrierKind(carrier, ipv6s, output, signal),
    ])
    return output
  }

  return {
    /** 三家运营商并行，每家内站点与 IPv6 各自选定探针后受控并发执行。 */
    async probe(
      targets: readonly ReachabilityTarget[],
      signal?: AbortSignal,
    ): Promise<ReachabilityTargetResult[]> {
      const carriers = Object.keys(REACHABILITY_CARRIER_LOCATIONS) as ReachabilityCarrier[]
      const perCarrier = await Promise.all(
        carriers.map((carrier) => probeCarrier(carrier, targets, signal)),
      )
      return targets.map((target, index) => ({
        target,
        carriers: perCarrier.map((results) => results[index]!),
      }))
    },
  }
}

export type ReachabilityProber = ReturnType<typeof createGlobalpingProber>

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
 * 同一家运营商的各个目标复用第一次测量选中的那批探针：这样站点与 IPv6 地址的结果出自同一批节点，可以直接对比。
 */

const API = 'https://api.globalping.io/v1/measurements'
const REQUEST_TIMEOUT_MS = 15_000
const POLL_INTERVAL_MS = 1_000
/** 单次测量的总时限：探针侧 HTTP 超时是 15 秒，留出排队与回传的余量。 */
const MEASUREMENT_DEADLINE_MS = 60_000
const ERROR_MAX_LENGTH = 160

export class GlobalpingError extends Error {
  readonly name = 'GlobalpingError'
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

function firstLine(text: string | null | undefined): string | null {
  const line = text?.trim().split('\n')[0]?.trim()
  return line ? line.slice(0, ERROR_MAX_LENGTH) : null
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
    error: statusCode === null ? (firstLine(result.rawOutput) ?? result.status ?? 'unknown') : null,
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
  // 目标是 IP 时要显式带上主机名，Cloudflare 才知道该把请求交给哪个站点。
  if (target.kind === 'ipv6') request.host = target.host
  return {
    type: 'http',
    target: target.kind === 'ipv6' ? target.id : target.host,
    locations,
    measurementOptions: { protocol: 'HTTPS', request },
  }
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
    } catch (error) {
      throw new GlobalpingError(
        `globalping request failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const body = (await response.json().catch(() => null)) as {
      error?: { message?: string }
    } | null
    if (!response.ok) {
      const message = body?.error?.message ? `: ${body.error.message}` : ''
      throw new GlobalpingError(`globalping answered ${response.status}${message}`.slice(0, 300))
    }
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
    if (!id) throw new GlobalpingError('globalping returned no measurement id')
    const deadline = now() + MEASUREMENT_DEADLINE_MS
    for (;;) {
      await sleep(POLL_INTERVAL_MS)
      if (signal?.aborted) throw new GlobalpingError('aborted')
      const measurement = (await request(
        `${API}/${encodeURIComponent(id)}`,
        { method: 'GET' },
        signal,
      )) as GlobalpingMeasurement | null
      if (!measurement || typeof measurement !== 'object') {
        throw new GlobalpingError('globalping returned an unreadable measurement')
      }
      if (measurement.status !== 'in-progress') {
        // 探针自身断线（offline）或未完成（in-progress）不代表目标不可达，剔除出样本。
        const valid = (measurement.results ?? []).filter(
          (entry) => entry.result?.status !== 'offline' && entry.result?.status !== 'in-progress',
        )
        return { id, probes: valid.map(probeFromGlobalping) }
      }
      if (now() >= deadline) throw new GlobalpingError('globalping measurement timed out')
    }
  }

  /** 依次测完同一家运营商的全部目标。站点与 IPv6 分开复用探针：IPv4-only 的探针测不了 IPv6 地址。 */
  async function probeCarrier(
    carrier: ReachabilityCarrier,
    targets: readonly ReachabilityTarget[],
    signal?: AbortSignal,
  ): Promise<ReachabilityCarrierResult[]> {
    const reuse: Partial<Record<ReachabilityTarget['kind'], string>> = {}
    const results: ReachabilityCarrierResult[] = []
    for (const target of targets) {
      if (signal?.aborted) {
        results.push(carrierResult(carrier, [], 'aborted'))
        continue
      }
      try {
        const { id, probes } = await measure(
          target,
          reuse[target.kind] ?? REACHABILITY_CARRIER_LOCATIONS[carrier],
          signal,
        )
        if (!reuse[target.kind] && probes.length > 0) reuse[target.kind] = id
        results.push(carrierResult(carrier, probes, null))
      } catch (error) {
        results.push(
          carrierResult(carrier, [], error instanceof Error ? error.message : String(error)),
        )
      }
    }
    return results
  }

  return {
    /** 三家运营商并行，各自内部按目标依次测。 */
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

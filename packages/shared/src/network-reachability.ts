import type { AlertMessage } from './ops-alerts'

/**
 * 国内网络可达性巡检（每日一次）。从国内三家运营商的 Globalping 探针分别访问：
 * - 站点：部署对外的前端与 API 域名，按探针自己的解析走，等于用户真实的访问路径；
 * - 观察中的 IPv6 地址：Cloudflare 分给区域、但因运营商封锁而关掉的 IPv6 地址，用来判断何时能重新开启。
 *
 * 这里只放类型与纯函数（判定、告警去重），不碰网络与数据库，便于完整地测。
 */

export const REACHABILITY_CARRIERS = ['telecom', 'unicom', 'mobile'] as const
export type ReachabilityCarrier = (typeof REACHABILITY_CARRIERS)[number]

export const REACHABILITY_CARRIER_LABEL: Record<ReachabilityCarrier, string> = {
  telecom: '电信',
  unicom: '联通',
  mobile: '移动',
}

/**
 * 每家运营商的选点：骨干网加几个省网 ASN，且限定在中国大陆（country: 'CN'），避免选到运营商境外节点。
 * 某个 ASN 此刻没有空闲探针时由其余的补，Globalping 只在一个都选不到时才报错。
 */
export const REACHABILITY_CARRIER_LOCATIONS: Record<
  ReachabilityCarrier,
  ReadonlyArray<{ country: 'CN'; asn: number; limit: number }>
> = {
  telecom: [
    { country: 'CN', asn: 4134, limit: 3 },
    { country: 'CN', asn: 4812, limit: 1 },
    { country: 'CN', asn: 4809, limit: 1 },
  ],
  unicom: [
    { country: 'CN', asn: 4837, limit: 3 },
    { country: 'CN', asn: 4808, limit: 1 },
    { country: 'CN', asn: 17621, limit: 1 },
  ],
  mobile: [
    { country: 'CN', asn: 9808, limit: 2 },
    { country: 'CN', asn: 56040, limit: 1 },
    { country: 'CN', asn: 56041, limit: 1 },
    { country: 'CN', asn: 56045, limit: 1 },
    { country: 'CN', asn: 56046, limit: 1 },
    { country: 'CN', asn: 24445, limit: 1 },
  ],
}

export const REACHABILITY_THRESHOLDS = {
  /** 可达探针占比不低于它算可达。 */
  OK_RATIO: 0.8,
  /** 可达探针占比低于它算不可达；两条线之间是部分可达，不触发也不算恢复。 */
  DOWN_RATIO: 0.5,
  /** 少于这么多个探针给出结果时不下结论。 */
  MIN_PROBES: 2,
  /** 站点一直不可达时多久再提醒一次：比一天略短，好让每天的定时检查都能提醒到。 */
  REMIND_AFTER_MS: 20 * 60 * 60 * 1000,
  /** 定时检查在北京时间每天这个整点之后跑。 */
  SCHEDULE_HOUR_CST: 10,
  /** 跑了这么久还没结束的检查视为进程中断，可以重新开始。 */
  RUNNING_STALE_MS: 15 * 60 * 1000,
  /** 检查记录保留天数。 */
  RETENTION_DAYS: 90,
  /** 观察的 IPv6 地址上限：每个地址 × 每家运营商 × 每个探针都算 Globalping 的额度。 */
  MAX_IPV6_ADDRESSES: 8,
} as const

export type ReachabilityTargetKind = 'site' | 'ipv6'

export interface ReachabilityTarget {
  kind: ReachabilityTargetKind
  /** 站点是域名，IPv6 是地址本身。 */
  id: string
  /** 请求里的主机名（Host 与 TLS SNI）。 */
  host: string
  path: string
}

export interface ReachabilityProbe {
  city: string
  asn: number | null
  network: string
  /** 拿到了任何 HTTP 响应。状态码是应用层的事，这里只看网络通不通。 */
  reachable: boolean
  status_code: number | null
  address: string | null
  total_ms: number | null
  /** 不可达时的原因，例如 `read ECONNRESET`。 */
  error: string | null
}

/** ok 可达；partial 部分可达；down 不可达；unknown 探针太少或这次没测成。 */
export type ReachabilityVerdict = 'ok' | 'partial' | 'down' | 'unknown'

export interface ReachabilityCarrierResult {
  carrier: ReachabilityCarrier
  reachable: number
  total: number
  verdict: ReachabilityVerdict
  /** 整次测量失败（Globalping 报错、没有探针）；有它时 probes 为空。 */
  error: string | null
  probes: ReachabilityProbe[]
}

export interface ReachabilityTargetResult {
  target: ReachabilityTarget
  carriers: ReachabilityCarrierResult[]
}

export type ReachabilityTrigger = 'schedule' | 'manual'
export type ReachabilityCheckStatus = 'running' | 'completed' | 'failed'
/** 告警送达情况：none 这次没有要发的。 */
export type ReachabilityAlertDelivery = 'sent' | 'failed' | 'none'

export interface ReachabilitySettings {
  enabled: boolean
  ipv6_addresses: string[]
  /** 访问观察中 IPv6 地址时用的主机名；空着就用第一个站点。 */
  ipv6_host: string | null
  updated_at: number | null
  operator_id: string | null
}

export const DEFAULT_REACHABILITY_SETTINGS: ReachabilitySettings = {
  enabled: false,
  ipv6_addresses: [],
  ipv6_host: null,
  updated_at: null,
  operator_id: null,
}

export interface ReachabilityCheck {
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

/** 后台页面一次取到的全部内容。历史记录只带汇总，不带探针明细。 */
export interface ReachabilityOverview {
  settings: ReachabilitySettings
  latest: ReachabilityCheck | null
  history: ReachabilityCheck[]
  running: boolean
  /** 下一次定时检查最早在什么时候；没开启时为 null。 */
  next_scheduled_at: number | null
}

export function reachabilityVerdict(reachable: number, total: number): ReachabilityVerdict {
  if (total < REACHABILITY_THRESHOLDS.MIN_PROBES) return 'unknown'
  const ratio = reachable / total
  if (ratio >= REACHABILITY_THRESHOLDS.OK_RATIO) return 'ok'
  if (ratio < REACHABILITY_THRESHOLDS.DOWN_RATIO) return 'down'
  return 'partial'
}

const CST_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/** 北京时间的日期 `YYYY-MM-DD`，定时检查按它去重：一天只跑一次。 */
export function reachabilityScheduleSlot(now: number): string {
  return new Date(now + CST_OFFSET_MS).toISOString().slice(0, 10)
}

/** 当天的定时点（北京时间 SCHEDULE_HOUR_CST 点）的时间戳。 */
function scheduleTimeOn(now: number): number {
  const cstMidnight = Math.floor((now + CST_OFFSET_MS) / DAY_MS) * DAY_MS - CST_OFFSET_MS
  return cstMidnight + REACHABILITY_THRESHOLDS.SCHEDULE_HOUR_CST * 60 * 60 * 1000
}

/** 现在是否已过当天的定时点。 */
export function reachabilityScheduleReached(now: number): boolean {
  return now >= scheduleTimeOn(now)
}

/** 下一次定时检查的时间：今天的定时点还没到就是今天，跑过了就是明天。 */
export function nextReachabilitySchedule(now: number, lastScheduledSlot: string | null): number {
  const today = scheduleTimeOn(now)
  if (now < today) return today
  return lastScheduledSlot === reachabilityScheduleSlot(now) ? today + DAY_MS : now
}

export interface ReachabilitySiteAlert {
  firing: boolean
  since: number
  last_sent_at: number | null
}

/** 上一次检查留下的告警状态，随检查记录存库，进程重启不丢、不重发。 */
export interface ReachabilityAlertState {
  /** 键 `域名|运营商`。只记在报的。 */
  sites: Record<string, ReachabilitySiteAlert>
  /** 键 `地址|运营商`。 */
  ipv6: Record<string, 'reachable' | 'blocked'>
}

export const EMPTY_REACHABILITY_ALERT_STATE: ReachabilityAlertState = { sites: {}, ipv6: {} }

function line(target: ReachabilityTarget, result: ReachabilityCarrierResult): string {
  return `· ${REACHABILITY_CARRIER_LABEL[result.carrier]} · ${target.id}：${result.reachable}/${result.total} 个节点可达`
}

function failureSample(result: ReachabilityCarrierResult): string {
  const errors = [
    ...new Set(result.probes.filter((p) => !p.reachable && p.error).map((p) => p.error)),
  ]
  return errors.length > 0 ? `（${errors.slice(0, 2).join('；')}）` : ''
}

/**
 * 输入这一次的结果和上一次留下的状态，输出要发的消息与新状态。
 * - 站点：不可达时报，恢复可达时发已恢复；一直不可达每 REMIND_AFTER_MS 提醒一次。部分可达不触发、不恢复。
 * - IPv6：只在可达与被封之间切换时发；第一次看到就被封不发（关掉 IPv6 时已经知道）。
 * - 没测成（unknown）的那一格原样保留上次的状态。
 */
export function stepReachabilityAlerts(
  results: readonly ReachabilityTargetResult[],
  previous: ReachabilityAlertState | null,
  now: number,
): { messages: AlertMessage[]; state: ReachabilityAlertState } {
  const prior = previous ?? EMPTY_REACHABILITY_ALERT_STATE
  const sites: Record<string, ReachabilitySiteAlert> = {}
  const ipv6: Record<string, 'reachable' | 'blocked'> = {}
  const siteFiring: string[] = []
  const siteReminders: string[] = []
  const siteResolved: string[] = []
  const ipv6Opened: string[] = []
  const ipv6Closed: string[] = []

  for (const { target, carriers } of results) {
    for (const result of carriers) {
      const key = `${target.id}|${result.carrier}`
      if (target.kind === 'site') {
        const before = prior.sites[key]
        if (result.verdict === 'unknown') {
          if (before) sites[key] = before
          continue
        }
        if (result.verdict === 'ok') {
          if (before?.firing) siteResolved.push(line(target, result))
          continue
        }
        if (result.verdict === 'partial' && !before?.firing) continue
        if (!before?.firing) {
          sites[key] = { firing: true, since: now, last_sent_at: now }
          siteFiring.push(`${line(target, result)}${failureSample(result)}`)
          continue
        }
        const due =
          before.last_sent_at === null ||
          now - before.last_sent_at >= REACHABILITY_THRESHOLDS.REMIND_AFTER_MS
        sites[key] = { ...before, last_sent_at: due ? now : before.last_sent_at }
        if (due) siteReminders.push(`${line(target, result)}${failureSample(result)}`)
        continue
      }
      const before = prior.ipv6[key]
      const observed =
        result.verdict === 'ok' ? 'reachable' : result.verdict === 'down' ? 'blocked' : undefined
      if (observed === undefined) {
        if (before) ipv6[key] = before
        continue
      }
      ipv6[key] = observed
      if (observed === 'reachable' && before !== 'reachable') ipv6Opened.push(line(target, result))
      if (observed === 'blocked' && before === 'reachable')
        ipv6Closed.push(`${line(target, result)}${failureSample(result)}`)
    }
  }

  const messages: AlertMessage[] = []
  const siteProblems = [...siteFiring, ...siteReminders]
  if (siteProblems.length > 0) {
    messages.push({
      rule: 'reachability',
      kind: 'firing',
      text: `国内访问异常（每日网络可达性检查）\n${siteProblems.join('\n')}`,
      detail: { new: siteFiring, still: siteReminders },
    })
  }
  if (siteResolved.length > 0) {
    messages.push({
      rule: 'reachability',
      kind: 'resolved',
      text: `已恢复：国内访问\n${siteResolved.join('\n')}`,
      detail: { resolved: siteResolved },
    })
  }
  if (ipv6Closed.length > 0) {
    messages.push({
      rule: 'reachability-ipv6',
      kind: 'firing',
      text: `观察中的 IPv6 地址又不可达了\n${ipv6Closed.join('\n')}`,
      detail: { blocked: ipv6Closed },
    })
  }
  if (ipv6Opened.length > 0) {
    const ipv6Results = results.filter((entry) => entry.target.kind === 'ipv6')
    // 只有每个观察中的 IPv6 地址在本轮对三家运营商全部实测为 ok，才提示可重开 IPv6（不沿用历史状态证明当前三网全通）。
    const allOpen =
      ipv6Results.length > 0 &&
      ipv6Results.every((entry) =>
        REACHABILITY_CARRIERS.every((carrier) => {
          const current = entry.carriers.find((item) => item.carrier === carrier)
          return current?.verdict === 'ok'
        }),
      )
    messages.push({
      rule: 'reachability-ipv6',
      kind: 'resolved',
      text: `观察中的 IPv6 地址已可达\n${ipv6Opened.join('\n')}${
        allOpen ? '\n三家运营商全部可达，可以考虑在 Cloudflare 重新开启 IPv6' : ''
      }`,
      detail: { reachable: ipv6Opened, all_reachable: allOpen },
    })
  }
  return { messages, state: { sites, ipv6 } }
}

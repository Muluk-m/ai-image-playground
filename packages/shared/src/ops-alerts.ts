import { type HostSample, OPS_THRESHOLDS, type OpsRestoreDrill } from './ops'

/**
 * 告警判断。纯函数：不碰网络、不碰数据库、不读时钟。去重与恢复是最容易写错的两块，
 * 写成这样才能被完整地测到。采集容器（宿主机两条）与 worker（应用四条）共用这一份。
 *
 * 只有少数几条「不处理就会出事故」的固定规则，阈值与运维看板变红的线是同一组常量。
 */

export type AlertRule =
  | 'disk'
  | 'memory'
  | 'queue'
  | 'backup'
  | 'server-logs'
  | 'restore'
  | 'heartbeat:bff'
  | 'api'
  | 'generation'
  | 'generation-latency'
  | 'upstream-errors'
  | 'upstream-throttle'
  | 'agent'
  | 'agent-pattern'
  | 'blind'
  | 'reconciling'
  | 'gpt-budget'
  | 'gpt-key'
  | 'gemini-pool'
  | 'operator-config'
  /** 每日网络可达性检查：站点在某家运营商不可达（见 network-reachability.ts，不经 evaluateAlerts）。 */
  | 'reachability'
  /** 每日网络可达性检查：观察中的 IPv6 地址在可达与被封之间切换。 */
  | 'reachability-ipv6'

/**
 * 这一轮看到的现状。某一块没取到就别给它：缺失既不触发，也不会被当成已恢复。
 * 里面的 `null` 表示「取到了，但还从来没有过」（没有任何备份、没演练过、没见过心跳），同样不告警——
 * 新部署的头一天本来就是这样，看板会照实显示。已经在报的规则例外：报过「备份过期」之后桶被清空、
 * 报过「心跳中断」之后那一行被清理掉，读数同样变成 `null`，那是还没好，不是从来没有过。
 *
 * 没有 worker 的心跳：发应用告警的就是 worker，它挂了这条也发不出来。
 */
export interface AlertObservation {
  exhaustedGeminiModels?: readonly string[]
  host?: HostSample
  queue?: { oldest_queued_wait_ms: number | null }
  backup?: { latest_modified_at: number | null }
  /**
   * OpenObserve 里最近 1 小时最新一条日志的时间（ADR 0033 P3）。null 表示窗口里一条都没有，
   * 持续超过告警线就报（新部署因此有宽限）。没开观测的部署不给这一块。
   */
  serverLogs?: { latest_at: number | null }
  restoreDrill?: OpsRestoreDrill | null
  heartbeats?: { bff?: number | null }
  api?: {
    requests: number
    server_errors: number
    errors_by_minute: Record<string, number>
    successes_by_minute: Record<string, number>
    error_routes: Record<string, number>
  }
  failures?: {
    generation_system: number
    agent: number
    /** 近 15 分钟每个模型的生成失败，按失败次数从多到少。没取到明细时不给。 */
    generation_models?: readonly GenerationFailureModel[]
    /** 每个模型最近一次成功出图的时间（近 24 小时）。恢复以它为准，不只看失败数。 */
    generation_successes?: Readonly<Record<string, number>>
    /** 运营手动下架的模型（active = false 且非自动暂停）；不再等待它们重新出图，直接移出等待恢复名单。 */
    generation_disabled?: readonly string[]
  }
  /** 近 1 小时有任务执行超过 SLOW_GENERATION_MS 的模型；没有就是空数组。 */
  slowGenerations?: readonly SlowGenerationModel[]
  /**
   * 近 UPSTREAM_WINDOW_MS 每个上游渠道和模型的请求结果，从 OpenObserve 里的上游 span 聚合
   * （ADR 0033 P4，#1938）。没开观测的部署不给这一块。
   */
  upstream?: readonly UpstreamStat[]
  /**
   * 近 6 小时每一类 Agent 轮次失败（模型、错误码、上游状态码各算一类）。
   * 没有失败时为 null 或空数组。整块没取到就不要给这个字段。
   */
  agentFailurePatterns?: readonly AgentFailurePattern[] | null
  /** OpenAI 直连本月已花与封顶（微美元）。没开直连时不给。 */
  gptDirectBudget?: { spent_micro_usd: number; cap_micro_usd: number }
  /** 当前被停用的直连密钥。没开直连时不给；开了但没有停用的给空数组，好发恢复。 */
  gptDirectKeys?: {
    disabled: ReadonlyArray<{ fingerprint: string; label: string; reason: 'quota' | 'invalid' }>
    /** 池里当前仍启用且未停用的备用密钥数；> 0 时单把停用只通知一次、不周期重复告警。 */
    usableCount?: number
  }
  /**
   * 连续若干轮取不到读数的块，由调用方按轮次累计。
   * 备份和演练只在实际列出失败时累计，被节流跳过的轮次既不加也不清零。
   */
  blindBlocks?: ReadonlyArray<{ block: string; rounds: number }>
}

export interface SlowGenerationModel {
  model: string
  /** 窗口内从提交到完成超过 SLOW_GENERATION_MS 的成功任务，加上已超过这条线、还没结束的任务。 */
  slow: number
  /** 窗口内成功任务数。 */
  completed: number
  /** 当前还没结束的任务数（排队、执行、归档重试、待核查）。 */
  unfinished: number
  /** 窗口内最长耗时（没结束的按已过去的时长）。 */
  maxMs: number
}

export interface GenerationFailureModel {
  model: string
  failures: number
  /** 最近一次失败的 error_type。 */
  errorType: string
  /** 最近一次失败的上游 HTTP 状态码；没有就是 null。 */
  upstreamStatus: number | null
  /** 最近一次失败的报错，前 200 个字符。 */
  message: string
  lastFailedAt: number
  /** 模型因上游不可用被自动暂停、还没被重新启用。运营手动停用的不算。 */
  paused?: boolean
}

/** 生成告警还没收口时，盯着的那些模型：要等它们各自再成功出一张图，才发已恢复。 */
export interface GenerationWatchEntry {
  model: string
  failures: number
  errorType: string
  upstreamStatus: number | null
  message: string
  lastFailedAt: number
  paused?: boolean
}

export interface AgentFailurePattern {
  model: string
  code: string
  /** 上游 HTTP 状态码；报错里认不出时为 null。 */
  upstreamStatus: number | null
  turns: number
  lastAt: number
  /** 最近一次的报错，已截断。 */
  message: string
}

/**
 * 用户自己的输入问题：上下文过长、请求体过大、图片不合法。
 * 改模型配置不会让它消失，不能当成「配置被上游拒绝」。
 * 文案取自请求预算、出站字节闸和上游图片拒绝里已经出现的写法。
 */
const USER_INPUT_MESSAGE =
  /input tokens, over the|缩小共同查看范围|UTF-8 bytes|the local limit is|invalid[_ ]image|unsupported image|could not be processed|不是图片|context[_ ]length|maximum context length|prompt too long/i

/** 部署把限额配坏、请求体无法计量：正文要求联系运营，不是用户那张图的问题。 */
const OPERATOR_BUDGET_MESSAGE =
  /contact the operator|byte limit is invalid|cannot be measured safely/i

/** 参数或鉴权类的上游拒绝。裸的 400/404/`unsupported` 不够，用户输入也常带着这些字。 */
const CONFIG_MESSAGE =
  /invalid_request_error|invalid value|model_not_found|unsupported (?:value|parameter|model|field)|unknown parameter|invalid api key|incorrect api key/i

export function isUserInputFailure(pattern: AgentFailurePattern): boolean {
  if (pattern.code === 'agent_context_overflow') return true
  if (pattern.code === 'agent_request_budget_exceeded')
    return !OPERATOR_BUDGET_MESSAGE.test(pattern.message)
  return USER_INPUT_MESSAGE.test(pattern.message)
}

/** 参数或鉴权类的上游拒绝：重试不会自己好，只能改配置，出现一次就报。 */
export function isConfigurationFailure(pattern: AgentFailurePattern): boolean {
  if (isContentPolicyFailure(pattern) || isUserInputFailure(pattern)) return false
  if (pattern.upstreamStatus === 401 || pattern.upstreamStatus === 403) return true
  if (OPERATOR_BUDGET_MESSAGE.test(pattern.message)) return true
  return CONFIG_MESSAGE.test(pattern.message)
}

/** 内容策略拒绝是用户那条提示词的问题，不是服务事故。 */
export function isContentPolicyFailure(pattern: AgentFailurePattern): boolean {
  return /content_policy/i.test(pattern.code) || /content_policy/i.test(pattern.message)
}

interface RuleState {
  /** 越线从什么时候开始的；回到线内就清掉。 */
  breachedSince: number | null
  /** 已经发过「触发」且还没发过「已恢复」。 */
  firing: boolean
  lastSentAt: number | null
}

interface ApiRuleState extends RuleState {
  coveredErrors: Record<string, number>
  recoverySince: number | null
  successesAtTrigger: Record<string, number>
}

/** 一类失败自己的状态。键是模型、错误码和上游状态码，互不覆盖。 */
export interface AgentPatternGroupState extends RuleState {
  model: string
  code: string
  upstreamStatus: number | null
}

export interface GptKeyAlertState extends RuleState {
  label: string
  /** 上一轮评估时池里是否还有可用备用密钥；从 true 降为 false 时立刻升级告警。 */
  hadBackup?: boolean
}

export type AlertState = Partial<Record<Exclude<AlertRule, 'api'>, RuleState>> & {
  api?: ApiRuleState
  agentPatterns?: Record<string, AgentPatternGroupState>
  generationWatch?: Record<string, GenerationWatchEntry>
  /** 同一密钥池对不同模型的权限可能不同，按模型独立提醒、解除。 */
  geminiPools?: ReadonlyMap<string, RuleState>
  /** 每把直连密钥各自的停用告警，不能共用一条 gpt-key。 */
  gptKeys?: Record<string, GptKeyAlertState>
  /**
   * upstream-errors / upstream-throttle 在报时出事的「渠道 / 模型」。熔断或停用之后这一组不再有请求，
   * 统计里整组消失；或者请求少了、跌破触发所需的最低请求量：都不是好了。
   * 要等它重新有请求、且回到线内才算恢复。
   */
  upstreamFailing?: string[]
  upstreamThrottled?: string[]
}

export interface AlertMessage {
  rule: AlertRule
  kind: 'firing' | 'resolved'
  text: string
  /** 给 JSON webhook 的结构化字段；飞书只发 text。 */
  detail?: Record<string, unknown>
}

/** 同一条规则还没好的话，多久再提醒一次。 */
const REMIND_AFTER_MS = 60 * 60 * 1000

interface Reading {
  breached: boolean
  /** 已经在报的规则要满足这一条才算恢复；不写就是「不再越线」。 */
  recovered?: boolean
  /** 越线后要持续多久才算数。 */
  sustainMs: number
  /** 未恢复时的重复提醒间隔；null 表示首次触发后不再周期重复提醒，缺省用 REMIND_AFTER_MS。 */
  remindAfterMs?: number | null
  firingText: string
  resolvedText: string
}

function gb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

function percent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`
}

/** 一段时长的口语写法，和看板的 `elapsed()` 一致："12 分钟" / "2 小时 30 分钟" / "3 天"。 */
function span(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return minutes % 60 === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes % 60} 分钟`
  const days = Math.floor(hours / 24)
  return hours % 24 === 0 ? `${days} 天` : `${days} 天 ${hours % 24} 小时`
}

function blindRoundsNeeded(block: string): number {
  return block === 'backup' || block === 'restoreDrill'
    ? OPS_THRESHOLDS.ALERT_BACKUP_BLIND_ROUNDS
    : OPS_THRESHOLDS.ALERT_BLIND_ROUNDS
}

function heartbeatReading(label: string, lastSeenAt: number, now: number): Reading {
  const silence = now - lastSeenAt
  return {
    breached: silence > OPS_THRESHOLDS.HEARTBEAT_MAX_AGE_MS,
    sustainMs: 0,
    firingText: `${label}的心跳已经断了 ${span(silence)}（告警线 ${span(OPS_THRESHOLDS.HEARTBEAT_MAX_AGE_MS)}）`,
    resolvedText: `已恢复：${label}的心跳回来了`,
  }
}

export interface UpstreamStat {
  provider: string
  model: string
  requests: number
  /**
   * 上游 5xx、连接失败、响应读到一半失败（不论状态码）。4xx（参数、内容审核）是请求本身的问题，
   * 不算上游故障；429 另计；用户取消、换路掐断（outcome = aborted）不算请求也不算失败。
   */
  failures: number
  /** 碰到上游 429 的任务数：同一任务的退避重试只算一次。 */
  throttled: number
}

function upstreamLine(one: UpstreamStat, count: number): string {
  return `· ${one.provider} / ${one.model}：${count}/${one.requests} 次`
}

const upstreamKey = (one: Pick<UpstreamStat, 'provider' | 'model'>) =>
  `${one.provider} / ${one.model}`

/**
 * 这一轮越线的组，以及报过、还没证明恢复的组：整组没有请求（`vanished`），或请求跌破最低量
 * 但失败率仍在线上。最低请求量只管首次触发，不管恢复。
 */
function upstreamFailing(
  upstream: readonly UpstreamStat[],
  state: AlertState,
): { failing: UpstreamStat[]; vanished: string[] } {
  const watched = new Set(state['upstream-errors']?.firing ? (state.upstreamFailing ?? []) : [])
  const failing = upstream.filter((one) => {
    const over =
      one.requests > 0 && one.failures / one.requests >= OPS_THRESHOLDS.UPSTREAM_FAILURE_RATIO
    return (
      over &&
      (one.requests >= OPS_THRESHOLDS.UPSTREAM_MIN_REQUESTS || watched.has(upstreamKey(one)))
    )
  })
  const present = new Set(upstream.map(upstreamKey))
  return { failing, vanished: [...watched].filter((key) => !present.has(key)) }
}

/** 限流同理：报过的组整组没了请求，不算恢复。 */
function upstreamThrottled(
  upstream: readonly UpstreamStat[],
  state: AlertState,
): { throttled: UpstreamStat[]; vanished: string[] } {
  const watched = new Set(state['upstream-throttle']?.firing ? (state.upstreamThrottled ?? []) : [])
  const throttled = upstream.filter((one) => one.throttled >= OPS_THRESHOLDS.UPSTREAM_THROTTLED)
  const present = new Set(upstream.map(upstreamKey))
  return { throttled, vanished: [...watched].filter((key) => !present.has(key)) }
}

function readings(
  observation: AlertObservation,
  state: AlertState,
  now: number,
  generationWaiting: readonly GenerationWatchEntry[] = [],
): Partial<Record<AlertRule, Reading>> {
  const out: Partial<Record<AlertRule, Reading>> = {}
  const { host, queue, backup, restoreDrill, heartbeats, failures, serverLogs } = observation

  if (observation.blindBlocks) {
    const blind = observation.blindBlocks.filter(
      (one) => one.rounds >= blindRoundsNeeded(one.block),
    )
    out.blind = {
      breached: blind.length > 0,
      sustainMs: 0,
      firingText: `告警读数连续取不到，对应规则暂时失效：${blind.map((one) => `${one.block}（${one.rounds} 轮）`).join('、')}`,
      resolvedText: '已恢复：告警读数恢复正常',
    }
  }

  if (failures) {
    const overThreshold = failures.generation_system >= OPS_THRESHOLDS.GENERATION_SYSTEM_FAILURES
    const breached = generationBreached(failures)
    const models = failures.generation_models ?? []
    out.generation = {
      breached,
      // 失败数回到线内还不够：报过的模型得各自真的再出一张图，才算好了。
      recovered: !breached && generationWaiting.length === 0,
      sustainMs: 0,
      firingText: breached
        ? `${overThreshold ? `近 15 分钟有 ${failures.generation_system} 次非内容策略的生成失败` : '上游报模型不可用，模型已自动暂停'}${models.length > 0 ? `\n${models.slice(0, GENERATION_MODELS_IN_TEXT).map(generationModelLine).join('\n')}` : ''}`
        : `生成失败已回到告警线内，但这些模型出事后还没有成功出过图，暂不发恢复：\n${generationWaiting.map(generationModelLine).join('\n')}`,
      resolvedText: generationResolvedText(state.generationWatch, failures.generation_disabled),
    }
    out.agent = {
      breached: failures.agent >= OPS_THRESHOLDS.AGENT_TURN_FAILURES,
      sustainMs: 0,
      firingText: `近 15 分钟有 ${failures.agent} 次 Agent 轮次失败`,
      resolvedText: '已恢复：Agent 轮次失败回到告警线内',
    }
  }

  if (observation.slowGenerations) {
    const slow = observation.slowGenerations.filter(
      (one) =>
        one.slow >= OPS_THRESHOLDS.SLOW_GENERATION_COUNT &&
        one.slow / Math.max(1, one.completed + one.unfinished) >=
          OPS_THRESHOLDS.SLOW_GENERATION_MIN_RATIO,
    )
    out['generation-latency'] = {
      breached: slow.length > 0,
      sustainMs: 0,
      firingText: `近 ${span(OPS_THRESHOLDS.SLOW_GENERATION_WINDOW_MS)}有模型出图耗时明显变长（单个任务从提交到完成超过 ${span(OPS_THRESHOLDS.SLOW_GENERATION_MS)}算慢，告警线 ${OPS_THRESHOLDS.SLOW_GENERATION_COUNT} 个）：\n${slow
        .map(
          (one) =>
            `· ${one.model}：${one.slow}/${one.completed + one.unfinished} 个慢任务（含 ${one.unfinished} 个尚未完成），最长 ${Math.round(one.maxMs / 1000)} 秒`,
        )
        .join('\n')}`,
      resolvedText: '已恢复：各模型出图耗时回到告警线内',
    }
  }

  if (observation.upstream) {
    const { failing, vanished } = upstreamFailing(observation.upstream, state)
    out['upstream-errors'] = {
      breached: failing.length > 0 || vanished.length > 0,
      sustainMs: 0,
      firingText: `近 ${span(OPS_THRESHOLDS.UPSTREAM_WINDOW_MS)}有上游渠道大量失败（5xx、连接或读取失败，告警线 ${percent(OPS_THRESHOLDS.UPSTREAM_FAILURE_RATIO)}、至少 ${OPS_THRESHOLDS.UPSTREAM_MIN_REQUESTS} 次请求）：\n${[
        ...failing.map((one) => upstreamLine(one, one.failures)),
        ...vanished.map((key) => `· ${key}：报过之后已没有请求（熔断或停用），暂不算恢复`),
      ].join('\n')}`,
      resolvedText: '已恢复：各上游渠道的失败率回到告警线内',
    }
    const { throttled, vanished: quiet } = upstreamThrottled(observation.upstream, state)
    out['upstream-throttle'] = {
      breached: throttled.length > 0 || quiet.length > 0,
      sustainMs: 0,
      firingText: `近 ${span(OPS_THRESHOLDS.UPSTREAM_WINDOW_MS)}有上游渠道频繁限流（429，同一任务的退避重试只算一次，告警线 ${OPS_THRESHOLDS.UPSTREAM_THROTTLED} 个任务）：\n${throttled
        .map((one) => upstreamLine(one, one.throttled))
        .concat(quiet.map((key) => `· ${key}：报过之后已没有请求（熔断或停用），暂不算恢复`))
        .join('\n')}`,
      resolvedText: '已恢复：上游限流回到告警线内',
    }
  }

  if (host) {
    const used = 1 - host.disk_available_bytes / host.disk_total_bytes
    out.disk = {
      breached: used >= OPS_THRESHOLDS.DISK_USED_RATIO,
      recovered: used < OPS_THRESHOLDS.DISK_USED_RATIO - OPS_THRESHOLDS.HOST_RECOVERY_MARGIN_RATIO,
      sustainMs: 0,
      firingText: `磁盘已用 ${percent(used)}，只剩 ${gb(host.disk_available_bytes)}（告警线 ${percent(OPS_THRESHOLDS.DISK_USED_RATIO)}）`,
      resolvedText: `已恢复：磁盘已用 ${percent(used)}`,
    }
    const available = host.mem_available_bytes / host.mem_total_bytes
    const critical = available < OPS_THRESHOLDS.MEMORY_CRITICAL_RATIO
    out.memory = {
      breached: available < OPS_THRESHOLDS.MEMORY_AVAILABLE_RATIO,
      recovered:
        available >=
        OPS_THRESHOLDS.MEMORY_AVAILABLE_RATIO + OPS_THRESHOLDS.HOST_RECOVERY_MARGIN_RATIO,
      // 快见底时不等持续期：机器可能一分钟后就卡死，那时谁也发不出消息了。
      sustainMs: critical ? 0 : OPS_THRESHOLDS.MEMORY_SUSTAIN_MS,
      firingText: critical
        ? `可用内存只剩 ${percent(available)}（${gb(host.mem_available_bytes)}），快要耗尽，机器随时可能卡死（立即告警线 ${percent(OPS_THRESHOLDS.MEMORY_CRITICAL_RATIO)}）`
        : `可用内存只剩 ${percent(available)}（${gb(host.mem_available_bytes)}），已持续 ${span(OPS_THRESHOLDS.MEMORY_SUSTAIN_MS)}以上（告警线 ${percent(OPS_THRESHOLDS.MEMORY_AVAILABLE_RATIO)}）`,
      resolvedText: `已恢复：可用内存 ${percent(available)}`,
    }
  }

  const budget = observation.gptDirectBudget
  if (budget && budget.cap_micro_usd > 0) {
    const used = budget.spent_micro_usd / budget.cap_micro_usd
    const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(2)}`
    out['gpt-budget'] = {
      breached: used >= OPS_THRESHOLDS.GPT_DIRECT_BUDGET_ALERT_RATIO,
      sustainMs: 0,
      firingText: `OpenAI 直连本月已花 ${usd(budget.spent_micro_usd)}，是封顶 ${usd(budget.cap_micro_usd)} 的 ${percent(used)}${used >= 1 ? '，已停用直连，会员全部走 sub2api' : ''}（告警线 ${percent(OPS_THRESHOLDS.GPT_DIRECT_BUDGET_ALERT_RATIO)}）`,
      resolvedText: '已恢复：OpenAI 直连预算回到告警线内（新的一个月）',
    }
  }

  if (queue) {
    const wait = queue.oldest_queued_wait_ms
    out.queue = {
      breached: wait !== null && wait > OPS_THRESHOLDS.QUEUE_WAIT_MS,
      sustainMs: 0,
      firingText: `最老的可运行排队任务已经等了 ${span(wait ?? 0)}（告警线 ${span(OPS_THRESHOLDS.QUEUE_WAIT_MS)}）`,
      resolvedText: '已恢复：可运行队列不再积压',
    }
  }

  if (backup && backup.latest_modified_at !== null) {
    const age = now - backup.latest_modified_at
    out.backup = {
      breached: age > OPS_THRESHOLDS.BACKUP_MAX_AGE_MS,
      sustainMs: 0,
      firingText: `最新的数据库备份是 ${span(age)}前的（告警线 ${span(OPS_THRESHOLDS.BACKUP_MAX_AGE_MS)}）`,
      resolvedText: '已恢复：有了新的数据库备份',
    }
  } else if (backup && state.backup?.firing) {
    out.backup = {
      breached: true,
      sustainMs: 0,
      firingText: '备份前缀下已经找不到任何数据库备份',
      resolvedText: '已恢复：有了新的数据库备份',
    }
  }

  if (serverLogs && serverLogs.latest_at !== null) {
    const age = now - serverLogs.latest_at
    out['server-logs'] = {
      breached: age > OPS_THRESHOLDS.SERVER_LOGS_MAX_AGE_MS,
      sustainMs: 0,
      firingText: `OpenObserve 已经 ${span(age)}没有收到新日志了（告警线 ${span(OPS_THRESHOLDS.SERVER_LOGS_MAX_AGE_MS)}），日志采集管道可能断了`,
      resolvedText: '已恢复：OpenObserve 又收到新日志了',
    }
  } else if (serverLogs) {
    // 配了观测，最近 1 小时却一条都没有：管道断了超过窗口，或刚开观测还没进数据。
    // 持续告警线这么久才报：新部署有宽限，断了很久后重启进程（告警状态在内存里）也照样会报。
    out['server-logs'] = {
      breached: true,
      sustainMs: OPS_THRESHOLDS.SERVER_LOGS_MAX_AGE_MS,
      firingText: 'OpenObserve 最近 1 小时没有收到任何日志，日志采集管道可能断了',
      resolvedText: '已恢复：OpenObserve 又收到新日志了',
    }
  }

  if (restoreDrill) {
    const age = now - restoreDrill.finished_at
    out.restore = {
      breached: !restoreDrill.ok || age > OPS_THRESHOLDS.RESTORE_DRILL_MAX_AGE_MS,
      sustainMs: 0,
      firingText: restoreDrill.ok
        ? `数据库备份恢复演练已经 ${span(age)}没有跑了（告警线 ${span(OPS_THRESHOLDS.RESTORE_DRILL_MAX_AGE_MS)}）`
        : `数据库备份恢复演练失败：${restoreDrill.error ?? '没有写明原因'}`,
      resolvedText: '已恢复：数据库备份恢复演练通过',
    }
  } else if (restoreDrill === null && state.restore?.firing) {
    out.restore = {
      breached: true,
      sustainMs: 0,
      firingText: '备份前缀下已经找不到备份恢复演练的结果',
      resolvedText: '已恢复：数据库备份恢复演练通过',
    }
  }

  if (heartbeats?.bff != null) {
    out['heartbeat:bff'] = heartbeatReading('后端', heartbeats.bff, now)
  } else if (heartbeats && state['heartbeat:bff']?.firing) {
    // 断得够久，旧心跳那一行已经被清理掉了。
    out['heartbeat:bff'] = {
      breached: true,
      sustainMs: 0,
      firingText: '后端的心跳一直没有回来，连上一次的记录都已经过期清掉了',
      resolvedText: '已恢复：后端的心跳回来了',
    }
  }
  return out
}

/**
 * 生成告警越线：失败数到线，或者有模型因上游不可用被自动暂停。
 * 后者单独算，是因为暂停后只会留下一两次失败，到不了线，但模型已经停了、要等人去重新启用。
 */
function generationBreached(failures: NonNullable<AlertObservation['failures']>): boolean {
  return (
    failures.generation_system >= OPS_THRESHOLDS.GENERATION_SYSTEM_FAILURES ||
    (failures.generation_models ?? []).some(
      (model) => model.paused === true && model.errorType === 'model_unavailable',
    )
  )
}

/** 告警正文里最多列几个模型。 */
const GENERATION_MODELS_IN_TEXT = 5

function generationModelLine(model: GenerationFailureModel | GenerationWatchEntry): string {
  const status = model.upstreamStatus ? `，HTTP ${model.upstreamStatus}` : ''
  const paused = model.paused ? '，已自动暂停' : ''
  return `· ${model.model} ×${model.failures}：${model.errorType}${status}${paused}；最近一次：${model.message.slice(0, 200)}`
}

/**
 * 更新「等它出图」的名单：新失败的模型加进来（记下最近一次的明细），之后成功出过图的划掉。
 * 失败明细这一块没取到时原样留着，不能因为看不见就当它好了。
 */
function stepGenerationWatch(
  failures: NonNullable<AlertObservation['failures']>,
  previous: Record<string, GenerationWatchEntry> | undefined,
): Record<string, GenerationWatchEntry> {
  const watch: Record<string, GenerationWatchEntry> = { ...previous }
  for (const model of failures.generation_models ?? []) {
    const prior = watch[model.model]
    if (prior && prior.lastFailedAt > model.lastFailedAt) continue
    watch[model.model] = {
      model: model.model,
      failures: Math.max(model.failures, prior?.failures ?? 0),
      errorType: model.errorType,
      upstreamStatus: model.upstreamStatus,
      message: model.message.slice(0, 200),
      lastFailedAt: model.lastFailedAt,
      ...(model.paused !== undefined ? { paused: model.paused } : {}),
    }
  }
  const successes = failures.generation_successes
  if (successes) {
    for (const [model, entry] of Object.entries(watch)) {
      if ((successes[model] ?? 0) > entry.lastFailedAt) delete watch[model]
    }
  }
  for (const model of failures.generation_disabled ?? []) {
    delete watch[model]
  }
  return watch
}

function generationResolvedText(
  watch: Record<string, GenerationWatchEntry> | undefined,
  disabledModels: readonly string[] | undefined,
): string {
  const watched = Object.keys(watch ?? {})
  if (watched.length === 0) return '已恢复：生成系统失败回到告警线内'
  const disabledSet = new Set(disabledModels ?? [])
  const disabled = watched.filter((model) => disabledSet.has(model))
  const succeeded = watched.filter((model) => !disabledSet.has(model))
  if (succeeded.length > 0 && disabled.length > 0) {
    return `已恢复：${succeeded.join('、')} 已重新成功出图，${disabled.join('、')} 已手动下架，生成失败回到告警线内`
  }
  if (disabled.length > 0) {
    return `已恢复：${disabled.join('、')} 已手动下架，生成失败回到告警线内`
  }
  return `已恢复：${succeeded.join('、')} 已重新成功出图，生成失败回到告警线内`
}

function generationDetail(
  failures: NonNullable<AlertObservation['failures']>,
  waiting: readonly GenerationWatchEntry[],
): Record<string, unknown> {
  const toJson = (model: GenerationFailureModel | GenerationWatchEntry) => ({
    model: model.model,
    failures: model.failures,
    error_type: model.errorType,
    upstream_status: model.upstreamStatus,
    message: model.message.slice(0, 200),
    last_failed_at: new Date(model.lastFailedAt).toISOString(),
    paused: model.paused ?? null,
  })
  return {
    window_failures: failures.generation_system,
    threshold: OPS_THRESHOLDS.GENERATION_SYSTEM_FAILURES,
    models: (failures.generation_models ?? []).map(toJson),
    waiting_for_success: waiting.map(toJson),
  }
}

function patternKey(
  pattern: Pick<AgentFailurePattern, 'model' | 'code' | 'upstreamStatus'>,
): string {
  return `${pattern.model}\u0000${pattern.code}\u0000${pattern.upstreamStatus ?? ''}`
}

function patternText(pattern: AgentFailurePattern, configuration: boolean): string {
  return `${configuration ? 'Agent 模型配置被上游拒绝' : '同一类 Agent 失败反复出现'}：${pattern.model} 近 ${span(OPS_THRESHOLDS.AGENT_FAILURE_PATTERN_WINDOW_MS)}有 ${pattern.turns} 轮以 ${pattern.code}${pattern.upstreamStatus ? `（HTTP ${pattern.upstreamStatus}）` : ''} 失败；最近一次：${pattern.message}`
}

function stepRule(
  rule: AlertRule,
  reading: Reading,
  previous: RuleState | undefined,
  now: number,
): { state: RuleState; messages: AlertMessage[] } {
  const prior = previous ?? { breachedSince: null, firing: false, lastSentAt: null }
  // 报过的规则停在告警线与恢复线之间时，按「还没好」处理：不发已恢复，到点照常再提醒。
  const breached = reading.breached || (prior.firing && !(reading.recovered ?? !reading.breached))
  if (!breached) {
    return {
      state: { breachedSince: null, firing: false, lastSentAt: null },
      messages: prior.firing ? [{ rule, kind: 'resolved', text: reading.resolvedText }] : [],
    }
  }
  const breachedSince = prior.breachedSince ?? now
  const remindAfterMs =
    reading.remindAfterMs === undefined ? REMIND_AFTER_MS : reading.remindAfterMs
  const due =
    now - breachedSince >= reading.sustainMs &&
    (!prior.firing ||
      prior.lastSentAt === null ||
      (remindAfterMs !== null && now - prior.lastSentAt >= remindAfterMs))
  return {
    state: {
      breachedSince,
      firing: prior.firing || due,
      lastSentAt: due ? now : prior.lastSentAt,
    },
    messages: due ? [{ rule, kind: 'firing', text: reading.firingText }] : [],
  }
}

/** 每一类失败单独记状态。读数整块缺失时原样留下，不把还在报的类说成已恢复。 */
function evaluateAgentPatterns(
  patterns: readonly AgentFailurePattern[] | null | undefined,
  previous: Record<string, AgentPatternGroupState> | undefined,
  now: number,
): { state: Record<string, AgentPatternGroupState>; messages: AlertMessage[] } {
  if (patterns === undefined) return { state: previous ?? {}, messages: [] }
  const active = new Map<string, AgentFailurePattern>()
  for (const pattern of patterns ?? []) {
    if (isContentPolicyFailure(pattern)) continue
    if (now - pattern.lastAt > OPS_THRESHOLDS.AGENT_FAILURE_PATTERN_QUIET_MS) continue
    active.set(patternKey(pattern), pattern)
  }
  const state: Record<string, AgentPatternGroupState> = {}
  const messages: AlertMessage[] = []
  for (const key of new Set([...Object.keys(previous ?? {}), ...active.keys()])) {
    const pattern = active.get(key) ?? null
    const prior = previous?.[key]
    const configuration = pattern !== null && isConfigurationFailure(pattern)
    const identity = pattern ?? prior
    if (!identity) continue
    const stepped = stepRule(
      'agent-pattern',
      {
        breached:
          pattern !== null &&
          (configuration || pattern.turns >= OPS_THRESHOLDS.AGENT_FAILURE_PATTERN_TURNS),
        // 静默窗口内这组还在，轮次暂时跌破阈值也不算恢复。组从窗口里消失才发已恢复。
        recovered: pattern === null,
        sustainMs: 0,
        firingText: pattern ? patternText(pattern, configuration) : '',
        resolvedText: `已恢复：${identity.model} 的同类 Agent 失败（${identity.code}）${span(OPS_THRESHOLDS.AGENT_FAILURE_PATTERN_QUIET_MS)}内没有再出现`,
      },
      prior,
      now,
    )
    messages.push(...stepped.messages)
    if (stepped.state.firing || stepped.state.breachedSince !== null) {
      state[key] = {
        ...stepped.state,
        model: identity.model,
        code: identity.code,
        upstreamStatus: identity.upstreamStatus,
      }
    }
  }
  return { state, messages }
}

function evaluateApi(
  api: NonNullable<AlertObservation['api']>,
  previous: ApiRuleState | undefined,
  now: number,
): { state: ApiRuleState; messages: AlertMessage[] } {
  const state: ApiRuleState = previous
    ? { ...previous }
    : {
        breachedSince: null,
        firing: false,
        lastSentAt: null,
        coveredErrors: {},
        recoverySince: null,
        successesAtTrigger: {},
      }
  state.coveredErrors = Object.fromEntries(
    Object.entries(state.coveredErrors).filter(
      ([minute]) => Number(minute) >= now - OPS_THRESHOLDS.API_RECENT_WINDOW_MS,
    ),
  )
  const newErrors = Object.entries(api.errors_by_minute).some(
    ([minute, count]) => count > (state.coveredErrors[minute] ?? 0),
  )
  const ratio = api.requests > 0 ? api.server_errors / api.requests : 0
  const breached =
    api.server_errors >= OPS_THRESHOLDS.API_SERVER_ERROR_ABSOLUTE ||
    (api.requests >= OPS_THRESHOLDS.API_MIN_REQUESTS_FOR_RATIO &&
      ratio > OPS_THRESHOLDS.API_SERVER_ERROR_RATIO)
  const messages: AlertMessage[] = []
  const due =
    breached &&
    (state.firing
      ? state.lastSentAt === null || now - state.lastSentAt >= REMIND_AFTER_MS
      : newErrors)
  if (due) {
    const routes = Object.entries(api.error_routes)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([route, count]) => `${route} × ${count}`)
      .join('；')
    messages.push({
      rule: 'api',
      kind: 'firing',
      text: `近 15 分钟用户接口 ${api.server_errors}/${api.requests} 次返回 5xx（${(ratio * 100).toFixed(2)}%）${routes ? `；${routes}` : ''}`,
    })
    if (!state.firing) state.successesAtTrigger = { ...api.successes_by_minute }
    state.firing = true
    state.breachedSince ??= now
    state.lastSentAt = now
  }
  if (state.firing) {
    // Keep the high-water count for each minute: a shrinking denominator is not a new incident.
    for (const [minute, count] of Object.entries(api.errors_by_minute))
      state.coveredErrors[minute] = Math.max(state.coveredErrors[minute] ?? 0, count)
    const healthy =
      api.server_errors < OPS_THRESHOLDS.API_SERVER_ERROR_ABSOLUTE &&
      ratio < OPS_THRESHOLDS.API_RECOVERY_RATIO &&
      (api.server_errors === 0 || api.requests >= OPS_THRESHOLDS.API_MIN_REQUESTS_FOR_RATIO) &&
      Object.entries(api.successes_by_minute).some(
        ([minute, count]) =>
          Number(minute) + 60_000 > (state.breachedSince ?? now) &&
          count > (state.successesAtTrigger[minute] ?? 0),
      )
    state.recoverySince = healthy ? (state.recoverySince ?? now) : null
    if (
      state.recoverySince !== null &&
      now - state.recoverySince >= OPS_THRESHOLDS.API_RECOVERY_SUSTAIN_MS
    ) {
      messages.push({
        rule: 'api',
        kind: 'resolved',
        text: '已恢复：近 15 分钟用户接口 5xx 持续 2 分钟低于 3%，且已有成功请求',
      })
      state.firing = false
      state.breachedSince = null
      state.lastSentAt = null
      state.recoverySince = null
    }
  }
  return { state, messages }
}

function evaluateGptKeys(
  input: NonNullable<AlertObservation['gptDirectKeys']>,
  previous: Record<string, GptKeyAlertState> | undefined,
  now: number,
): { state: Record<string, GptKeyAlertState>; messages: AlertMessage[] } {
  const reasonText = (reason: 'quota' | 'invalid') => (reason === 'quota' ? '额度耗尽' : '密钥失效')
  const usableCount = input.usableCount ?? 0
  const hasBackup = usableCount > 0
  const active = new Map(input.disabled.map((key) => [key.fingerprint, key]))
  const state: Record<string, GptKeyAlertState> = {}
  const messages: AlertMessage[] = []
  for (const fingerprint of new Set([...Object.keys(previous ?? {}), ...active.keys()])) {
    const key = active.get(fingerprint) ?? null
    const prior = previous?.[fingerprint]
    const label = key?.label ?? prior?.label ?? fingerprint
    const escalated =
      key !== null && prior?.firing === true && prior.hadBackup === true && !hasBackup
    const firingText = key
      ? hasBackup
        ? `OpenAI 直连密钥 ${label} 已自动停用（${reasonText(key.reason)}），已切换至备用密钥（剩余 ${usableCount} 把可用），不再重复提醒`
        : `OpenAI 直连密钥 ${label} 已停用（${reasonText(key.reason)}）\n直连池已无可用密钥，当前退回 sub2api`
      : ''
    const stepped = stepRule(
      'gpt-key',
      {
        breached: key !== null,
        recovered: key === null,
        sustainMs: 0,
        remindAfterMs: hasBackup ? null : REMIND_AFTER_MS,
        firingText,
        resolvedText: `告警已解除：OpenAI 直连密钥 ${label}`,
      },
      escalated && prior ? { ...prior, lastSentAt: null } : prior,
      now,
    )
    messages.push(...stepped.messages)
    if (stepped.state.firing || stepped.state.breachedSince !== null) {
      state[fingerprint] = { ...stepped.state, label, hadBackup: hasBackup }
    }
  }
  return { state, messages }
}

/**
 * 输入这一轮的现状、上一轮留下的状态与当前时间，输出要发的消息与新状态。
 * 调用方只管把 `state` 原样传回来；放在进程内存里即可，重启后最多重发一次。
 */
export function evaluateAlerts(
  observation: AlertObservation,
  state: AlertState,
  now: number,
): { messages: AlertMessage[]; state: AlertState } {
  const next: AlertState = { ...state }
  const messages: AlertMessage[] = []
  if (observation.api) {
    const api = evaluateApi(observation.api, state.api, now)
    next.api = api.state
    messages.push(...api.messages)
  } else if (state.api) {
    next.api = { ...state.api, recoverySince: null }
  }

  if (observation.agentFailurePatterns !== undefined) {
    const patterns = evaluateAgentPatterns(
      observation.agentFailurePatterns,
      state.agentPatterns,
      now,
    )
    next.agentPatterns = patterns.state
    messages.push(...patterns.messages)
  }

  if (observation.gptDirectKeys) {
    const keys = evaluateGptKeys(observation.gptDirectKeys, state.gptKeys, now)
    next.gptKeys = keys.state
    messages.push(...keys.messages)
  }

  const failures = observation.failures
  const exhausted = observation.exhaustedGeminiModels
  if (exhausted && (exhausted.length || state.geminiPools?.size)) {
    const active = new Set(exhausted)
    const pools = new Map<string, RuleState>()
    for (const model of new Set([...(state.geminiPools?.keys() ?? []), ...active])) {
      const stepped = stepRule(
        'gemini-pool',
        {
          breached: active.has(model),
          sustainMs: 0,
          firingText: `Gemini 直连密钥池无可用密钥（${model}），请检查项目权限、结算、限流和月预算`,
          resolvedText: failures?.generation_disabled?.includes(model)
            ? `告警已解除：Gemini 直连模型 ${model} 已手动下架`
            : `Gemini 直连模型 ${model} 已恢复出图`,
        },
        state.geminiPools?.get(model),
        now,
      )
      messages.push(...stepped.messages)
      if (stepped.state.firing) pools.set(model, stepped.state)
    }
    next.geminiPools = pools
  }

  // 只在生成告警越线或在报时维护名单；平时零星失败不进名单。
  const watching = failures && (state.generation?.firing || generationBreached(failures))
  const watch = watching ? stepGenerationWatch(failures, state.generationWatch) : {}
  const waiting = Object.values(watch)

  for (const [rule, reading] of Object.entries(
    readings(
      observation,
      { ...state, generationWatch: state.generationWatch ?? watch },
      now,
      waiting,
    ),
  ) as Array<[Exclude<AlertRule, 'api'>, Reading]>) {
    const stepped = stepRule(rule, reading, state[rule], now)
    if (rule === 'generation' && failures) {
      for (const message of stepped.messages)
        messages.push(
          message.kind === 'firing'
            ? { ...message, detail: generationDetail(failures, waiting) }
            : message,
        )
      if (stepped.state.firing || stepped.state.breachedSince !== null) next.generationWatch = watch
      else delete next.generationWatch
    } else {
      messages.push(...stepped.messages)
    }
    next[rule] = stepped.state
  }

  if (observation.upstream) {
    const { failing, vanished } = upstreamFailing(observation.upstream, state)
    const keys = [...failing.map(upstreamKey), ...vanished]
    if (next['upstream-errors']?.firing && keys.length > 0) next.upstreamFailing = keys
    else delete next.upstreamFailing
    const throttle = upstreamThrottled(observation.upstream, state)
    const throttleKeys = [...throttle.throttled.map(upstreamKey), ...throttle.vanished]
    if (next['upstream-throttle']?.firing && throttleKeys.length > 0)
      next.upstreamThrottled = throttleKeys
    else delete next.upstreamThrottled
  }

  return { messages, state: next }
}

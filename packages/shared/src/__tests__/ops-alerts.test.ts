import { describe, expect, it } from 'bun:test'
import { OPS_THRESHOLDS } from '../ops'
import {
  type AgentFailurePattern,
  type AlertObservation,
  type AlertState,
  evaluateAlerts,
  isConfigurationFailure,
  isUserInputFailure,
} from '../ops-alerts'

const minute = 60_000
const hour = 60 * minute
const GB = 1024 ** 3
const T0 = 1_789_000_000_000

function host(diskAvailableGb: number, memAvailableRatio = 0.5) {
  return {
    sampled_at: T0,
    disk_total_bytes: 50 * GB,
    disk_available_bytes: diskAvailableGb * GB,
    mem_total_bytes: 4 * GB,
    mem_available_bytes: 4 * GB * memAvailableRatio,
  }
}

/** 把一串（时间，观测）依次喂进去，返回每一步发出的消息，状态在步与步之间传递。 */
function run(steps: Array<[number, AlertObservation]>): string[][] {
  let state: AlertState = {}
  return steps.map(([at, observation]) => {
    const result = evaluateAlerts(observation, state, at)
    state = result.state
    return result.messages.map((message) => `${message.kind}:${message.rule}`)
  })
}

describe('阈值两侧', () => {
  it('Gemini 无可用密钥时立即告警，重复观察去重，出图后解除', () => {
    const exhausted = { exhaustedGeminiModels: ['gemini-nano-banana-3'] }
    expect(
      run([
        [T0, exhausted],
        [T0 + minute, exhausted],
        [T0 + 2 * minute, {}],
        [T0 + 3 * minute, { exhaustedGeminiModels: [] }],
      ]),
    ).toEqual([['firing:gemini-pool'], [], [], ['resolved:gemini-pool']])
  })

  it('Gemini 各模型独立触发、提醒和恢复，缺失读数不清空计时', () => {
    let state: AlertState = {}
    function scan(at: number, models?: string[]) {
      const result = evaluateAlerts({ exhaustedGeminiModels: models }, state, T0 + at)
      state = result.state
      return result.messages.map((message) => `${message.kind} ${message.text}`)
    }
    expect(scan(0, ['model-a'])).toEqual([expect.stringMatching(/^firing .*model-a/)])
    expect(scan(minute, ['model-a', 'model-b'])).toEqual([
      expect.stringMatching(/^firing .*model-b/),
    ])
    expect(scan(2 * minute)).toEqual([])
    expect(scan(3 * minute, ['model-b', 'model-a'])).toEqual([])
    expect(scan(hour, ['model-a', 'model-b'])).toEqual([expect.stringMatching(/^firing .*model-a/)])
    expect(scan(hour + minute, ['model-b'])).toEqual([
      expect.stringMatching(/^resolved .*model-a.*恢复出图/),
      expect.stringMatching(/^firing .*model-b/),
    ])
    expect(scan(hour + 2 * minute, [])).toEqual([expect.stringMatching(/^resolved .*model-b/)])
    expect(scan(hour + 3 * minute, [])).toEqual([])
  })

  it.each([
    ['磁盘 84% 不报', { host: host(8) }, []],
    ['磁盘 85% 报', { host: host(7.5) }, ['firing:disk']],
    ['排队 10 分钟整不报', { queue: { oldest_queued_wait_ms: 10 * minute } }, []],
    ['排队超过 10 分钟报', { queue: { oldest_queued_wait_ms: 10 * minute + 1 } }, ['firing:queue']],
    ['备份 2.5 小时整不报', { backup: { latest_modified_at: T0 - 2.5 * hour } }, []],
    [
      '备份超过 2.5 小时报',
      { backup: { latest_modified_at: T0 - 2.5 * hour - 1 } },
      ['firing:backup'],
    ],
    ['日志 10 分钟整不报', { serverLogs: { latest_at: T0 - 10 * minute } }, []],
    [
      '日志超过 10 分钟没有新行报',
      { serverLogs: { latest_at: T0 - 10 * minute - 1 } },
      ['firing:server-logs'],
    ],
    ['心跳 2 分钟整不报', { heartbeats: { bff: T0 - 2 * minute } }, []],
    [
      '心跳断了超过 2 分钟报',
      { heartbeats: { bff: T0 - 2 * minute - 1 } },
      ['firing:heartbeat:bff'],
    ],
  ] as Array<[string, AlertObservation, string[]]>)('%s', (_name, observation, expected) => {
    expect(run([[T0, observation]])[0]).toEqual(expected)
  })

  // 告警线不是整小时时，文案必须原样写出来；否则 2.5 小时的线和「2 小时」的假告警长得一模一样。
  it('备份越线时写明真实的告警线', () => {
    const { messages } = evaluateAlerts(
      { backup: { latest_modified_at: T0 - 2 * hour - 31 * minute } },
      {},
      T0,
    )
    expect(messages).toEqual([
      {
        rule: 'backup',
        kind: 'firing',
        text: '最新的数据库备份是 2 小时 31 分钟前的（告警线 2 小时 30 分钟）',
      },
    ])
  })
})

describe('服务端日志静默', () => {
  it('最近 1 小时没有日志：给新部署 10 分钟宽限，之后照报（断了很久后重启进程也一样）', () => {
    expect(
      run([
        [T0, { serverLogs: { latest_at: null } }],
        [T0 + 9 * minute, { serverLogs: { latest_at: null } }],
        [T0 + 10 * minute, { serverLogs: { latest_at: null } }],
        [T0 + 11 * minute, { serverLogs: { latest_at: T0 + 11 * minute } }],
      ]),
    ).toEqual([[], [], ['firing:server-logs'], ['resolved:server-logs']])
    // 新部署在宽限期内就有了日志：一次都不报。
    expect(
      run([
        [T0, { serverLogs: { latest_at: null } }],
        [T0 + minute, { serverLogs: { latest_at: T0 + minute } }],
      ]),
    ).toEqual([[], []])
  })

  it('恢复写入后发已恢复，期间不重复报', () => {
    expect(
      run([
        [T0, { serverLogs: { latest_at: T0 - 11 * minute } }],
        [T0 + minute, { serverLogs: { latest_at: T0 - 11 * minute } }],
        [T0 + 2 * minute, { serverLogs: { latest_at: T0 + 2 * minute } }],
      ]),
    ).toEqual([['firing:server-logs'], [], ['resolved:server-logs']])
  })

  it('报过之后窗口里一条都没有了也不算恢复，读数缺失也不算恢复', () => {
    expect(
      run([
        [T0, { serverLogs: { latest_at: T0 - 11 * minute } }],
        [T0 + minute, { serverLogs: { latest_at: null } }],
        [T0 + 2 * minute, {}],
        [T0 + 3 * minute, { serverLogs: { latest_at: T0 + 3 * minute } }],
      ]),
    ).toEqual([['firing:server-logs'], [], [], ['resolved:server-logs']])
  })

  it('日志管道心跳间隔远小于断流告警线，给 1 分钟查询节流与落盘留足余量', () => {
    expect(OPS_THRESHOLDS.SERVER_LOGS_HEARTBEAT_INTERVAL_MS).toBeGreaterThan(0)
    expect(OPS_THRESHOLDS.SERVER_LOGS_HEARTBEAT_INTERVAL_MS + 2 * minute).toBeLessThan(
      OPS_THRESHOLDS.SERVER_LOGS_MAX_AGE_MS,
    )
  })
})

describe('模型出图变慢', () => {
  const slow = (count: number, completed = 20, unfinished = 0) => ({
    slowGenerations: [
      { model: 'gemini-nano-banana-2.1', slow: count, completed, unfinished, maxMs: 313_000 },
    ],
  })

  it('一小时内单个长尾不报，同一模型 3 个慢任务才报', () => {
    expect(run([[T0, slow(2)]])).toEqual([[]])
    expect(run([[T0, slow(3)]])).toEqual([['firing:generation-latency']])
  })

  it('流量大时 3 个长尾占比不到 5% 不报', () => {
    expect(run([[T0, slow(3, 100)]])).toEqual([[]])
  })

  it('告警写明模型、慢任务数、尚未完成的数量与最长耗时', () => {
    const { messages } = evaluateAlerts(slow(3, 18, 2), {}, T0)
    expect(messages[0]?.text).toContain(
      'gemini-nano-banana-2.1：3/20 个慢任务（含 2 个尚未完成），最长 313 秒',
    )
  })

  it('模型卡住、一小时内没有成功任务时，尚未完成的慢任务让告警继续', () => {
    expect(
      run([
        [T0, slow(3)],
        [T0 + minute, slow(3, 0, 3)],
      ]),
    ).toEqual([['firing:generation-latency'], []])
  })

  it('慢任务滑出窗口后发已恢复，读数缺失不算恢复', () => {
    expect(
      run([
        [T0, slow(4)],
        [T0 + minute, {}],
        [T0 + 2 * minute, { slowGenerations: [] }],
      ]),
    ).toEqual([['firing:generation-latency'], [], ['resolved:generation-latency']])
  })
})

describe('上游维度', () => {
  const stat = (requests: number, failures: number, throttled = 0) => ({
    provider: 'gemini',
    model: 'gemini-nano-banana-2.1',
    requests,
    failures,
    throttled,
  })

  it('失败率到三成、且至少 10 次请求才报；量太小不报', () => {
    expect(run([[T0, { upstream: [stat(10, 2)] }]])).toEqual([[]])
    expect(run([[T0, { upstream: [stat(9, 9)] }]])).toEqual([[]])
    expect(run([[T0, { upstream: [stat(10, 3)] }]])).toEqual([['firing:upstream-errors']])
  })

  it('429 到 10 次就报限流，和失败率各报各的', () => {
    expect(run([[T0, { upstream: [stat(40, 0, 9)] }]])).toEqual([[]])
    expect(run([[T0, { upstream: [stat(40, 0, 10)] }]])).toEqual([['firing:upstream-throttle']])
  })

  it('回到线内发恢复，读数缺失不算恢复', () => {
    expect(
      run([
        [T0, { upstream: [stat(20, 10)] }],
        [T0 + minute, {}],
        [T0 + 2 * minute, { upstream: [stat(20, 1)] }],
      ]),
    ).toEqual([['firing:upstream-errors'], [], ['resolved:upstream-errors']])
  })

  it('报过的组熔断或停用后整组没了请求，不算恢复；重新有请求且回到线内才恢复', () => {
    const other = { ...stat(30, 0), model: 'other' }
    expect(
      run([
        [T0, { upstream: [stat(20, 10), other] }],
        [T0 + minute, { upstream: [other] }],
        [T0 + 2 * minute, { upstream: [other] }],
        [T0 + 3 * minute, { upstream: [stat(20, 1), other] }],
      ]),
    ).toEqual([['firing:upstream-errors'], [], [], ['resolved:upstream-errors']])
  })

  it('报过的组请求跌破最低量但失败率仍高，不算恢复', () => {
    expect(
      run([
        [T0, { upstream: [stat(10, 10)] }],
        [T0 + minute, { upstream: [stat(9, 9)] }],
        [T0 + 2 * minute, { upstream: [stat(9, 1)] }],
      ]),
    ).toEqual([['firing:upstream-errors'], [], ['resolved:upstream-errors']])
  })

  it('限流报过之后整组没了请求，不算恢复', () => {
    expect(
      run([
        [T0, { upstream: [stat(40, 0, 10)] }],
        [T0 + minute, { upstream: [] }],
        [T0 + 2 * minute, { upstream: [stat(40, 0, 1)] }],
      ]),
    ).toEqual([['firing:upstream-throttle'], [], ['resolved:upstream-throttle']])
  })

  it('告警文本列出出事的渠道和模型', () => {
    const { messages } = evaluateAlerts(
      { upstream: [stat(10, 4), { ...stat(30, 0, 12), model: 'veo' }] },
      {},
      T0,
    )
    const text = messages.map((message) => message.text).join('\n')
    expect(text).toContain('gemini / gemini-nano-banana-2.1：4/10 次')
    expect(text).toContain('gemini / veo：12/30 次')
  })
})

describe('用户错误告警', () => {
  const api = (requests: number, errors: number, success: number | null = null, bucket = T0) => ({
    api: {
      requests,
      server_errors: errors,
      errors_by_minute: errors ? { [bucket]: errors } : {},
      successes_by_minute: success === null ? {} : { [success]: requests - errors },
      error_routes: { 'POST /api/media/:id/complete': errors },
    },
  })

  it('waits for sustained recovery and fresh successful traffic', () => {
    expect(
      run([
        [T0, api(79, 4)],
        [T0 + minute, api(99, 4, T0 + minute)],
        [T0 + 2 * minute, api(200, 4, T0 + minute)],
        [T0 + 3 * minute, api(200, 4, T0 + 2 * minute)],
        [T0 + 4 * minute, api(200, 4, T0 + 3 * minute)],
      ]),
    ).toEqual([['firing:api'], [], [], [], ['resolved:api']])
  })

  it('does not re-alert on the same four errors when successful requests leave the window', () => {
    expect(
      run([
        [T0, api(79, 4)],
        [T0 + minute, api(200, 4, T0 + minute)],
        [T0 + 3 * minute, api(200, 4, T0 + 2 * minute)],
        [T0 + 10 * minute, api(74, 4, T0 + 2 * minute)],
        [T0 + 11 * minute, api(73, 4, T0 + 2 * minute)],
        [T0 + 12 * minute, api(74, 5, T0 + 2 * minute)],
      ]),
    ).toEqual([['firing:api'], [], ['resolved:api'], [], [], ['firing:api']])
  })

  it('re-alerts when a new error minute breaches even if the total error count stays the same', () => {
    expect(
      run([
        [T0, api(79, 4)],
        [T0 + minute, api(200, 4, T0 + minute)],
        [T0 + 3 * minute, api(200, 4, T0 + 2 * minute)],
        [T0 + 4 * minute, api(74, 4, T0 + 3 * minute, T0 + 4 * minute)],
      ]),
    ).toEqual([['firing:api'], [], ['resolved:api'], ['firing:api']])
  })

  it('does not report idle windows or old successful traffic as recovery', () => {
    expect(
      run([
        [T0, api(79, 4)],
        [T0 + minute, api(200, 4, T0 - minute)],
        [T0 + 3 * minute, api(200, 4, T0 - minute)],
        [T0 + 20 * minute, api(0, 0)],
        [T0 + 60 * minute, api(0, 0)],
        [T0 + 61 * minute, api(1, 0, T0 + 61 * minute)],
        [T0 + 63 * minute, api(1, 0, T0 + 61 * minute)],
      ]),
    ).toEqual([['firing:api'], [], [], [], [], [], ['resolved:api']])
  })

  it('resets the recovery timer when observations are missing or cross the recovery line', () => {
    expect(
      run([
        [T0, api(79, 4)],
        [T0 + minute, api(200, 4, T0 + minute)],
        [T0 + 2 * minute, {}],
        [T0 + 3 * minute, api(200, 4, T0 + 3 * minute)],
        [T0 + 4 * minute, api(100, 4, T0 + 4 * minute)],
        [T0 + 5 * minute, api(200, 4, T0 + 5 * minute)],
        [T0 + 7 * minute, api(200, 4, T0 + 6 * minute)],
      ]),
    ).toEqual([['firing:api'], [], [], [], [], [], ['resolved:api']])
  })

  it('keeps the low-volume absolute threshold and names the failing route', () => {
    const result = evaluateAlerts(api(5, 5), {}, T0)
    expect(result.messages[0]?.text).toContain('5/5')
    expect(result.messages[0]?.text).toContain('POST /api/media/:id/complete × 5')
  })

  it('counts fresh successes in the same minute as a non-aligned alert', () => {
    const bucket = Math.floor(T0 / minute) * minute
    const initial = api(79, 4, bucket, bucket)
    const recovered = api(200, 4, bucket, bucket)
    expect(
      run([
        [bucket + 20_000, initial],
        [bucket + 40_000, recovered],
        [bucket + 160_000, recovered],
      ]),
    ).toEqual([['firing:api'], [], ['resolved:api']])
  })

  it('内容策略拒绝不进入系统失败计数；生成与 Agent 达阈值分别告警', () => {
    expect(
      run([
        [T0, { failures: { generation_system: 2, agent: 2 } }],
        [T0 + minute, { failures: { generation_system: 3, agent: 3 } }],
        [T0 + 2 * minute, { failures: { generation_system: 0, agent: 0 } }],
      ]),
    ).toEqual([
      [],
      ['firing:generation', 'firing:agent'],
      ['resolved:generation', 'resolved:agent'],
    ])
  })
})

describe('内存要持续吃紧才报', () => {
  it('一次瞬时偏低不报，连续 5 分钟才报', () => {
    const low = { host: host(30, 0.05) }
    expect(
      run([
        [T0, low],
        [T0 + 2 * minute, low],
        [T0 + 5 * minute, low],
      ]),
    ).toEqual([[], [], ['firing:memory']])
  })

  it('快见底时不等 5 分钟，当场就报：9 月 18 日那次一分钟内从 56% 掉到 1%，随后整机卡死', () => {
    expect(
      run([
        [T0, { host: host(30, 0.56) }],
        [T0 + minute, { host: host(30, 0.1) }],
        [T0 + 2 * minute, { host: host(30, 0.01) }],
      ]),
    ).toEqual([[], [], ['firing:memory']])
  })

  it('当场报过之后回到 3% 以上但仍偏低，不重复报，也不算恢复', () => {
    expect(
      run([
        [T0, { host: host(30, 0.01) }],
        [T0 + minute, { host: host(30, 0.06) }],
        [T0 + 6 * minute, { host: host(30, 0.06) }],
      ]),
    ).toEqual([['firing:memory'], [], []])
  })

  it('中间缓过来一次就重新计时', () => {
    const low = { host: host(30, 0.05) }
    const fine = { host: host(30, 0.5) }
    expect(
      run([
        [T0, low],
        [T0 + 4 * minute, fine],
        [T0 + 5 * minute, low],
        [T0 + 9 * minute, low],
        [T0 + 10 * minute, low],
      ]),
    ).toEqual([[], [], [], [], ['firing:memory']])
  })
})

describe('去重与恢复', () => {
  const full = { host: host(2) }
  const fine = { host: host(30) }

  it('同一条规则一小时内只提醒一次，过了一小时还没好再提醒', () => {
    expect(
      run([
        [T0, full],
        [T0 + minute, full],
        [T0 + 59 * minute, full],
        [T0 + 60 * minute, full],
      ]),
    ).toEqual([['firing:disk'], [], [], ['firing:disk']])
  })

  it('恢复时发一条已恢复，且只发一次', () => {
    expect(
      run([
        [T0, full],
        [T0 + minute, fine],
        [T0 + 2 * minute, fine],
      ]),
    ).toEqual([['firing:disk'], ['resolved:disk'], []])
  })

  it('恢复之后再犯，立刻重新提醒，不受一小时限制', () => {
    expect(
      run([
        [T0, full],
        [T0 + minute, fine],
        [T0 + 2 * minute, full],
      ]),
    ).toEqual([['firing:disk'], ['resolved:disk'], ['firing:disk']])
  })

  it('读数贴着告警线浮动时不来回刷屏：回落够多才算恢复', () => {
    // 50G 的盘：剩 7.4G 是 85.2%，剩 7.6G 是 84.8%，剩 9G 是 82%。
    expect(
      run([
        [T0, { host: host(7.4) }],
        [T0 + minute, { host: host(7.6) }],
        [T0 + 2 * minute, { host: host(7.4) }],
        [T0 + 3 * minute, { host: host(7.6) }],
        [T0 + 4 * minute, { host: host(9) }],
      ]),
    ).toEqual([['firing:disk'], [], [], [], ['resolved:disk']])
  })

  it('没报过的规则不受恢复线影响：停在两条线之间不算告警', () => {
    expect(run([[T0, { host: host(7.6) }]])).toEqual([[]])
  })

  it('从没报过的规则不会凭空发已恢复', () => {
    expect(run([[T0, fine]])).toEqual([[]])
  })
})

describe('数据缺失', () => {
  it('这一轮没取到的那一块不触发，也不被当成已恢复', () => {
    expect(
      run([
        [T0, { host: host(2) }],
        [T0 + minute, {}],
        [T0 + 2 * minute, { host: host(2) }],
      ]),
    ).toEqual([['firing:disk'], [], []])
  })

  it('还没有过任何备份、还没见过心跳，不算告警：新部署的头一天本来就是这样', () => {
    expect(
      run([[T0, { backup: { latest_modified_at: null }, heartbeats: { bff: null } }]]),
    ).toEqual([[]])
  })
})

describe('报过之后读数消失', () => {
  it('后端断到连旧心跳都被清掉：继续按没好处理，到点再提醒，回来时发已恢复', () => {
    expect(
      run([
        [T0, { heartbeats: { bff: T0 - 10 * minute } }],
        [T0 + 25 * hour, { heartbeats: { bff: null } }],
        [T0 + 25 * hour + 5 * minute, { heartbeats: { bff: null } }],
        [T0 + 26 * hour, { heartbeats: { bff: T0 + 26 * hour } }],
      ]),
    ).toEqual([['firing:heartbeat:bff'], ['firing:heartbeat:bff'], [], ['resolved:heartbeat:bff']])
  })

  it('报过备份过期之后桶被清空：不当成从来没有过', () => {
    expect(
      run([
        [T0, { backup: { latest_modified_at: T0 - 30 * hour } }],
        [T0 + 2 * hour, { backup: { latest_modified_at: null } }],
        [T0 + 3 * hour, { backup: { latest_modified_at: T0 + 3 * hour } }],
      ]),
    ).toEqual([['firing:backup'], ['firing:backup'], ['resolved:backup']])
  })
})

describe('备份恢复演练', () => {
  const day = 24 * hour
  const drill = (ok: boolean, finishedAt: number, error: string | null = null) => ({
    restoreDrill: { ok, finished_at: finishedAt, error },
  })

  it('演练失败就报，并写明失败原因', () => {
    const { messages } = evaluateAlerts(drill(false, T0 - hour, 'pg_restore: bad input'), {}, T0)
    expect(messages).toEqual([
      { rule: 'restore', kind: 'firing', text: '数据库备份恢复演练失败：pg_restore: bad input' },
    ])
  })

  it('演练通过但 8 天整没再跑不报，超过 8 天报', () => {
    expect(run([[T0, drill(true, T0 - 8 * day)]])).toEqual([[]])
    const { messages } = evaluateAlerts(drill(true, T0 - 9 * day), {}, T0)
    expect(messages).toEqual([
      {
        rule: 'restore',
        kind: 'firing',
        text: '数据库备份恢复演练已经 9 天没有跑了（告警线 8 天）',
      },
    ])
  })

  it('最近一次演练通过就不报；报过之后再通过，发一条已恢复', () => {
    expect(run([[T0, drill(true, T0 - day)]])).toEqual([[]])
    const fired = evaluateAlerts(drill(false, T0 - hour, 'x'), {}, T0)
    const { messages } = evaluateAlerts(drill(true, T0 + hour), fired.state, T0 + hour)
    expect(messages).toEqual([
      { rule: 'restore', kind: 'resolved', text: '已恢复：数据库备份恢复演练通过' },
    ])
  })

  it('还从来没演练过不报：新部署第一次演练跑完之前本来就是这样', () => {
    expect(run([[T0, { restoreDrill: null }]])).toEqual([[]])
  })

  it('这一轮没读到演练结果：不触发，也不被当成已恢复，到点照常再提醒', () => {
    expect(
      run([
        [T0, drill(false, T0 - hour, 'x')],
        [T0 + 30 * minute, {}],
        [T0 + hour, drill(false, T0 - hour, 'x')],
        [T0 + 2 * hour, drill(true, T0 + 2 * hour)],
      ]),
    ).toEqual([['firing:restore'], [], ['firing:restore'], ['resolved:restore']])
  })

  it('报过之后结果文件没了：不当成从来没演练过', () => {
    expect(
      run([
        [T0, drill(false, T0 - hour, 'x')],
        [T0 + hour, { restoreDrill: null }],
        [T0 + 2 * hour, drill(true, T0 + 2 * hour)],
      ]),
    ).toEqual([['firing:restore'], ['firing:restore'], ['resolved:restore']])
  })
})

describe('观测缺失不打断计时', () => {
  it('内存吃紧的持续期跨过一轮缺失，照样到点触发', () => {
    const tight = { host: host(30, 0.05) }
    expect(
      run([
        [T0, tight],
        [T0 + 2 * minute, {}],
        [T0 + 5 * minute, tight],
      ]),
    ).toEqual([[], [], ['firing:memory']])
  })

  it('该再提醒的那一轮恰好没取到，下一轮取到就补发', () => {
    const full = { host: host(2) }
    expect(
      run([
        [T0, full],
        [T0 + 60 * minute, {}],
        [T0 + 61 * minute, full],
      ]),
    ).toEqual([['firing:disk'], [], ['firing:disk']])
  })
})

describe('多条规则互不干扰', () => {
  it('同时触发各发各的，一条恢复不影响另一条', () => {
    expect(
      run([
        [T0, { host: host(2), queue: { oldest_queued_wait_ms: 20 * minute } }],
        [T0 + minute, { host: host(2), queue: { oldest_queued_wait_ms: null } }],
      ]),
    ).toEqual([['firing:disk', 'firing:queue'], ['resolved:queue']])
  })
})

describe('消息写明当前值与阈值', () => {
  it('磁盘', () => {
    const { messages } = evaluateAlerts({ host: host(2) }, {}, T0)
    expect(messages[0]?.text).toBe('磁盘已用 96%，只剩 2.0 GB（告警线 85%）')
  })

  it('恢复', () => {
    const fired = evaluateAlerts({ host: host(2) }, {}, T0)
    const { messages } = evaluateAlerts({ host: host(30) }, fired.state, T0 + minute)
    expect(messages[0]?.text).toBe('已恢复：磁盘已用 40%')
  })
})

describe('同类 Agent 失败', () => {
  const one = (
    turns: number,
    lastAt: number,
    message = 'Our servers are currently overloaded.',
    extra: Partial<AgentFailurePattern> = {},
  ): AgentFailurePattern => ({
    model: 'gpt-6-luna',
    code: 'agent_upstream_error',
    upstreamStatus: message.startsWith('400') ? 400 : null,
    turns,
    lastAt,
    message,
    ...extra,
  })
  const pattern = (
    turns: number,
    lastAt: number,
    message = 'Our servers are currently overloaded.',
  ): AlertObservation => ({
    agentFailurePatterns: [one(turns, lastAt, message)],
  })

  it('低流量下分散的失败：6 小时内两轮同类失败就报，30 分钟没再出现算恢复', () => {
    expect(
      run([
        [T0, pattern(1, T0)],
        [T0 + 40 * minute, pattern(2, T0 + 40 * minute)],
        [T0 + 50 * minute, pattern(2, T0 + 40 * minute)],
        [T0 + 80 * minute, pattern(2, T0 + 40 * minute)],
      ]),
    ).toEqual([[], ['firing:agent-pattern'], [], ['resolved:agent-pattern']])
  })

  it('配置类 4xx 出现一次就报，正文带模型与上游报错', () => {
    const message = '400: {"message":"Invalid value: \'off\'.","type":"invalid_request_error"}'
    const result = evaluateAlerts(pattern(1, T0, message), {}, T0)
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0]?.text).toContain('Agent 模型配置被上游拒绝：gpt-6-luna')
    expect(result.messages[0]?.text).toContain('HTTP 400')
  })

  it('过载告警还开着时，新的配置类 400 单独触发', () => {
    const overload = one(4, T0)
    const opened = evaluateAlerts({ agentFailurePatterns: [overload] }, {}, T0)
    expect(opened.messages.map((message) => message.kind)).toEqual(['firing'])
    const config = one(
      1,
      T0 + minute,
      '400: {"message":"Invalid value: \'off\'.","type":"invalid_request_error"}',
    )
    const next = evaluateAlerts(
      { agentFailurePatterns: [overload, config] },
      opened.state,
      T0 + minute,
    )
    expect(next.messages).toHaveLength(1)
    expect(next.messages[0]?.text).toContain('Agent 模型配置被上游拒绝')
    expect(next.messages[0]?.text).toContain('HTTP 400')
  })

  it('上下文过长、无效图片和裸的 unsupported 不是模型配置错误', () => {
    const context = one(
      1,
      T0,
      'agent request needs ~120000 input tokens, over the 80000 budget。请选择缩小共同查看范围或指定必要区域；逐图摘要不能代替完整联合比较。',
      { code: 'agent_context_overflow', upstreamStatus: null },
    )
    const image = one(1, T0, '400: {"message":"Invalid image","code":"invalid_image"}')
    const unsupportedImage = one(1, T0, '400: unsupported image input')
    const bare = one(1, T0, '400 unsupported')
    expect(isUserInputFailure(context)).toBe(true)
    expect(isUserInputFailure(image)).toBe(true)
    expect(isConfigurationFailure(context)).toBe(false)
    expect(isConfigurationFailure(image)).toBe(false)
    expect(isConfigurationFailure(unsupportedImage)).toBe(false)
    expect(isConfigurationFailure(bare)).toBe(false)
    expect(
      evaluateAlerts({ agentFailurePatterns: [context, image, unsupportedImage, bare] }, {}, T0)
        .messages,
    ).toEqual([])
  })

  it('字节限额配坏仍按配置错误，出现一次就报', () => {
    const message =
      'Model request byte limit is invalid and the request was not sent. Contact the operator.'
    const pattern = one(1, T0, message, {
      code: 'agent_request_budget_exceeded',
      upstreamStatus: null,
    })
    expect(isConfigurationFailure(pattern)).toBe(true)
    expect(evaluateAlerts({ agentFailurePatterns: [pattern] }, {}, T0).messages[0]?.text).toContain(
      'Agent 模型配置被上游拒绝',
    )
  })

  it('轮次跌破阈值但静默窗口内还有失败时不报恢复', () => {
    const opened = evaluateAlerts(pattern(2, T0), {}, T0)
    expect(opened.messages.map((message) => message.kind)).toEqual(['firing'])
    const dipped = evaluateAlerts(pattern(1, T0 + 10 * minute), opened.state, T0 + 10 * minute)
    expect(dipped.messages).toEqual([])
    const quiet = evaluateAlerts({ agentFailurePatterns: [] }, dipped.state, T0 + 41 * minute)
    expect(quiet.messages.map((message) => message.kind)).toEqual(['resolved'])
  })

  it('没有失败时不报', () => {
    expect(run([[T0, { agentFailurePatterns: null }]])).toEqual([[]])
  })

  it('同一轮里的重复不算，一轮失败不报', () => {
    expect(evaluateAlerts(pattern(1, T0), {}, T0).messages).toEqual([])
  })

  it('内容策略拒绝不计入，即使它看起来像配置 4xx', () => {
    expect(
      evaluateAlerts(
        {
          agentFailurePatterns: [
            {
              model: 'gpt-6-luna',
              code: 'content_policy',
              upstreamStatus: 400,
              turns: 4,
              lastAt: T0,
              message: 'content_policy: rejected',
            },
          ],
        },
        {},
        T0,
      ).messages,
    ).toEqual([])
  })
})

describe('告警读数失明', () => {
  it('同一块连续 3 轮取不到才报，恢复后发已恢复', () => {
    const blind = (rounds: number) => ({
      blindBlocks: rounds ? [{ block: 'failures', rounds }] : [],
    })
    expect(
      run([
        [T0, blind(1)],
        [T0 + minute, blind(2)],
        [T0 + 2 * minute, blind(3)],
        [T0 + 3 * minute, blind(0)],
      ]),
    ).toEqual([[], [], ['firing:blind'], ['resolved:blind']])
  })

  it('备份和演练连续 2 轮取不到就报，其它块仍要 3 轮', () => {
    expect(run([[T0, { blindBlocks: [{ block: 'backup', rounds: 1 }] }]])).toEqual([[]])
    expect(run([[T0, { blindBlocks: [{ block: 'backup', rounds: 2 }] }]])).toEqual([
      ['firing:blind'],
    ])
    expect(run([[T0, { blindBlocks: [{ block: 'restoreDrill', rounds: 2 }] }]])).toEqual([
      ['firing:blind'],
    ])
    expect(run([[T0, { blindBlocks: [{ block: 'failures', rounds: 2 }] }]])).toEqual([[]])
  })
})

describe('生成失败告警：带模型明细，出图成功才恢复', () => {
  const flare = (failures: number, lastFailedAt: number) => ({
    model: 'gpt-image-2.5-flare',
    failures,
    errorType: 'model_unavailable',
    upstreamStatus: 503,
    message: `No available compatible accounts ${'x'.repeat(300)}`,
    lastFailedAt,
    paused: true,
  })

  function steps(list: Array<[number, AlertObservation]>) {
    let state: AlertState = {}
    return list.map(([at, observation]) => {
      const result = evaluateAlerts(observation, state, at)
      state = result.state
      return result.messages.filter((message) => message.rule === 'generation')
    })
  }

  it('告警正文写明模型、errorType、上游状态码和报错前 200 字', () => {
    const [round] = steps([
      [
        T0,
        {
          failures: {
            generation_system: 7,
            agent: 0,
            generation_models: [flare(7, T0 - minute)],
            generation_successes: {},
          },
        },
      ],
    ])
    expect(round).toHaveLength(1)
    const text = round![0]!.text
    expect(text).toContain('近 15 分钟有 7 次非内容策略的生成失败')
    expect(text).toContain(
      'gpt-image-2.5-flare ×7：model_unavailable，HTTP 503，已自动暂停；最近一次：No available compatible accounts',
    )
    const message = text.split('最近一次：')[1]!
    expect(message.length).toBe(200)
    expect(round![0]!.detail).toMatchObject({
      window_failures: 7,
      models: [
        {
          model: 'gpt-image-2.5-flare',
          error_type: 'model_unavailable',
          upstream_status: 503,
          paused: true,
        },
      ],
    })
  })

  it('失败数回落不发恢复；那个模型真的成功出图后才发', () => {
    const failedAt = T0 - minute
    const rounds = steps([
      [
        T0,
        {
          failures: {
            generation_system: 7,
            agent: 0,
            generation_models: [flare(7, failedAt)],
            generation_successes: {},
          },
        },
      ],
      // 15 分钟窗口过去，失败数归零，但 flare 被暂停了，一张图都没出。
      [
        T0 + 20 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: {},
          },
        },
      ],
      // 一小时后再提醒，说明在等出图。
      [
        T0 + 61 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: {},
          },
        },
      ],
      // 别的模型成功不算数。
      [
        T0 + 70 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: { 'gemini-nano-banana-2.1': T0 + 69 * minute },
          },
        },
      ],
      [
        T0 + 80 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: { 'gpt-image-2.5-flare': T0 + 79 * minute },
          },
        },
      ],
    ])
    expect(rounds.map((round) => round.map((message) => message.kind))).toEqual([
      ['firing'],
      [],
      ['firing'],
      [],
      ['resolved'],
    ])
    expect(rounds[2]![0]!.text).toContain('还没有成功出过图')
    expect(rounds[2]![0]!.text).toContain('gpt-image-2.5-flare')
    expect(rounds[4]![0]!.text).toBe(
      '已恢复：gpt-image-2.5-flare 已重新成功出图，生成失败回到告警线内',
    )
  })

  it('自动暂停后失败数到不了线也要报，出图成功后才恢复', () => {
    const rounds = steps([
      [
        T0,
        {
          failures: {
            generation_system: 1,
            agent: 0,
            generation_models: [flare(1, T0 - minute)],
            generation_successes: {},
          },
        },
      ],
      [
        T0 + 20 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: {},
          },
        },
      ],
      [
        T0 + 30 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: { 'gpt-image-2.5-flare': T0 + 29 * minute },
          },
        },
      ],
    ])
    expect(rounds.map((round) => round.map((message) => message.kind))).toEqual([
      ['firing'],
      [],
      ['resolved'],
    ])
    expect(rounds[0]![0]!.text).toContain('上游报模型不可用，模型已自动暂停')
    expect(rounds[0]![0]!.text).toContain(
      'gpt-image-2.5-flare ×1：model_unavailable，HTTP 503，已自动暂停',
    )
  })

  it('单次普通失败、或运营手动下架的模型失败，不到线不报', () => {
    const rounds = steps([
      [
        T0,
        {
          failures: {
            generation_system: 2,
            agent: 0,
            generation_models: [
              { ...flare(1, T0 - minute), paused: false },
              { ...flare(1, T0 - minute), model: 'manual-off', errorType: 'upstream_error' },
            ],
            generation_successes: {},
          },
        },
      ],
    ])
    expect(rounds).toEqual([[]])
  })

  it('出事前的成功不算恢复', () => {
    const rounds = steps([
      [
        T0,
        {
          failures: {
            generation_system: 3,
            agent: 0,
            generation_models: [flare(3, T0 - minute)],
            generation_successes: { 'gpt-image-2.5-flare': T0 - 10 * minute },
          },
        },
      ],
      [
        T0 + 20 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: { 'gpt-image-2.5-flare': T0 - 10 * minute },
          },
        },
      ],
    ])
    expect(rounds.map((round) => round.map((message) => message.kind))).toEqual([['firing'], []])
  })

  it('自动暂停的模型被运营手动下架后立即移出等待名单并解除告警，不再每小时提醒', () => {
    const grok = (at: number, paused: boolean) => ({
      model: 'grok-imagine-video-1.5-lite',
      failures: 1,
      errorType: 'model_unavailable',
      upstreamStatus: 503,
      message: 'No eligible Grok media accounts',
      lastFailedAt: at,
      paused,
    })
    const rounds = steps([
      [
        T0,
        {
          failures: {
            generation_system: 1,
            agent: 0,
            generation_models: [grok(T0 - minute, true)],
            generation_successes: {},
            generation_disabled: [],
          },
        },
      ],
      [
        // 5 分钟后运营手动下架：15 分钟窗口内仍有那 1 条失败，但 paused=false 且进入 generation_disabled。
        T0 + 5 * minute,
        {
          failures: {
            generation_system: 1,
            agent: 0,
            generation_models: [grok(T0 - minute, false)],
            generation_successes: {},
            generation_disabled: ['grok-imagine-video-1.5-lite'],
          },
        },
      ],
      [
        // 过了 1 小时提醒间隔也不应再发告警。
        T0 + 70 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: {},
            generation_disabled: ['grok-imagine-video-1.5-lite'],
          },
        },
      ],
    ])
    expect(rounds.map((round) => round.map((message) => message.kind))).toEqual([
      ['firing'],
      ['resolved'],
      [],
    ])
    expect(rounds[1]![0]!.text).toBe(
      '已恢复：grok-imagine-video-1.5-lite 已手动下架，生成失败回到告警线内',
    )
  })

  it('多个等待模型里只下架一个时继续等其余模型，全部消掉后按各自原因说明恢复', () => {
    const grok = {
      model: 'grok-imagine-video-1.5-lite',
      failures: 2,
      errorType: 'upstream_error',
      upstreamStatus: 502,
      message: 'Bad gateway',
      lastFailedAt: T0 - minute,
    }
    const rounds = steps([
      [
        T0,
        {
          failures: {
            generation_system: 5,
            agent: 0,
            generation_models: [flare(3, T0 - minute), grok],
            generation_successes: {},
            generation_disabled: [],
          },
        },
      ],
      [
        // 只下架 grok，flare 还没出图，不发恢复。
        T0 + 20 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: {},
            generation_disabled: ['grok-imagine-video-1.5-lite'],
          },
        },
      ],
      [
        // flare 重新出图后发恢复，此时等待名单里只剩 flare。
        T0 + 25 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: { 'gpt-image-2.5-flare': T0 + 24 * minute },
            generation_disabled: ['grok-imagine-video-1.5-lite'],
          },
        },
      ],
    ])
    expect(rounds.map((round) => round.map((message) => message.kind))).toEqual([
      ['firing'],
      [],
      ['resolved'],
    ])
    expect(rounds[2]![0]!.text).toBe(
      '已恢复：gpt-image-2.5-flare 已重新成功出图，生成失败回到告警线内',
    )

    // 同一轮里一个出图、一个手动下架，恢复文案同时写清两者。
    const sameRound = steps([
      [
        T0,
        {
          failures: {
            generation_system: 5,
            agent: 0,
            generation_models: [flare(3, T0 - minute), grok],
            generation_successes: {},
            generation_disabled: [],
          },
        },
      ],
      [
        T0 + 20 * minute,
        {
          failures: {
            generation_system: 0,
            agent: 0,
            generation_models: [],
            generation_successes: { 'gpt-image-2.5-flare': T0 + 19 * minute },
            generation_disabled: ['grok-imagine-video-1.5-lite'],
          },
        },
      ],
    ])
    expect(sameRound[1]![0]!.text).toBe(
      '已恢复：gpt-image-2.5-flare 已重新成功出图，grok-imagine-video-1.5-lite 已手动下架，生成失败回到告警线内',
    )
  })
})

describe('直连密钥停用', () => {
  it('names the fingerprint and resolves after the key is restored', () => {
    const first = evaluateAlerts(
      {
        gptDirectKeys: {
          disabled: [{ fingerprint: 'abcd1234', label: 'abcd1234…wxyz', reason: 'quota' }],
        },
      },
      {},
      T0,
    )
    expect(first.messages.map((message) => `${message.kind}:${message.rule}`)).toEqual([
      'firing:gpt-key',
    ])
    expect(first.messages[0]?.text).toContain('abcd1234…wxyz')
    expect(first.messages[0]?.text).not.toContain('sk-')
    const resolved = evaluateAlerts({ gptDirectKeys: { disabled: [] } }, first.state, T0 + minute)
    expect(resolved.messages.map((message) => `${message.kind}:${message.rule}`)).toEqual([
      'resolved:gpt-key',
    ])
  })

  it('alerts again when another key is disabled, including the last usable one', () => {
    const first = evaluateAlerts(
      {
        gptDirectKeys: {
          disabled: [{ fingerprint: 'aaaa1111', label: 'aaaa1111…aaaa', reason: 'quota' }],
        },
      },
      {},
      T0,
    )
    const second = evaluateAlerts(
      {
        gptDirectKeys: {
          disabled: [
            { fingerprint: 'aaaa1111', label: 'aaaa1111…aaaa', reason: 'quota' },
            { fingerprint: 'bbbb2222', label: 'bbbb2222…bbbb', reason: 'invalid' },
          ],
        },
      },
      first.state,
      T0 + 1000,
    )
    expect(second.messages.map((message) => message.text)).toEqual([
      expect.stringContaining('bbbb2222…bbbb'),
    ])
  })

  it('does not repeat hourly alerts while a backup key is still usable, and resumes repeating once none remain', () => {
    const hour = 60 * minute
    const first = evaluateAlerts(
      {
        gptDirectKeys: {
          disabled: [{ fingerprint: 'aaaa1111', label: '主号 (aaaa1111)', reason: 'quota' }],
          usableCount: 1,
        },
      },
      {},
      T0,
    )
    expect(first.messages.map((message) => `${message.kind}:${message.rule}`)).toEqual([
      'firing:gpt-key',
    ])
    expect(first.messages[0]?.text).toContain('剩余 1 把可用')
    expect(first.messages[0]?.text).toContain('不再重复提醒')

    const afterOneHour = evaluateAlerts(
      {
        gptDirectKeys: {
          disabled: [{ fingerprint: 'aaaa1111', label: '主号 (aaaa1111)', reason: 'quota' }],
          usableCount: 1,
        },
      },
      first.state,
      T0 + hour,
    )
    expect(afterOneHour.messages).toEqual([])

    const afterDay = evaluateAlerts(
      {
        gptDirectKeys: {
          disabled: [{ fingerprint: 'aaaa1111', label: '主号 (aaaa1111)', reason: 'quota' }],
          usableCount: 1,
        },
      },
      afterOneHour.state,
      T0 + 24 * hour,
    )
    expect(afterDay.messages).toEqual([])

    const exhausted = evaluateAlerts(
      {
        gptDirectKeys: {
          disabled: [
            { fingerprint: 'aaaa1111', label: '主号 (aaaa1111)', reason: 'quota' },
            { fingerprint: 'bbbb2222', label: '备号 (bbbb2222)', reason: 'quota' },
          ],
          usableCount: 0,
        },
      },
      afterDay.state,
      T0 + 24 * hour + minute,
    )
    expect(exhausted.messages.some((message) => message.text.includes('直连池已无可用密钥'))).toBe(
      true,
    )

    const repeated = evaluateAlerts(
      {
        gptDirectKeys: {
          disabled: [
            { fingerprint: 'aaaa1111', label: '主号 (aaaa1111)', reason: 'quota' },
            { fingerprint: 'bbbb2222', label: '备号 (bbbb2222)', reason: 'quota' },
          ],
          usableCount: 0,
        },
      },
      exhausted.state,
      T0 + 25 * hour + minute,
    )
    expect(repeated.messages.length).toBeGreaterThan(0)
  })

  it('escalates immediately if the last backup key disappears within an hour', () => {
    const first = evaluateAlerts(
      {
        gptDirectKeys: {
          disabled: [{ fingerprint: 'aaaa1111', label: '主号 (aaaa1111)', reason: 'quota' }],
          usableCount: 1,
        },
      },
      {},
      T0,
    )
    expect(first.messages).toHaveLength(1)
    const escalated = evaluateAlerts(
      {
        gptDirectKeys: {
          disabled: [{ fingerprint: 'aaaa1111', label: '主号 (aaaa1111)', reason: 'quota' }],
          usableCount: 0,
        },
      },
      first.state,
      T0 + 10 * minute,
    )
    expect(escalated.messages).toHaveLength(1)
    expect(escalated.messages[0]?.text).toContain('直连池已无可用密钥')
  })
})

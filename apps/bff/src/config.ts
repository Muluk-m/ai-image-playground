import { existsSync } from 'node:fs'
import { databasePoolFromEnv } from '@image-playground/db'
import { GPT_IMAGE_26_UPSTREAM_MODELS, QUEUE_TIMEOUTS } from '@image-playground/shared'
import { type LoginOriginPolicy, parseLoginMethodsByOrigin } from './lib/auth-origin-config'
import { assertCredentialedCors } from './lib/cors-policy'
import { normalizeKeyPrefix } from './lib/objectKeyPrefix'
import {
  assertOperatorRuntimePrerequisites,
  loadOperatorConfig,
  validateOperatorConfigValues,
} from './lib/operator-config'
import { gptDirectSwitchOn } from './lib/upstream/gpt-direct-availability'
import { configuredDirectKeys } from './lib/upstream/gpt-key-config'

const env = (key: string, fallback?: string): string => {
  const v = process.env[key]
  if (v && v.trim()) return v.trim()
  if (fallback !== undefined) return fallback
  throw new Error(`Missing env: ${key}`)
}

const positiveIntEnv = (key: string, fallback: number): number => {
  const value = Number(env(key, String(fallback)))
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${key} must be a positive integer`)
  }
  return value
}
/** 0 表示关闭；只接受非负整数。 */
const nonNegativeIntEnv = (key: string, fallback: number): number => {
  const value = Number(env(key, String(fallback)))
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${key} must be a non-negative integer`)
  }
  return value
}
const booleanEnv = (key: string, fallback: boolean): boolean => {
  const value = env(key, String(fallback)).toLowerCase()
  if (value !== 'true' && value !== 'false') throw new Error(`${key} must be true or false`)
  return value === 'true'
}
const clientIpSource = env('CLIENT_IP_SOURCE', 'peer')
if (
  clientIpSource !== 'peer' &&
  clientIpSource !== 'x-forwarded-for' &&
  clientIpSource !== 'cf-connecting-ip'
) {
  throw new Error('CLIENT_IP_SOURCE must be peer, x-forwarded-for, or cf-connecting-ip')
}
let baselineOperator = loadOperatorConfig(env('OPERATOR_CONFIG_FILE', '') || null)
let effectiveOperator = baselineOperator
export function setEffectiveOperatorConfig(value: typeof baselineOperator): void {
  const validated = validateOperatorConfigValues(value, value.capabilities, value.quotas, config)
  assertCredentialedCors(config.corsOrigins, validated.capabilities)
  effectiveOperator = { ...value, capabilities: validated.capabilities, quotas: validated.quotas }
}
export function baselineOperatorConfig(): typeof baselineOperator {
  return baselineOperator
}
const workerPollIntervalMs = positiveIntEnv('WORKER_POLL_INTERVAL_MS', 1_000)
const workerHealthStaleAfterMs = positiveIntEnv(
  'WORKER_HEALTH_STALE_AFTER_MS',
  Math.max(10_000, workerPollIntervalMs * 5),
)
const bareOrigin = (key: string, value: string): string => {
  if (!value) return ''
  try {
    const url = new URL(value)
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      throw new Error()
    }
    return url.origin
  } catch {
    throw new Error(`${key} must be a bare http(s) origin`)
  }
}

const executionOrigin = (key: string): string => bareOrigin(key, env(key, ''))
const executorOrigin = executionOrigin('EXECUTOR_ORIGIN')
const workerStartsPaused = booleanEnv('WORKER_START_PAUSED', false)
let loginMethodsSource: string | undefined
let loginMethodsPolicies: readonly LoginOriginPolicy[] = []

export const config = {
  port: Number(env('PORT', '37377')),
  get operator() {
    return effectiveOperator
  },
  set operator(value: typeof baselineOperator) {
    baselineOperator = value
    effectiveOperator = value
  },
  auth: {
    get internalApiToken(): string {
      return env('INTERNAL_API_TOKEN', '')
    },
    /** Origin the OAuth provider redirects back to. Empty means derive it from the request. */
    get publicOrigin(): string {
      return bareOrigin('AUTH_PUBLIC_ORIGIN', env('AUTH_PUBLIC_ORIGIN', ''))
    },
    /** Additional first-party API origins allowed to receive OAuth callback cookies. */
    get publicOrigins(): string[] {
      return env('AUTH_PUBLIC_ORIGINS', '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean)
        .map((origin) => bareOrigin('AUTH_PUBLIC_ORIGINS', origin))
    },
    /** Primary frontend origin kept for backwards compatibility. */
    get frontendOrigin(): string {
      return bareOrigin('AUTH_FRONTEND_ORIGIN', env('AUTH_FRONTEND_ORIGIN', ''))
    },
    /** Exact OAuth redirect origins; defaults to AUTH_FRONTEND_ORIGIN then CORS origins. */
    get frontendOrigins(): string[] {
      const configured = env('AUTH_FRONTEND_ORIGINS', '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean)
        .map((origin) => bareOrigin('AUTH_FRONTEND_ORIGINS', origin))
      const values =
        configured.length > 0 ? configured : [config.auth.frontendOrigin, ...config.corsOriginList]
      return [...new Set(values.filter((origin) => origin && origin !== '*'))]
    },
    get loginMethodsByOrigin(): readonly LoginOriginPolicy[] {
      const source = env('AUTH_LOGIN_METHODS_BY_ORIGIN', '{}')
      if (source !== loginMethodsSource) {
        let parsed: unknown
        try {
          parsed = JSON.parse(source)
        } catch {
          throw new Error('AUTH_LOGIN_METHODS_BY_ORIGIN must be valid JSON')
        }
        loginMethodsPolicies = parseLoginMethodsByOrigin(parsed)
        loginMethodsSource = source
      }
      const allowed = config.auth.frontendOrigins
      if (loginMethodsPolicies.some((policy) => !allowed.includes(policy.origin))) {
        throw new Error('AUTH_LOGIN_METHODS_BY_ORIGIN keys must be allowed frontend origins')
      }
      return loginMethodsPolicies
    },
  },
  oauth: {
    /** Provider secrets are read lazily so an operator can rotate them with a restart. */
    secret(name: string): string {
      return env(name, '')
    },
  },
  email: {
    resendApiKey: env('RESEND_API_KEY', ''),
    from: env('EMAIL_FROM', ''),
    codeSecret: env('EMAIL_CODE_SECRET', ''),
  },
  assertValid(): void {
    void config.auth.loginMethodsByOrigin
    void config.auth.publicOrigins
    // 多密钥格式不对就拒绝启动，别等到第一单才发现预算列表对不齐。
    // 直连没打开时这些变量不会被用到，不能因此挡住启动（关着的直连静默退回 sub2api）。
    if (config.gptDirect.enabled) configuredDirectKeys()
    assertOperatorRuntimePrerequisites(config.operator.capabilities, config)
    assertCredentialedCors(config.corsOrigins, config.operator.capabilities)
    if (config.analytics.posthog.apiKey) void config.analytics.posthog.apiHost
    if (config.worker.healthStaleAfterMs < config.worker.pollIntervalMs * 3) {
      throw new Error('WORKER_HEALTH_STALE_AFTER_MS must be at least three poll intervals')
    }
  },
  /**
   * 上游单 endpoint fallback：worker 默认走 `upstream.baseUrl + provider 派生路径`，
   * 适合所有 channels 共用同一上游网关（如自建反代）的部署。**不含版本段**
   * （/v1、/v1beta 由 upstream.ts 拼）。独立直连上游的 channel（如 agnes、grok）
   * 不走这里，见 upstream.ts 的 CHANNEL_ROUTE_STYLES（单源 channels.json）。
   */
  upstream: {
    baseUrl: env('UPSTREAM_BASE_URL', 'http://localhost:8080').replace(/\/+$/, ''),
    apiKey: env('UPSTREAM_API_KEY', ''),
    openaiApiKey: env('UPSTREAM_OPENAI_API_KEY', ''),
    claudeApiKey: env('UPSTREAM_CLAUDE_API_KEY', ''),
    geminiApiKey: env('UPSTREAM_GEMINI_API_KEY', ''),
    /**
     * 通用网关提供 sub2api 风格的异步图片任务端点。不能写进 channels.json：网关部署里
     * 那些 channel 的 baseUrl 只是名义地址，网关是哪一家只有 env 知道（见 apps/bff/CLAUDE.md）。
     */
    asyncImageTasks: booleanEnv('UPSTREAM_ASYNC_IMAGE_TASKS', false),
    /** GPT Image 2 的 Responses 主模型；留空保留网关原生 Images 协议。 */
    imageResponsesModel: env('UPSTREAM_IMAGE_RESPONSES_MODEL', ''),
    /**
     * Vertex 某张图退避用完仍 429 时改用哪个 Vertex 模型补这一张；设成 `off` 即不回落。
     * 只对同在 Vertex 渠道、当前上架的模型生效，按原单价结算，用户不多付（2026-10-29 Lite 429 事故）。
     */
    vertexRateLimitFallbackModel: env(
      'VERTEX_RATE_LIMIT_FALLBACK_MODEL',
      'gemini-nano-banana-2.1',
    ).trim(),
    /**
     * 从提交起（含排队）原模型最多占这么久，到点还没出的那几张直接改用回落模型，不再排原模型的队、
     * 不再等它的退避；回落也失败就按部分出图交付其余。之后任务级重试也不再整单重跑。
     * 默认 5 分钟：原模型一轮退避（30/60/120 秒）约 3.5 分钟加出图时间，5 分钟够它走完一轮；
     * 回落模型再走一轮约 4–5 分钟，整单仍落在渠道 600 秒超时与用户可接受的等待（约 10 分钟）之内
     * （2026-10-29 Lite 事故里一单拖过 10 分钟）。没配回落模型时不生效。
     */
    vertexFallbackAfterMs: positiveIntEnv('VERTEX_FALLBACK_AFTER_MS', 5 * 60 * 1000),
  },
  /**
   * GPT Image 的 OpenAI 直连通道（另一条是 UPSTREAM_BASE_URL 的 sub2api）。会员默认走直连，满了或不可用
   * 立刻切 sub2api；非会员走 sub2api，sub2api 熔断才借直连。见 lib/upstream/gpt-routing.ts。
   * 后台「直连」页存了密钥就只用那些。一把都没存时，先用 OPENAI_API_KEYS，再退回
   * OPENAI_API_KEY（含后台「上游密钥」里替换的那一把）和 GPT_DIRECT_MONTHLY_BUDGET_USD。
   * 没打开或一把密钥都没有时一律走 sub2api。
   */
  gptDirect: {
    get enabled() {
      return gptDirectSwitchOn()
    },
    baseUrl: env('GPT_DIRECT_BASE_URL', 'https://api.openai.com/v1').replace(/\/+$/, ''),
    get apiKey() {
      return env('OPENAI_API_KEY', '')
    },
    /** 可选：OpenAI-Organization 请求头。 */
    organization: env('OPENAI_ORG_ID', ''),
    /** 直连每月预算（美元）与封顶比例（%）。月按台北时间的自然月算。 */
    monthlyBudgetUsd: positiveIntEnv('GPT_DIRECT_MONTHLY_BUDGET_USD', 200),
    budgetPercent: positiveIntEnv('GPT_DIRECT_BUDGET_PERCENT', 100),
    /** 每百万 token 的美元价（输入文字、输入图片、输出图片），按上游回报的 usage 折算成本。 */
    priceInputTextPerMillion: positiveIntEnv('GPT_DIRECT_PRICE_INPUT_TEXT', 5),
    priceInputImagePerMillion: positiveIntEnv('GPT_DIRECT_PRICE_INPUT_IMAGE', 8),
    priceOutputPerMillion: positiveIntEnv('GPT_DIRECT_PRICE_OUTPUT', 30),
    /** 一条路发出请求后多久没结果就换另一条路重试一次（只换一次，总时限仍是硬超时）。 */
    attemptTimeoutMs: positiveIntEnv('GPT_DIRECT_ATTEMPT_TIMEOUT_MS', 150_000),
    sub2apiAttemptTimeoutMs: positiveIntEnv('GPT_SUB2API_ATTEMPT_TIMEOUT_MS', 240_000),
    /** sub2api 连续失败几次熔断、熔断多久后放一条试探。 */
    sub2apiBreakerFailures: positiveIntEnv('GPT_SUB2API_BREAKER_FAILURES', 5),
    sub2apiBreakerCooldownMs: positiveIntEnv('GPT_SUB2API_BREAKER_COOLDOWN_MS', 60_000),
  },
  /**
   * Gemini 直连（Vertex / Nano Banana）多密钥池与月度预算。
   * 后台存了密钥就只用后台清单；未存时退回 VERTEX_API_KEYS，再退回 VERTEX_API_KEY（含上游密钥页替换）
   * 加 GEMINI_DIRECT_MONTHLY_BUDGET_USD。月按台北时间自然月算。
   */
  geminiDirect: {
    monthlyBudgetUsd: positiveIntEnv('GEMINI_DIRECT_MONTHLY_BUDGET_USD', 200),
    budgetPercent: positiveIntEnv('GEMINI_DIRECT_BUDGET_PERCENT', 100),
    /** 单把 key 遇到 429 后切走并冷却的时长（毫秒）。 */
    cooldownMs: positiveIntEnv('GEMINI_DIRECT_COOLDOWN_MS', 60_000),
  },
  /**
   * GPT Image 2.6（flare / sunburst）单独的开关，默认关。开了之后：直连 key 可用时走
   * OpenAI 直连；没有启用 key、预算用尽或 key 被停用时，静态图走 sub2api。
   * GIF / SVG 仍只要直连。sub2api 的模型名默认与产品 id 相同，可用环境变量换。
   * SVG 必须带 svg.model，实测 gpt-6-sol 可用，用 GPT_IMAGE_26_SVG_MODEL 换。
   */
  gptImage26: {
    enabled: booleanEnv('GPT_IMAGE_26_ENABLED', false),
    svgModel: env('GPT_IMAGE_26_SVG_MODEL', 'gpt-6-sol'),
    sub2apiModels: {
      'gpt-image-2.6-flare': env(
        'GPT_IMAGE_26_SUB2API_FLARE',
        GPT_IMAGE_26_UPSTREAM_MODELS['gpt-image-2.6-flare'],
      ),
      'gpt-image-2.6-sunburst': env(
        'GPT_IMAGE_26_SUB2API_SUNBURST',
        GPT_IMAGE_26_UPSTREAM_MODELS['gpt-image-2.6-sunburst'],
      ),
    },
  },
  /**
   * 跨 worker 的上游调度配额（公开库 scheduler_buckets / scheduler_leases，按行锁抢）。每个环境各算各的。
   * 目前只管 GPT Image：OpenAI 直连与 sub2api 两条通道各有各的桶。见 lib/upstream/scheduler.ts。
   */
  scheduler: {
    /** 桶名前缀；几个环境共用一个库时用它隔开。 */
    namespace: env('SCHEDULER_NAMESPACE', 'default'),
    /** 心跳停了多久的租约算死掉、额度收回。 */
    leaseTtlMs: positiveIntEnv('SCHEDULER_LEASE_TTL_MS', 60_000),
    heartbeatMs: positiveIntEnv('SCHEDULER_HEARTBEAT_MS', 15_000),
    /** 上游回 429 后这个模型的桶停发多久。 */
    rateLimitCooldownMs: positiveIntEnv('SCHEDULER_RATE_LIMIT_COOLDOWN_MS', 60_000),
    gpt: {
      /** 直连每个模型每分钟最多发出的张数（Phase 0 实测 45 张/分钟未见 429，留余量取 16）。 */
      directImagesPerMinute: positiveIntEnv('GPT_DIRECT_IPM', 16),
      /** 直连同时在途的请求数，所有 GPT 模型合计。 */
      directConcurrency: positiveIntEnv('GPT_DIRECT_CONCURRENCY', 8),
      /** 直连整个组织每分钟张数，所有模型合计；0 = 不设这一层。 */
      directOrgImagesPerMinute: nonNegativeIntEnv('GPT_DIRECT_ORG_IPM', 0),
      /** 经 sub2api 同时在途的 GPT 请求数，本环境合计；0 = 不限。上游全局上限是 8。 */
      sub2apiConcurrency: nonNegativeIntEnv('GPT_SUB2API_CONCURRENCY', 8),
    },
  },
  agent: {
    /** 智能体的对话模型。没有默认值：`agent:chat` 要求运营显式配一个能跑工具循环的模型。 */
    model: env('AGENT_CHAT_MODEL', ''),
    /** 未登记在 thinking.config.json 的旧模型窗口；已登记模型从自身元数据取值。 */
    contextWindow: positiveIntEnv('AGENT_CHAT_CONTEXT_WINDOW', 128_000),
    // 未登记的自定义旧模型兜底；已登记模型以 models.config.json 为准。
    maxTokens: positiveIntEnv('AGENT_CHAT_MAX_TOKENS', 8_000),
    /** 上下文压缩的摘要模型。默认跟随对话模型，部署时建议单独配一个便宜档。 */
    summaryModel: env('AGENT_SUMMARY_MODEL', '') || env('AGENT_CHAT_MODEL', ''),
    /**
     * 下一句预测专用，不给摘要或搜索。留空跟随摘要模型，再没有才跟随对话模型。
     * 发布步骤使用 gpt-6-luna，与摘要、搜索分别配置。
     */
    followUpModel:
      env('AGENT_FOLLOWUP_MODEL', '') ||
      env('AGENT_SUMMARY_MODEL', '') ||
      env('AGENT_CHAT_MODEL', ''),
    /** 可覆盖摘要模型登记窗口；自定义摘要模型应显式填它的真实窗口。 */
    summaryContextWindow: env('AGENT_SUMMARY_CONTEXT_WINDOW', '')
      ? positiveIntEnv('AGENT_SUMMARY_CONTEXT_WINDOW', 16_000)
      : null,
    /**
     * 搜索工具那一次 Responses `web_search` 调用用的模型。搜索只要它读网页、列来源，
     * 不需要对话模型那一档，默认跟随摘要模型。
     */
    searchModel:
      env('AGENT_SEARCH_MODEL', '') ||
      env('AGENT_SUMMARY_MODEL', '') ||
      env('AGENT_CHAT_MODEL', ''),
    /** 生图工具用的模型。留空跟随内置 channel 的默认图片模型。 */
    imageModel: env('AGENT_IMAGE_MODEL', ''),
    /** 生视频工具用的模型。留空跟随内置 channel 的默认视频模型。 */
    videoModel: env('AGENT_VIDEO_MODEL', ''),
    /**
     * 修改范围提议（`proposeEditRegion`）与卡片上点选细化的服务端分割。
     * `AGENT_SEGMENTER_URL` 指向自建的 EdgeTAM 服务（deploy/segmenter），部署脚本在它跑起来时注入，
     * 没有它时卡片按智能体给的框兜底。不接任何第三方分割服务，用户原图不会因此发到外部。
     * `AGENT_SEGMENTATION_PROVIDER=off` 强制关闭服务端分割。
     */
    segmentation: {
      provider: env('AGENT_SEGMENTATION_PROVIDER', 'edgetam'),
      segmenterUrl: env('AGENT_SEGMENTER_URL', ''),
      /** 共享分割服务里本部署的缓存键前缀（部署时传项目名），各环境的图像编码互不复用。 */
      segmenterNamespace: env('AGENT_SEGMENTER_NAMESPACE', ''),
    },
  },
  databaseUrl: env('DATABASE_URL'),
  /**
   * 直连 PostgreSQL 地址（绕过 PgBouncer 事务连接池），供 session advisory lock 与迁移使用。
   * 未配置时回退 DATABASE_URL，保持未启用连接池时的零配置兼容。
   */
  directDatabaseUrl: env('DIRECT_DATABASE_URL', '') || env('DATABASE_URL'),
  /** 连接池上限与空闲回收，部署按角色设（deploy/compose.app.yaml）；worker 与 BFF 用各自的 application_name。 */
  databasePool: databasePoolFromEnv(process.env.APP_ROLE === 'worker' ? 'aip-worker' : 'aip-bff'),
  corsOrigins: env('CORS_ALLOWED_ORIGINS', '*'),
  /** Explicit origins from CORS_ALLOWED_ORIGINS; empty when the deployment allows any origin. */
  get corsOriginList(): string[] {
    if (config.corsOrigins === '*') return []
    return config.corsOrigins
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin && origin !== '*')
      .map((origin) => bareOrigin('CORS_ALLOWED_ORIGINS', origin))
  },
  staticDir: env('STATIC_DIR', '') || null,
  network: {
    clientIpSource,
  },
  /** 可选 channels.json 路径覆盖；缺省走 lib/channels.ts 的 defaultChannelsPath()。 */
  channelsFile: effectiveOperator.channelsFile ?? (env('CHANNELS_FILE', '') || null),
  objectStore: {
    get endpoint(): string {
      return env('S3_ENDPOINT')
    },
    get bucket(): string {
      return env('S3_BUCKET')
    },
    get accessKeyId(): string {
      return env('S3_ACCESS_KEY_ID')
    },
    get secretAccessKey(): string {
      return env('S3_SECRET_ACCESS_KEY')
    },
    get keyPrefix(): string {
      return normalizeKeyPrefix(process.env.S3_KEY_PREFIX)
    },
  },
  publicAssets: {
    /** Public inspiration assets use the same R2 account credentials but a separate bucket. */
    get bucket(): string {
      return env('PUBLIC_ASSET_BUCKET', '')
    },
    get baseUrl(): string {
      return env('PUBLIC_ASSET_BASE_URL', '').replace(/\/+$/, '')
    },
  },
  execution: {
    origin: executorOrigin,
  },
  analytics: {
    posthog: {
      get apiKey(): string {
        return env('POSTHOG_API_KEY', '')
      },
      get apiHost(): string {
        return bareOrigin('POSTHOG_HOST', env('POSTHOG_HOST', 'https://us.i.posthog.com'))
      },
      get environment(): string {
        return env('POSTHOG_ENVIRONMENT', '')
      },
    },
  },
  worker: {
    activationFile: process.env.WORKER_ACTIVATION_FILE?.trim() ?? '',
    get startPaused() {
      return workerStartsPaused && !(this.activationFile && existsSync(this.activationFile))
    },
    pollIntervalMs: workerPollIntervalMs,
    /** 调大要连带调大进程管理器的停机宽限（deploy/compose.app.yaml），否则先挨 SIGKILL。 */
    drainTimeoutMs: positiveIntEnv(
      'WORKER_DRAIN_TIMEOUT_MS',
      QUEUE_TIMEOUTS.SHUTDOWN_DRAIN_TIMEOUT_MS,
    ),
    healthPort: positiveIntEnv('WORKER_HEALTH_PORT', 37_379),
    healthStaleAfterMs: workerHealthStaleAfterMs,
    concurrency: {
      // 一次 n=4 请求仍由上游决定内部并行；独立任务默认允许并发，避免空队列时被单 worker 串行化。
      openaiCompat: positiveIntEnv('WORKER_OPENAI_CONCURRENCY', 4),
      gemini: positiveIntEnv('WORKER_GEMINI_CONCURRENCY', 4),
    },
    /**
     * 空闲时可用并发（弹性名额）总开关。关着时只按套餐的保证并发放行，与以前完全一样；
     * 开着时，套餐另配了「空闲时可用并发」的账号在服务器有余量、且没有别人排队时可以多跑。
     * 判定与防超发见 workers/idle-concurrency.ts。
     */
    idleConcurrencyEnabled: booleanEnv('WORKER_IDLE_CONCURRENCY_ENABLED', false),
  },
}

import { Elysia, t } from 'elysia'
import { config } from '../config'
import { tagResponseError } from '../lib/api-errors'
import { loadEntitlementPort } from '../lib/billing-ports'
import { isCapabilityEnabled } from '../lib/capabilities'
import {
  CLI_CLIENT_ID,
  createDeviceAuthorization,
  decideDeviceAuthorization,
  describeDeviceAuthorization,
  exchangeAuthorizationCode,
  exchangeDeviceCode,
  isPkceChallenge,
  type LoopbackRegistration,
  listCliConnections,
  parseCliRequestKey,
  parseLoopbackRedirect,
  refreshCliToken,
  revokeCliConnection,
  revokeCliToken,
} from '../lib/cli/auth'
import {
  cliApiEnabled,
  cliBoundary,
  createCliRateLimiter,
  requireScope,
  withMediaErrors,
} from '../lib/cli/boundary'
import { CliRequestError, cliSuccess } from '../lib/cli/envelope'
import {
  assertReferenceMedia,
  availableImageModels,
  CLI_PROMPT_MAX_CHARS,
  type CliImageRequestBody,
  defaultImageModelId,
  imageCapabilities,
  isMembershipUpgradeableRejection,
  normalizeImageRequest,
  previewImageRequest,
  probeAccountWalletAvailable,
  toSubmitRequest,
} from '../lib/cli/images'
import { cancelJob, getJob, JOB_LIST_MAX, listJobs, recordCliJob } from '../lib/cli/jobs'
import {
  artifactDownload,
  completeReferenceMedia,
  getArtifact,
  getMedia,
  listReferenceMedia,
  MEDIA_LIST_MAX,
  mediaDownload,
  reserveReferenceMedia,
} from '../lib/cli/media'
import {
  availableVideoModels,
  type CliVideoRequestBody,
  normalizeVideoRequest,
  previewVideoRequest,
  videoCapabilities,
} from '../lib/cli/videos'
import { log } from '../lib/logger'
import { resolveSubmissionMediaInputs } from '../lib/mediaInputs'
import { requireUser } from '../lib/user-auth'
import { sessionClientFromRequest } from '../lib/user-session'
import { type CreateQueueTaskOutcome, createQueueTask } from '../modules/execution'
import { cliVerificationOrigin, frontendOrigin } from './oauth'

/** CLI 低于这个版本时 `auth status` 报需要升级。 */
export const CLI_MIN_VERSION = '0.1.0'

/** 设备码与令牌端点不带凭据，按来源 IP 限流：轮询间隔 5 秒，一分钟 30 次足够。 */
const deviceStartLimiter = createCliRateLimiter({ maxRequests: 10, windowMs: 60_000 })
const tokenEndpointLimiter = createCliRateLimiter({ maxRequests: 30, windowMs: 60_000 })

function oauthJson(
  body: Record<string, unknown>,
  status = 200,
  headers: Record<string, string> = {},
) {
  const response = Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  })
  return status >= 400 ? tagResponseError(response, body.error) : response
}

function oauthUnavailable() {
  return oauthJson({ error: 'capability_unavailable' }, 404)
}

function limited(
  limiter: ReturnType<typeof createCliRateLimiter>,
  request: Request,
  peer: string | null,
): Response | null {
  const ip = sessionClientFromRequest(request, peer).ip ?? 'unknown'
  const result = limiter.check(ip)
  return result.allowed
    ? null
    : oauthJson({ error: 'slow_down' }, 429, { 'retry-after': String(result.retryAfterSeconds) })
}

const formClient = t.Object(
  { client_id: t.String({ maxLength: 64 }) },
  { additionalProperties: true },
)

/**
 * 不带 model 时按该账号能提交的第一个模型补上，与 `/v1/capabilities` 的 `default_model` 一致；
 * 要了 GIF / SVG 时挑第一个能直出该格式的。
 */
async function prepareImageRequest(userId: string, body: CliImageRequestBody) {
  const models = await availableImageModels()
  const model = body.model ?? (await defaultImageModelId(userId, models, body.output_format))
  return normalizeImageRequest(model === undefined ? body : { ...body, model }, models)
}

/**
 * RFC 8628 设备授权与 RFC 6749/7009 令牌端点。放在 /v1/oauth 下是为了走 API 错误处理，
 * 但它们不经过 Bearer 边界：调用方此时还没有令牌。能力在每个处理器里判断，不挂 app 级钩子。
 */
export const cliOAuthRoutes = new Elysia()
  .post(
    '/v1/oauth/device_authorization',
    async ({ body, request, server }) => {
      if (!cliApiEnabled()) return oauthUnavailable()
      const blocked = limited(
        deviceStartLimiter,
        request,
        server?.requestIP(request)?.address ?? null,
      )
      if (blocked) return blocked
      if (body.client_id !== CLI_CLIENT_ID) return oauthJson({ error: 'invalid_client' }, 401)
      // 本机回调登录：回调地址与 PKCE challenge 一起登记，缺一个或格式不对就拒绝。
      let loopback: LoopbackRegistration | null = null
      if (body.redirect_uri !== undefined || body.code_challenge !== undefined) {
        const redirectUri = parseLoopbackRedirect(body.redirect_uri ?? '')
        const challenge = body.code_challenge ?? ''
        if (!redirectUri || !isPkceChallenge(challenge) || body.code_challenge_method !== 'S256')
          return oauthJson({ error: 'invalid_request' }, 400)
        loopback = { redirectUri, codeChallenge: challenge }
      }
      const result = await createDeviceAuthorization(
        CLI_CLIENT_ID,
        `${cliVerificationOrigin(request)}/device`,
        loopback,
      )
      return result ? oauthJson({ ...result }) : oauthJson({ error: 'invalid_client' }, 401)
    },
    {
      body: t.Object(
        {
          client_id: t.String({ maxLength: 64 }),
          redirect_uri: t.Optional(t.String({ maxLength: 128 })),
          code_challenge: t.Optional(t.String({ maxLength: 128 })),
          code_challenge_method: t.Optional(t.String({ maxLength: 16 })),
        },
        { additionalProperties: true },
      ),
    },
  )
  .post(
    '/v1/oauth/token',
    async ({ body, request, server }) => {
      if (!cliApiEnabled()) return oauthUnavailable()
      const blocked = limited(
        tokenEndpointLimiter,
        request,
        server?.requestIP(request)?.address ?? null,
      )
      if (blocked) return blocked
      if (body.client_id !== CLI_CLIENT_ID) return oauthJson({ error: 'invalid_client' }, 401)
      // 扩展参数：CLI 换令牌前持久保存的请求标识，用于响应丢失后的重试恢复（ADR 0031）。
      const requestKey = body.request_id === undefined ? null : parseCliRequestKey(body.request_id)
      if (body.request_id !== undefined && !requestKey)
        return oauthJson({ error: 'invalid_request' }, 400)
      const { userAgent } = sessionClientFromRequest(
        request,
        server?.requestIP(request)?.address ?? null,
      )
      const result =
        body.grant_type === 'urn:ietf:params:oauth:grant-type:device_code' && body.device_code
          ? await exchangeDeviceCode(body.device_code, CLI_CLIENT_ID, requestKey, userAgent)
          : body.grant_type === 'refresh_token' && body.refresh_token
            ? await refreshCliToken(body.refresh_token, CLI_CLIENT_ID, requestKey, userAgent)
            : body.grant_type === 'authorization_code' &&
                body.code &&
                body.code_verifier &&
                body.redirect_uri
              ? await exchangeAuthorizationCode(
                  body.code,
                  body.code_verifier,
                  body.redirect_uri,
                  CLI_CLIENT_ID,
                  requestKey,
                  userAgent,
                )
              : null
      if (!result) return oauthJson({ error: 'unsupported_grant_type' }, 400)
      return result.ok ? oauthJson({ ...result.tokens }) : oauthJson({ error: result.error }, 400)
    },
    {
      body: t.Object({
        client_id: t.String({ maxLength: 64 }),
        grant_type: t.String({ maxLength: 128 }),
        device_code: t.Optional(t.String({ maxLength: 256 })),
        refresh_token: t.Optional(t.String({ maxLength: 256 })),
        request_id: t.Optional(t.String({ maxLength: 64 })),
        code: t.Optional(t.String({ maxLength: 128 })),
        code_verifier: t.Optional(t.String({ maxLength: 128 })),
        redirect_uri: t.Optional(t.String({ maxLength: 128 })),
      }),
    },
  )
  .post(
    '/v1/oauth/revoke',
    async ({ body, request, server }) => {
      if (!cliApiEnabled()) return oauthUnavailable()
      const blocked = limited(
        tokenEndpointLimiter,
        request,
        server?.requestIP(request)?.address ?? null,
      )
      if (blocked) return blocked
      if (body.client_id !== CLI_CLIENT_ID) return oauthJson({ error: 'invalid_client' }, 401)
      await revokeCliToken(body.token, CLI_CLIENT_ID)
      return oauthJson({})
    },
    {
      body: t.Object({
        client_id: t.String({ maxLength: 64 }),
        token: t.String({ maxLength: 256 }),
      }),
    },
  )

/**
 * 确认请求只接受本站前端发出的：显式配置的前端与 CORS 来源，或（同源部署没有配置时）
 * BFF 自己的来源。跨站伪造要靠受害者的浏览器发请求，而浏览器既不让页面改 Origin，
 * 也不会跨站带上自定义的转发头，所以这个回退不给攻击者留口子。
 */
function trustedOrigin(request: Request): boolean {
  const origin = request.headers.get('origin')
  if (!origin) return false
  const configured = [config.auth.frontendOrigin, ...config.corsOriginList].filter(Boolean)
  return configured.length ? configured.includes(origin) : origin === frontendOrigin(request)
}

const userCodeQuery = t.Object({ user_code: t.String({ minLength: 1, maxLength: 32 }) })

/** 网站确认页与账号设置用：走网站登录态，不认 CLI 令牌。 */
export const cliAccountRoutes = new Elysia()
  .use(requireUser)
  .get(
    '/api/cli/device',
    async ({ authUser, query, status }) => {
      if (!cliApiEnabled()) return status(404, { error: 'capability_unavailable' })
      if (!authUser) return status(401, { error: 'unauthorized' })
      const pending = await describeDeviceAuthorization(query.user_code)
      return pending ? pending : status(404, { error: 'invalid_code' })
    },
    { query: userCodeQuery },
  )
  .post(
    '/api/cli/device',
    async ({ authUser, body, request, status }) => {
      if (!cliApiEnabled()) return status(404, { error: 'capability_unavailable' })
      if (!authUser) return status(401, { error: 'unauthorized' })
      // 授权一条 CLI 连接只接受来自本站前端的请求；Cookie 的 SameSite 之外再核一次来源。
      if (!trustedOrigin(request)) return status(403, { error: 'forbidden_origin' })
      const changed = await decideDeviceAuthorization(
        body.user_code,
        authUser.id,
        body.decision === 'approve' ? 'approved' : 'denied',
        body.loopback === true,
      )
      if (!changed.ok) return status(404, { error: 'invalid_code' })
      return changed.redirectTo ? { ok: true, redirect_to: changed.redirectTo } : { ok: true }
    },
    {
      body: t.Object({
        user_code: t.String({ minLength: 1, maxLength: 32 }),
        decision: t.Union([t.Literal('approve'), t.Literal('deny')]),
        loopback: t.Optional(t.Boolean()),
      }),
    },
  )
  .get('/api/me/cli-connections', async ({ authUser, status }) => {
    if (!cliApiEnabled()) return status(404, { error: 'capability_unavailable' })
    if (!authUser) return status(401, { error: 'unauthorized' })
    return { connections: await listCliConnections(authUser.id) }
  })
  .delete(
    '/api/me/cli-connections/:id',
    async ({ authUser, params, status }) => {
      if (!cliApiEnabled()) return status(404, { error: 'capability_unavailable' })
      if (!authUser) return status(401, { error: 'unauthorized' })
      return (await revokeCliConnection(authUser.id, params.id))
        ? { ok: true }
        : status(404, { error: 'not_found' })
    },
    { params: t.Object({ id: t.String({ minLength: 1, maxLength: 64 }) }) },
  )

const imageRequestFields = {
  prompt: t.String({ minLength: 1, maxLength: CLI_PROMPT_MAX_CHARS }),
  model: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
  aspect_ratio: t.Optional(t.String({ minLength: 1, maxLength: 16 })),
  image_size: t.Optional(t.String({ minLength: 1, maxLength: 8 })),
  quality: t.Optional(t.String({ minLength: 1, maxLength: 16 })),
  reference_media_ids: t.Optional(t.Array(t.String({ format: 'uuid' }), { maxItems: 16 })),
  count: t.Optional(t.Literal(1)),
  max_credits: t.Optional(t.Integer({ minimum: 0, maximum: 1_000_000_000 })),
  // 模型直出的动图与矢量图；取值与限制由 normalizeImageRequest 按网站规则校验。
  output_format: t.Optional(t.String({ minLength: 1, maxLength: 16 })),
  frame_count: t.Optional(t.Integer({ minimum: 0, maximum: 1000 })),
  frame_duration_ms: t.Optional(t.Integer({ minimum: 0, maximum: 100_000 })),
  frame_size: t.Optional(t.String({ minLength: 1, maxLength: 16 })),
}
const videoRequestFields = {
  prompt: t.String({ minLength: 1, maxLength: CLI_PROMPT_MAX_CHARS }),
  model: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
  duration_seconds: t.Optional(t.Integer({ minimum: 1, maximum: 60 })),
  aspect_ratio: t.Optional(t.String({ minLength: 1, maxLength: 16 })),
  resolution: t.Optional(t.String({ minLength: 1, maxLength: 16 })),
  first_frame_media_id: t.Optional(t.String({ format: 'uuid' })),
  last_frame_media_id: t.Optional(t.String({ format: 'uuid' })),
  reference_media_ids: t.Optional(t.Array(t.String({ format: 'uuid' }), { maxItems: 16 })),
  max_credits: t.Optional(t.Integer({ minimum: 0, maximum: 1_000_000_000 })),
}
const idempotencyKey = t.String({ minLength: 8, maxLength: 64, pattern: '^[A-Za-z0-9_.:-]+$' })
const idParams = t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) })
const pageQuery = (max: number) =>
  t.Object({
    limit: t.Optional(t.Integer({ minimum: 1, maximum: max })),
    cursor: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
  })

async function resolveCliAccountBilling(userId: string) {
  if (!isCapabilityEnabled('billing:credits')) {
    return {
      billingEnabled: false,
      summary: undefined,
      unmetered: false,
      walletAvailable: false,
      canPurchaseUpgrade: false,
    }
  }
  const summary = await (await loadEntitlementPort()).accountSummary?.({
    userId,
    now: Date.now(),
  })
  const unmetered = summary?.unmetered === true
  const walletAvailable = unmetered ? false : await probeAccountWalletAvailable(userId)
  return {
    billingEnabled: true,
    summary,
    unmetered,
    walletAvailable,
    canPurchaseUpgrade: Boolean(summary && walletAvailable && !summary.isMember),
  }
}

async function membershipUpgradeOptions(
  request: Request,
  user: { readonly id: string; readonly username: string },
  upgradeableByMembership: boolean,
) {
  if (!upgradeableByMembership) return undefined
  const { canPurchaseUpgrade } = await resolveCliAccountBilling(user.id)
  if (!canPurchaseUpgrade) return undefined
  return {
    details: {
      upgrade_url: `${cliVerificationOrigin(request)}/pricing`,
      account: user.username,
    },
  }
}

async function prepareVideoRequest(body: CliVideoRequestBody) {
  const models = await availableVideoModels()
  return normalizeVideoRequest(body, models)
}

async function mapCliQueueOutcome(
  outcome: CreateQueueTaskOutcome,
  context: {
    readonly cli: {
      readonly id: string
      readonly user: { readonly id: string; readonly username: string }
    }
    readonly request: Request
    readonly requestHash: string
    readonly adjustments: readonly unknown[]
    readonly upgradeableByMembership: boolean
  },
) {
  const { cli, request, requestHash, adjustments, upgradeableByMembership } = context
  switch (outcome.kind) {
    case 'created':
    case 'duplicate_submission': {
      await recordCliJob(outcome.taskId, cli.user.id, cli.id).catch((err: unknown) =>
        log.warn({ event: 'cli.job_record_failed', err }, 'cli job attribution failed'),
      )
      return cliSuccess({
        job: await getJob(cli.user.id, outcome.taskId),
        request_hash: requestHash,
        adjustments,
      })
    }
    case 'idempotency_mismatch':
    case 'idempotency_conflict':
      throw new CliRequestError('IDEMPOTENCY_CONFLICT')
    case 'invalid_prompt':
      throw new CliRequestError('INVALID_REQUEST', { message: 'prompt is required' })
    case 'invalid_image_request':
      throw new CliRequestError('INVALID_REQUEST', { message: outcome.message })
    case 'model_unavailable':
      throw new CliRequestError('MODEL_UNAVAILABLE', { message: outcome.message })
    case 'invalid_input_image':
      throw new CliRequestError('INVALID_REQUEST', { message: 'a reference image is invalid' })
    case 'authentication_required':
      throw new CliRequestError('UNAUTHENTICATED')
    case 'private_billing_denied':
      throw new CliRequestError(
        'PLAN_REQUIRED',
        await membershipUpgradeOptions(request, cli.user, upgradeableByMembership),
      )
    case 'metering_denied':
      throw new CliRequestError(
        outcome.reason === '4k_subscription_required' ? 'PLAN_REQUIRED' : 'FORBIDDEN',
        outcome.reason === '4k_subscription_required'
          ? await membershipUpgradeOptions(request, cli.user, true)
          : undefined,
      )
    case 'insufficient_credits':
      throw new CliRequestError('INSUFFICIENT_CREDITS', {
        details: {
          required: outcome.required,
          available: outcome.available,
          ...(isCapabilityEnabled('billing:credits')
            ? {
                top_up_url: `${cliVerificationOrigin(request)}/pricing`,
                account: cli.user.username,
              }
            : {}),
        },
      })
    case 'max_credits_exceeded':
      throw new CliRequestError('MAX_CREDITS_EXCEEDED', {
        details: { required: outcome.required, max_credits: outcome.maxCredits },
      })
    case 'price_unavailable':
      throw new CliRequestError('MODEL_UNAVAILABLE')
    case 'quota_exceeded':
      // Not a busy signal: retrying cannot help before `reset_at`.
      throw new CliRequestError('QUOTA_EXCEEDED', {
        details: { reset_at: outcome.quota.reset_at },
      })
    case 'object_storage_error':
      throw new CliRequestError('TEMPORARILY_UNAVAILABLE')
    default: {
      const unhandled: never = outcome
      throw new Error(`unhandled queue outcome ${JSON.stringify(unhandled)}`)
    }
  }
}

/** 外部 CLI 接口。只有这一组用 Bearer 边界，网站的 /v1/queue 协议不受影响。 */
export const cliApiRoutes = new Elysia()
  .use(cliBoundary())
  .get('/v1/me', async ({ cli }) => {
    const { summary, unmetered, walletAvailable } = await resolveCliAccountBilling(cli.user.id)
    return cliSuccess({
      account: { id: cli.user.id, username: cli.user.username, nickname: cli.user.nickname },
      credits: walletAvailable ? (summary?.credits ?? null) : null,
      member: summary?.isMember ?? null,
      ...(unmetered ? { unmetered: true } : {}),
      scopes: cli.scopes,
      min_cli_version: CLI_MIN_VERSION,
    })
  })
  .get('/v1/capabilities', async ({ cli }) => {
    const [images, videos] = await Promise.all([
      imageCapabilities(cli.user.id),
      videoCapabilities(cli.user.id),
    ])
    return cliSuccess({ ...images, ...videos })
  })
  .post(
    '/v1/image-jobs/validate',
    async ({ cli, body, request }) => {
      requireScope(cli, 'images:write')
      const prepared = await prepareImageRequest(cli.user.id, body)
      await assertReferenceMedia(cli.user.id, prepared.normalized.reference_media_ids)
      const submit = toSubmitRequest(prepared)
      const preview = await previewImageRequest(cli.user.id, prepared, submit)
      if (preview.planRequired) {
        throw new CliRequestError(
          'PLAN_REQUIRED',
          await membershipUpgradeOptions(
            request,
            cli.user,
            isMembershipUpgradeableRejection(prepared, submit),
          ),
        )
      }
      if (preview.meteringDeniedReason) {
        throw new CliRequestError(
          preview.meteringDeniedReason === '4k_subscription_required'
            ? 'PLAN_REQUIRED'
            : 'FORBIDDEN',
          preview.meteringDeniedReason === '4k_subscription_required'
            ? await membershipUpgradeOptions(request, cli.user, true)
            : undefined,
        )
      }
      const estimated = preview.quote?.estimated_credits
      if (body.max_credits !== undefined && estimated !== undefined && estimated > body.max_credits)
        throw new CliRequestError('MAX_CREDITS_EXCEEDED', {
          details: { required: estimated, max_credits: body.max_credits },
        })
      return cliSuccess({
        normalized: prepared.normalized,
        request_hash: prepared.requestHash,
        adjustments: prepared.adjustments,
        quote: preview.quote,
        creates_job: false,
      })
    },
    { body: t.Object(imageRequestFields, { additionalProperties: false }) },
  )
  .post(
    '/v1/image-jobs',
    async ({ cli, body, request }) => {
      requireScope(cli, 'images:write')
      const prepared = await prepareImageRequest(cli.user.id, body)
      await assertReferenceMedia(cli.user.id, prepared.normalized.reference_media_ids)
      const submit = toSubmitRequest(prepared)
      const { inputImages, preArchived } = await withMediaErrors(() =>
        resolveSubmissionMediaInputs(cli.user.id, submit.input_images, {
          masked: false,
          signal: request.signal,
          allowZeroCopy: isCapabilityEnabled('accounts:sync'),
        }),
      )
      const outcome = await createQueueTask({
        entry: 'cli-strict',
        provider: prepared.model.provider,
        model: prepared.model.id,
        userId: cli.user.id,
        strictImageRequest: true,
        promptShaping: { originalPrompt: prepared.normalized.prompt },
        ...(body.max_credits === undefined ? {} : { maxCredits: body.max_credits }),
        ...(preArchived?.size ? { preArchivedInputs: preArchived } : {}),
        request: {
          ...submit,
          ...(inputImages ? { input_images: inputImages } : {}),
          client_request_id: body.idempotency_key,
        },
      })
      return mapCliQueueOutcome(outcome, {
        cli,
        request,
        requestHash: prepared.requestHash,
        adjustments: prepared.adjustments,
        upgradeableByMembership: isMembershipUpgradeableRejection(prepared, submit),
      })
    },
    {
      body: t.Object(
        { ...imageRequestFields, idempotency_key: idempotencyKey },
        { additionalProperties: false },
      ),
    },
  )
  .post(
    '/v1/video-jobs/validate',
    async ({ cli, body }) => {
      if (!isCapabilityEnabled('generation:video'))
        throw new CliRequestError('CAPABILITY_UNAVAILABLE', {
          message: 'Video generation is unavailable',
        })
      requireScope(cli, 'images:write')
      const prepared = await prepareVideoRequest(body)
      await assertReferenceMedia(cli.user.id, prepared.inputMediaIds)
      const preview = await previewVideoRequest(cli.user.id, prepared)
      if (preview.meteringDeniedReason) {
        throw new CliRequestError('FORBIDDEN')
      }
      const estimated = preview.quote?.estimated_credits
      if (body.max_credits !== undefined && estimated !== undefined && estimated > body.max_credits)
        throw new CliRequestError('MAX_CREDITS_EXCEEDED', {
          details: { required: estimated, max_credits: body.max_credits },
        })
      return cliSuccess({
        normalized: prepared.normalized,
        request_hash: prepared.requestHash,
        adjustments: prepared.adjustments,
        quote: preview.quote,
        creates_job: false,
      })
    },
    { body: t.Object(videoRequestFields, { additionalProperties: false }) },
  )
  .post(
    '/v1/video-jobs',
    async ({ cli, body, request }) => {
      if (!isCapabilityEnabled('generation:video'))
        throw new CliRequestError('CAPABILITY_UNAVAILABLE', {
          message: 'Video generation is unavailable',
        })
      requireScope(cli, 'images:write')
      const prepared = await prepareVideoRequest(body)
      await assertReferenceMedia(cli.user.id, prepared.inputMediaIds)
      const rawInputs = prepared.inputMediaIds.length
        ? prepared.inputMediaIds.map((id) => `aip-media:${id}`)
        : undefined
      const { inputImages, preArchived } = await withMediaErrors(() =>
        resolveSubmissionMediaInputs(cli.user.id, rawInputs, {
          masked: false,
          signal: request.signal,
          allowZeroCopy: isCapabilityEnabled('accounts:sync'),
        }),
      )
      const outcome = await createQueueTask({
        entry: 'cli-strict',
        provider: prepared.model.provider,
        model: prepared.model.id,
        userId: cli.user.id,
        strictImageRequest: true,
        video: prepared.video,
        ...(body.max_credits === undefined ? {} : { maxCredits: body.max_credits }),
        ...(preArchived?.size ? { preArchivedInputs: preArchived } : {}),
        request: {
          prompt: prepared.normalized.prompt,
          n: 1,
          ...(inputImages ? { input_images: inputImages } : {}),
          client_request_id: body.idempotency_key,
        },
      })
      return mapCliQueueOutcome(outcome, {
        cli,
        request,
        requestHash: prepared.requestHash,
        adjustments: prepared.adjustments,
        upgradeableByMembership: false,
      })
    },
    {
      body: t.Object(
        { ...videoRequestFields, idempotency_key: idempotencyKey },
        { additionalProperties: false },
      ),
    },
  )
  .get(
    '/v1/jobs',
    async ({ cli, query }) => {
      requireScope(cli, 'images:read')
      return cliSuccess(
        await listJobs(cli.user.id, {
          limit: query.limit ?? 20,
          ...(query.cursor ? { cursor: query.cursor } : {}),
          ...(query.idempotency_key ? { idempotencyKey: query.idempotency_key } : {}),
        }),
      )
    },
    {
      query: t.Object({
        limit: t.Optional(t.Integer({ minimum: 1, maximum: JOB_LIST_MAX })),
        cursor: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        idempotency_key: t.Optional(idempotencyKey),
      }),
    },
  )
  .get(
    '/v1/jobs/:id',
    async ({ cli, params }) => {
      requireScope(cli, 'images:read')
      return cliSuccess(await getJob(cli.user.id, params.id))
    },
    { params: idParams },
  )
  .post(
    '/v1/jobs/:id/cancel',
    async ({ cli, params }) => {
      requireScope(cli, 'images:write')
      return cliSuccess(await cancelJob(cli.user.id, params.id))
    },
    { params: idParams },
  )
  .post(
    '/v1/media',
    async ({ cli, body }) => {
      requireScope(cli, 'media:write')
      return cliSuccess(await withMediaErrors(() => reserveReferenceMedia(cli.user.id, body)))
    },
    {
      body: t.Object(
        {
          sha256: t.String({ pattern: '^[a-f0-9]{64}$' }),
          bytes: t.Integer({ minimum: 1 }),
          content_type: t.Union([
            t.Literal('image/png'),
            t.Literal('image/jpeg'),
            t.Literal('image/webp'),
          ]),
        },
        { additionalProperties: false },
      ),
    },
  )
  .post(
    '/v1/media/:id/complete',
    async ({ cli, params }) => {
      requireScope(cli, 'media:write')
      return cliSuccess(await withMediaErrors(() => completeReferenceMedia(cli.user.id, params.id)))
    },
    { params: idParams },
  )
  .get(
    '/v1/media',
    async ({ cli, query }) => {
      requireScope(cli, 'media:read')
      return cliSuccess(
        await listReferenceMedia(cli.user.id, {
          limit: query.limit ?? 20,
          ...(query.cursor ? { cursor: query.cursor } : {}),
        }),
      )
    },
    { query: pageQuery(MEDIA_LIST_MAX) },
  )
  .get(
    '/v1/media/:id',
    async ({ cli, params }) => {
      requireScope(cli, 'media:read')
      return cliSuccess(await withMediaErrors(() => getMedia(cli.user.id, params.id)))
    },
    { params: idParams },
  )
  .get(
    '/v1/media/:id/download',
    async ({ cli, params }) => {
      requireScope(cli, 'media:read')
      return cliSuccess(await withMediaErrors(() => mediaDownload(cli.user.id, params.id)))
    },
    { params: idParams },
  )
  .get(
    '/v1/artifacts/:id',
    async ({ cli, params }) => {
      requireScope(cli, 'images:read')
      return cliSuccess(await getArtifact(cli.user.id, params.id))
    },
    { params: idParams },
  )
  .get(
    '/v1/artifacts/:id/download',
    async ({ cli, params }) => {
      requireScope(cli, 'images:read')
      return cliSuccess(await artifactDownload(cli.user.id, params.id))
    },
    { params: idParams },
  )

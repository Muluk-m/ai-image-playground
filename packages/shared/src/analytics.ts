/** Only these scalar fields cross the product analytics boundary. No request bodies or free text. */
const order = {
  order_id: 'string',
  order_kind: 'string',
  plan_id: 'string',
  period_months: 'number',
  amount_cents: 'number',
  recharge_credits: 'number',
} as const
const terminal = {
  task_id: 'string',
  model: 'string',
  media_type: 'string',
  is_agent: 'boolean',
  upstream_invocation_count: 'number',
  duration_ms: 'number',
  before_last_claim_ms: 'number',
  last_attempt_ms: 'number',
} as const
const request = { generation_id: 'string', client_request_id: 'string', surface: 'string' } as const
const work = { task_id: 'string', media_type: 'string' } as const
const canvasTiming = { node_count: 'number', edge_count: 'number', duration_ms: 'number' } as const
const mediaTiming = {
  bypass_count: 'number',
  direct_headers_ms: 'number',
  direct_first_byte_ms: 'number',
  direct_ms: 'number',
  direct_failure: 'string',
  direct_status: 'number',
  proxy_headers_ms: 'number',
  proxy_first_byte_ms: 'number',
  proxy_ms: 'number',
  proxy_attempts: 'number',
  preview_source: 'string',
  preview_ms: 'number',
} as const
export const ANALYTICS_EVENTS = {
  server: {
    cli_device_connected: { grant: 'string' },
    mcp_tool_invoked: { tool: 'string', succeeded: 'boolean', duration_ms: 'number' },
    user_signed_up: { method: 'string', oauth_provider: 'string', has_referral: 'boolean' },
    user_logged_in: { method: 'string', oauth_provider: 'string' },
    generation_submitted: {
      client_request_id: 'string',
      task_id: 'string',
      model: 'string',
      provider: 'string',
      media_type: 'string',
      entry: 'string',
      is_agent: 'boolean',
      in_project: 'boolean',
      input_image_count: 'number',
      has_mask: 'boolean',
      output_count: 'number',
      size: 'string',
      quality: 'string',
      credits_reserved: 'number',
    },
    generation_completed: {
      ...terminal,
      output_count: 'number',
      credits_charged: 'number',
      // 上游回执里的实际值；请求写 auto 时只有这里看得出真正用了哪一档。
      actual_size: 'string',
      actual_quality: 'string',
    },
    generation_failed: {
      ...terminal,
      error_type: 'string',
      upstream_status: 'number',
      credits_charged: 'number',
    },
    generation_cancelled: { ...terminal, cancel_reason: 'string' },
    agent_message_sent: {
      conversation_id: 'string',
      outcome: 'string',
      surface: 'string',
      experience: 'string',
      mode: 'string',
      reference_count: 'number',
      has_canvas: 'boolean',
      production: 'boolean',
      clarification_answer: 'boolean',
      text_length_bucket: 'string',
    },
    order_created: order,
    order_payment_claimed: order,
    order_paid: { ...order, subscription_action: 'string' },
  },
  web: {
    website_cta_clicked: { page: 'string', locale: 'string', placement: 'string' },
    image_edit_action_used: { action: 'string', surface: 'string' },
    pricing_viewed: { surface: 'string' },
    login_prompt_shown: { reason: 'string' },
    workspace_ready: {
      duration_ms: 'number',
      runtime_config_ms: 'number',
      modules_ms: 'number',
      capabilities_ms: 'number',
      account_ms: 'number',
      account_data_ms: 'number',
      workspace_ms: 'number',
    },
    canvas_ready: canvasTiming,
    canvas_interaction: { ...canvasTiming, action: 'string' },
    viewer_image_loaded: { viewer: 'string', preview: 'boolean', duration_ms: 'number' },
    composer_ready: {
      duration_ms: 'number',
      has_prompt: 'boolean',
      input_image_count: 'number',
      restoring: 'boolean',
      send_ready: 'boolean',
      guard_blocked: 'boolean',
    },
    composer_draft_restored: {
      duration_ms: 'number',
      restore_ms: 'number',
      input_image_count: 'number',
      missing_count: 'number',
      read_error_count: 'number',
      has_mask: 'boolean',
    },
    composer_send_ready: {
      duration_ms: 'number',
      wait_ms: 'number',
      had_prompt: 'boolean',
      input_image_count: 'number',
      mode: 'string',
    },
    composer_submitted: {
      generation_id: 'string',
      surface: 'string',
      model: 'string',
      variant_count: 'number',
      output_count: 'number',
      input_image_count: 'number',
      has_mask: 'boolean',
    },
    submit_blocked: { reason_code: 'string', surface: 'string', model: 'string' },
    generation_requested: request,
    generation_accepted: {
      ...request,
      task_id: 'string',
      submit_ms: 'number',
      upload_ms: 'number',
      upload_cache_hits: 'number',
      upload_promoted: 'number',
    },
    generation_unacknowledged: {
      ...request,
      reason_code: 'string',
      submit_ms: 'number',
      upload_ms: 'number',
      upload_cache_hits: 'number',
      upload_promoted: 'number',
    },
    generation_media_fetched: {
      ...mediaTiming,
      task_id: 'string',
      fetch_ms: 'number',
      output_count: 'number',
      direct_count: 'number',
      fallback_count: 'number',
      output_bytes: 'number',
    },
    generation_delivery_failed: {
      ...mediaTiming,
      task_id: 'string',
      fetch_ms: 'number',
      stage: 'string',
    },
    generation_delivered: { task_id: 'string', surface: 'string', wait_ms: 'number' },
    output_downloaded: { count: 'number', failed_count: 'number' },
    output_reused: { action: 'string' },
    inspiration_cover_fallback: { item_id: 'string', outcome: 'string' },
    generation_result_visible: {
      task_id: 'string',
      surface: 'string',
      preview: 'boolean',
      before_fetch_complete: 'boolean',
      delivery_ms: 'number',
      duration_ms: 'number',
      render_ms: 'number',
      render_foreground_ms: 'number',
      render_hidden_ms: 'number',
      thumbnail_ms: 'number',
      thumbnail_worker: 'boolean',
    },
    work_reused: work,
    work_downloaded: { ...work, output_count: 'number' },
  },
} as const

type Catalog = typeof ANALYTICS_EVENTS
type Scalars = { string: string; number: number; boolean: boolean }
export type AnalyticsEvent<S extends keyof Catalog> = {
  [E in keyof Catalog[S]]: {
    event: E
    properties: {
      [K in keyof Catalog[S][E]]?: Scalars[Catalog[S][E][K] & keyof Scalars] | null
    }
  }
}[keyof Catalog[S]]

export function analyticsProperties(input: AnalyticsEvent<'web'> | AnalyticsEvent<'server'>) {
  const shape: Readonly<Record<string, string>> =
    input.event in ANALYTICS_EVENTS.web
      ? ANALYTICS_EVENTS.web[input.event as keyof Catalog['web']]
      : ANALYTICS_EVENTS.server[input.event as keyof Catalog['server']]
  const result: Record<string, string | number | boolean | null> = {}
  for (const [key, value] of Object.entries(input.properties)) {
    if (!Object.prototype.hasOwnProperty.call(shape, key)) continue
    if (value !== null && typeof value !== shape[key]) continue
    if (typeof value === 'number' && !Number.isFinite(value)) continue
    if (typeof value === 'string' && value.length > 128) continue
    result[key] = value
  }
  return result
}

export function analyticsLengthBucket(length: number): string {
  if (!Number.isFinite(length) || length <= 0) return '0'
  if (length <= 20) return '1-20'
  if (length <= 100) return '21-100'
  if (length <= 500) return '101-500'
  if (length <= 2000) return '501-2000'
  return '2000+'
}

export function isAnalyticsProjectKey(value: string): boolean {
  return /^phc_[A-Za-z0-9]{20,80}$/.test(value)
}

export function normalizeAnalyticsHost(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    )
      return null
    return url.origin
  } catch {
    return null
  }
}

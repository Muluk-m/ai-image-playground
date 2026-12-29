import { afterEach, expect, it, mock } from 'bun:test'

process.env.PORT = '0'
process.env.DATABASE_URL = 'postgres://unused/unused'
process.env.UPSTREAM_BASE_URL = 'http://gateway.test'
process.env.UPSTREAM_API_KEY = 'fixture-key'
process.env.OPERATOR_CONFIG_FILE = ''
process.env.LOG_LEVEL = 'silent'

let meteringHangs = false

mock.module('../../lib/billing-ports', () => ({
  loadMeteringPort: async () => ({
    taskCredits: async ({ taskIds }: { taskIds: readonly string[] }) => {
      if (meteringHangs) await new Promise(() => {})
      return Object.fromEntries(taskIds.map((id) => [id, 42]))
    },
  }),
}))

const analytics = await import('../../lib/analytics')
const generation = await import('../../lib/generation-analytics')
const { config } = await import('../../config')
const operator = config.operator

const KEY = 'phc_testProjectKey0123456789abcdefABCDEF'

function enable() {
  const batches: Array<Array<Record<string, any>>> = []
  analytics._resetAnalyticsForTesting({
    env: { POSTHOG_API_KEY: KEY, POSTHOG_ENVIRONMENT: 'test' },
    fetch: async (_url, init) => {
      batches.push(JSON.parse(String(init.body)).batch)
      return new Response('{}')
    },
  })
  config.operator = {
    ...operator,
    capabilities: { ...operator.capabilities, 'analytics:product': true },
  }
  return batches
}

afterEach(() => {
  meteringHangs = false
  config.operator = operator
  analytics._resetAnalyticsForTesting()
})

const finished = {
  taskId: 'task-1',
  taskKind: 'queue',
  agentConversationId: null,
  agentTurnId: null,
  userId: 'user-1',
  model: 'gpt-image-2',
  completedAt: 10_000,
  submittedAt: 1_000,
  startedAt: 4_000,
  upstreamInvocationCount: 1,
  meteringMode: 'credits' as const,
  media: [
    { role: 'input' as const, position: 0, mediaId: 'm0' },
    { role: 'output' as const, position: 0, mediaId: 'm1' },
    { role: 'output' as const, position: 1, mediaId: 'm2' },
  ],
}

it('reports completion with durations, outputs and the charged credits', async () => {
  const batches = enable()
  generation.captureGenerationFinished({ ...finished, status: 'completed' })
  await Bun.sleep(5)
  await analytics.flushAnalytics()
  const [event] = batches.flat()
  expect(event).toMatchObject({
    event: 'generation_completed',
    distinct_id: 'user-1',
    properties: {
      model: 'gpt-image-2',
      media_type: 'image',
      is_agent: false,
      duration_ms: 9000,
      before_last_claim_ms: 3000,
      last_attempt_ms: 6000,
      output_count: 2,
      credits_charged: 42,
      environment: 'test',
    },
  })
})

it('counts unlinked outputs and distinguishes the last claim from total retry time', async () => {
  const batches = enable()
  generation.captureGenerationFinished({
    ...finished,
    status: 'completed',
    provider: 'openai-compat',
    media: undefined,
    resultPayload: {
      data: [{ object: 'one' }, { object: 'two' }],
      size: '1536x1024',
      quality: 'high',
    },
    upstreamInvocationCount: 3,
    startedAt: 9_500,
  })
  await analytics.shutdownAnalytics()
  expect(batches.flat()[0]?.properties).toMatchObject({
    output_count: 2,
    actual_size: '1536x1024',
    actual_quality: 'high',
    duration_ms: 9000,
    before_last_claim_ms: 8500,
    last_attempt_ms: 500,
  })
})
it('reports failures with the error type and skips chat tasks and anonymous users', async () => {
  const batches = enable()
  generation.captureGenerationFinished({
    ...finished,
    status: 'failed',
    errorType: 'upstream_error',
    upstreamStatus: 502,
  })
  generation.captureGenerationFinished({ ...finished, taskKind: 'chat', status: 'completed' })
  generation.captureGenerationFinished({ ...finished, userId: null, status: 'completed' })
  await Bun.sleep(5)
  await analytics.flushAnalytics()
  const events = batches.flat()
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({
    event: 'generation_failed',
    properties: { error_type: 'upstream_error', upstream_status: 502 },
  })
})

it('records unset image settings as auto and leaves video tasks without them', async () => {
  const batches = enable()
  const submit = (taskId: string, extra: object) =>
    generation.captureGenerationSubmitted({
      taskId,
      submittedAt: 1_000,
      reservedCredits: 5,
      input: {
        userId: 'user-1',
        provider: 'openai-compat',
        model: 'gpt-image-2',
        request: { prompt: 'x' },
        ...extra,
      },
    } as unknown as Parameters<typeof generation.captureGenerationSubmitted>[0])
  submit('image', {})
  submit('chosen', { request: { prompt: 'x', size: '1024x1024', quality: 'high' } })
  submit('video', { video: {} })
  await analytics.shutdownAnalytics()
  expect(
    batches.flat().map(({ properties: p }) => [p.task_id, p.media_type, p.size, p.quality]),
  ).toEqual([
    ['image', 'image', 'auto', 'auto'],
    ['chosen', 'image', '1024x1024', 'high'],
    ['video', 'video', null, null],
  ])
})

it('emits nothing while analytics is off', async () => {
  const batches: unknown[] = []
  analytics._resetAnalyticsForTesting({
    env: {},
    fetch: async () => {
      batches.push(1)
      return new Response('{}')
    },
  })
  generation.captureGenerationFinished({ ...finished, status: 'completed' })
  await Bun.sleep(5)
  await analytics.flushAnalytics()
  expect(batches).toHaveLength(0)
})

it('still delivers the completion within the shutdown window when the credit lookup hangs', async () => {
  const batches = enable()
  meteringHangs = true
  generation.captureGenerationFinished({ ...finished, status: 'completed' })
  const started = Date.now()
  await analytics.shutdownAnalytics()
  expect(Date.now() - started).toBeLessThan(generation.CREDIT_LOOKUP_TIMEOUT_MS + 1_000)
  const [event] = batches.flat()
  expect(event?.event).toBe('generation_completed')
  expect(event?.properties.credits_charged).toBeNull()
})

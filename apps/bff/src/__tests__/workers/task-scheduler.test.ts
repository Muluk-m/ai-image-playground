import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { insertTestTasks, resetTestDatabase } from '@image-playground/db/testing'
import { QUEUE_TIMEOUTS } from '@image-playground/shared'
import { and, eq, sql } from 'drizzle-orm'
import {
  _setPrivateBffOverlayForTesting,
  EMPTY_PRIVATE_BFF_OVERLAY,
} from '../../lib/private-overlay'
import { TEST_RESULT_PAYLOAD } from '../helpers/agentStubs'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'
import { installRecordingTaskHooks } from '../helpers/privateOverlayStub'
import { abortableUpstreamFetch, waitFor } from '../helpers/upstreamStubs'

process.env.UPSTREAM_BASE_URL = 'http://localhost:9999'
process.env.UPSTREAM_API_KEY = 'test-key'
const databaseUrl = await resetTestDatabase('bff_task_scheduler')
process.env.DATABASE_URL = databaseUrl
_setPrivateBffOverlayForTesting(EMPTY_PRIVATE_BFF_OVERLAY)
process.env.PORT = '0'

// Dynamic imports keep environment setup ahead of modules that capture configuration.
const { close: closeDb, db, schema } = await import('../../db/client')
const { purgeOldTasks, recoverAbandonedTasks, recoverTasksByIds } = await import(
  '../../lib/maintenance'
)
const { TaskScheduler } = await import('../../workers/task-scheduler')
const { setUpstreamFetchForTesting } = await import('../../lib/upstream')
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')
const { setObjectStoreForTesting } = await import('../../lib/objectStore')
const { MAX_ATTEMPTS, RETRY_BACKOFF_MS } = await import('../../lib/retry')
let storage: InMemoryObjectStore
let durable: InMemoryObjectStore & { sign: () => string }

beforeEach(() => {
  storage = new InMemoryObjectStore()
  durable = Object.assign(new InMemoryObjectStore(), { sign: () => 'http://durable.test/object' })
  setObjectStoreForTesting(storage)
  setDurableMediaStoreForTesting(durable)
})

afterEach(() => {
  setObjectStoreForTesting()
  setDurableMediaStoreForTesting()
})
afterAll(async () => {
  await closeDb()
})

async function insertTask(id: string, provider: 'openai-compat' | 'gemini', submittedAt: number) {
  await insertTestTasks(db, {
    id,
    provider,
    model: 'test-model',
    status: 'queued',
    request_payload: { prompt: id },
    submitted_at: submittedAt,
  })
}

describe('TaskScheduler', () => {
  beforeEach(async () => {
    await db.delete(schema.tasks)
  })

  afterEach(() => {
    setUpstreamFetchForTesting()
    mock.restore()
  })

  it('records the completion time of a successful queue poll', async () => {
    let now = 123_456
    const scheduler = new TaskScheduler({
      pollIntervalMs: 10_000,
      clock: () => now,
    })

    expect(scheduler.lastSuccessfulPollAt()).toBeNull()
    scheduler.start()
    await waitFor(() => scheduler.lastSuccessfulPollAt() === now)
    scheduler.stop()

    now += 1
    expect(scheduler.lastSuccessfulPollAt()).toBe(123_456)
  })

  it('skips a full account backlog and starts another account', async () => {
    const stamp = Date.now()
    await db.insert(schema.users).values([
      {
        id: 'full-account',
        username: 'full-account',
        password_hash: 'x',
        created_at: stamp,
        updated_at: stamp,
      },
      {
        id: 'other-account',
        username: 'other-account',
        password_hash: 'x',
        created_at: stamp,
        updated_at: stamp,
      },
    ])
    for (let i = 0; i < 3; i++) {
      await insertTestTasks(db, {
        id: `full-running-${i}`,
        user_id: 'full-account',
        provider: 'openai-compat',
        model: 'test-model',
        status: 'in_progress',
        request_payload: { prompt: 'x' },
        submitted_at: i + 1,
      })
    }
    await insertTestTasks(db, [
      ...Array.from({ length: 40 }, (_, index) => ({
        id: `full-queued-${index}`,
        user_id: 'full-account',
        provider: 'openai-compat' as const,
        model: 'test-model',
        status: 'queued' as const,
        request_payload: { prompt: 'x' },
        submitted_at: index + 4,
      })),
      {
        id: 'other-queued',
        user_id: 'other-account',
        provider: 'openai-compat',
        model: 'test-model',
        status: 'queued',
        request_payload: { prompt: 'x' },
        submitted_at: 44,
      },
    ])

    const launched: string[] = []
    const scheduler = new TaskScheduler({
      concurrency: { 'openai-compat': 1, gemini: 1 },
      executeTask: async (id) => {
        launched.push(id)
      },
    })
    scheduler.start()
    await waitFor(() => launched.length === 1)
    scheduler.stop()
    expect(launched).toEqual(['other-queued'])
  })

  it('shares four provider slots when one account submitted a long backlog', async () => {
    const stamp = Date.now()
    await db.insert(schema.users).values([
      {
        id: 'busy-account',
        username: 'busy-account',
        password_hash: 'x',
        created_at: stamp,
        updated_at: stamp,
      },
      {
        id: 'waiting-account',
        username: 'waiting-account',
        password_hash: 'x',
        created_at: stamp,
        updated_at: stamp,
      },
    ])
    await insertTestTasks(db, [
      ...Array.from({ length: 40 }, (_, index) => ({
        id: `busy-queued-${index}`,
        user_id: 'busy-account',
        provider: 'openai-compat' as const,
        model: 'test-model',
        status: 'queued' as const,
        request_payload: { prompt: 'x' },
        submitted_at: index + 1,
      })),
      {
        id: 'waiting-queued',
        user_id: 'waiting-account',
        provider: 'openai-compat',
        model: 'test-model',
        status: 'queued',
        request_payload: { prompt: 'x' },
        submitted_at: 41,
      },
    ])
    const launched: string[] = []
    const scheduler = new TaskScheduler({
      concurrency: { 'openai-compat': 4, gemini: 1 },
      executeTask: async (id) => {
        launched.push(id)
      },
    })
    scheduler.start()
    await waitFor(() => launched.length >= 4)
    scheduler.stop()
    expect(launched.slice(0, 4)).toEqual([
      'busy-queued-0',
      'waiting-queued',
      'busy-queued-1',
      'busy-queued-2',
    ])
  })

  it('bounds providers independently and keeps the second OpenAI task queued', async () => {
    await insertTask('openai-1', 'openai-compat', 1)
    await insertTask('openai-2', 'openai-compat', 2)
    await insertTask('gemini-1', 'gemini', 3)

    const started: string[] = []
    const resolveTask = new Map<string, () => void>()
    const scheduler = new TaskScheduler({
      pollIntervalMs: 10_000,
      concurrency: { 'openai-compat': 1, gemini: 1 },
      executeTask: async (id) => {
        await db
          .update(schema.tasks)
          .set({ status: 'in_progress' })
          .where(and(eq(schema.tasks.id, id), eq(schema.tasks.status, 'queued')))
        started.push(id)
        await new Promise<void>((resolve) => resolveTask.set(id, resolve))
        await db
          .update(schema.tasks)
          .set({ status: 'completed', completed_at: Date.now() })
          .where(eq(schema.tasks.id, id))
      },
    })

    scheduler.start()
    await waitFor(() => started.length === 2)
    scheduler.stop()
    expect(started).toHaveLength(2)
    expect(started).toEqual(expect.arrayContaining(['openai-1', 'gemini-1']))

    const [secondOpenAI] = await db
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, 'openai-2'))
    expect(secondOpenAI?.status).toBe('queued')

    resolveTask.get('openai-1')?.()
    resolveTask.get('gemini-1')?.()
    await scheduler.waitForIdle(5_000)

    scheduler.start()
    await waitFor(() => started.includes('openai-2'))
    scheduler.stop()
    resolveTask.get('openai-2')?.()
    await scheduler.waitForIdle(5_000)
  })

  it('waits for a stopped database poll before declaring idle and restarting', async () => {
    await insertTask('poll-restart', 'openai-compat', 1)
    let releaseLock = () => {}
    let lockReady = () => {}
    const ready = new Promise<void>((resolve) => (lockReady = resolve))
    const release = new Promise<void>((resolve) => (releaseLock = resolve))
    const blocker = db.$client.begin(async (connection) => {
      await connection`lock table tasks in access exclusive mode`
      lockReady()
      await release
    })
    await ready
    const started: string[] = []
    const scheduler = new TaskScheduler({
      pollIntervalMs: 10_000,
      executeTask: async (id) => {
        started.push(id)
      },
    })
    try {
      scheduler.start()
      await waitFor(async () => {
        const rows = await db.execute(sql`
          select pid from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()
            and state = 'active' and wait_event_type = 'Lock'
            and query like '%"tasks"%'
        `)
        return rows.length > 0
      })
      scheduler.stop()
      expect(await scheduler.waitForIdle(20)).toBe(false)
      releaseLock()
      await blocker
      expect(await scheduler.waitForIdle(1_000)).toBe(true)
      scheduler.start()
      await waitFor(() => started.includes('poll-restart'))
    } finally {
      scheduler.stop()
      releaseLock()
      await blocker
      await scheduler.waitForIdle(1_000)
    }
  })

  it('gives up on waitForIdle once the drain window expires', async () => {
    await insertTask('slow-drain', 'openai-compat', 1)
    let release: (() => void) | undefined
    const scheduler = new TaskScheduler({
      pollIntervalMs: 10_000,
      executeTask: () => new Promise<void>((resolve) => (release = resolve)),
    })

    scheduler.start()
    await waitFor(() => scheduler.activeCount() === 1)
    scheduler.stop()

    expect(await scheduler.waitForIdle(20)).toBe(false)
    release?.()
    expect(await scheduler.waitForIdle(1_000)).toBe(true)
  })

  it('keeps an unknown upstream request alive beyond drain while a new worker accepts work', async () => {
    const billing = installRecordingTaskHooks()
    const calls: string[] = []
    let release = () => {}
    let aborted = false
    setUpstreamFetchForTesting(async (_input, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected an image request body')
      const payload = JSON.parse(init.body)
      calls.push(payload.prompt)
      if (payload.prompt !== 'retained-request') return Response.json(TEST_RESULT_PAYLOAD)
      return new Promise<Response>((resolve, reject) => {
        release = () => resolve(Response.json(TEST_RESULT_PAYLOAD))
        init.signal?.addEventListener(
          'abort',
          () => {
            aborted = true
            reject(new DOMException('Aborted', 'AbortError'))
          },
          { once: true },
        )
      })
    })
    const previous = new TaskScheduler({ pollIntervalMs: 10_000 })
    const current = new TaskScheduler({ pollIntervalMs: 10_000 })
    const read = async (id: string) =>
      (await db.select().from(schema.tasks).where(eq(schema.tasks.id, id)))[0]
    try {
      const stamp = Date.now()
      await db.insert(schema.users).values({
        id: 'retained-owner',
        username: 'retained-owner',
        password_hash: 'x',
        created_at: stamp,
        updated_at: stamp,
      })
      await insertTask('retained-request', 'openai-compat', 1)
      await db
        .update(schema.tasks)
        .set({ user_id: 'retained-owner' })
        .where(eq(schema.tasks.id, 'retained-request'))
      previous.start()
      await waitFor(() => calls.includes('retained-request'))
      const claimed = await read('retained-request')
      expect(claimed?.execution_token).toBeString()
      expect(claimed?.upstream_task_ids).toBeNull()
      previous.drain()
      expect(await previous.waitForIdle(20)).toBe(false)
      expect(previous.drainStatus()).toEqual({ draining: true, active: 1, safeToStop: false })
      expect(aborted).toBe(false)
      expect((await read('retained-request'))?.execution_token).toBe(claimed?.execution_token)

      await insertTask('current-request', 'openai-compat', 2)
      current.start()
      await waitFor(async () => (await read('current-request'))?.status === 'completed')
      expect((await read('retained-request'))?.status).toBe('in_progress')
      expect(billing.settlements.filter((entry) => entry.taskId === 'retained-request')).toEqual([])
      release()
      expect(await previous.waitForIdle(2_000)).toBe(true)
      expect((await read('retained-request'))?.status).toBe('completed')
      expect(previous.drainStatus().safeToStop).toBe(true)
      expect(aborted).toBe(false)
      expect(calls).toEqual(['retained-request', 'current-request'])
      const settled = billing.settlements.filter((entry) => entry.taskId === 'retained-request')
      expect(settled).toHaveLength(1)
      expect(settled).toMatchObject([{ taskId: 'retained-request', outcome: 'completed' }])
    } finally {
      release()
      previous.stop()
      current.stop()
      await Promise.all([previous.waitForIdle(2_000), current.waitForIdle(2_000)])
      _setPrivateBffOverlayForTesting(EMPTY_PRIVATE_BFF_OVERLAY)
    }
  })

  it('observes a database cancellation and aborts the active request', async () => {
    await insertTask('cancel-active', 'openai-compat', 1)
    setUpstreamFetchForTesting(abortableUpstreamFetch())

    const scheduler = new TaskScheduler({ pollIntervalMs: 10_000 })
    scheduler.start()
    await waitFor(async () => {
      const [row] = await db
        .select({ status: schema.tasks.status })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, 'cancel-active'))
      return row?.status === 'in_progress'
    })

    await db
      .update(schema.tasks)
      .set({ status: 'cancelled', completed_at: Date.now() })
      .where(eq(schema.tasks.id, 'cancel-active'))
    await scheduler.tick()
    await waitFor(() => scheduler.activeCount() === 0)
    scheduler.stop()

    const [row] = await db
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, 'cancel-active'))
    expect(row?.status).toBe('cancelled')
  })
})

describe('recoverAbandonedTasks', () => {
  const now = 1_000_000

  beforeEach(async () => {
    await db.delete(schema.tasks)
  })

  async function insertInProgress(id: string, startedAt: number, attemptCount = 0) {
    await insertTestTasks(db, {
      id,
      provider: 'openai-compat',
      model: 'test-model',
      status: 'in_progress',
      request_payload: { prompt: id },
      submitted_at: startedAt,
      started_at: startedAt,
      attempt_count: attemptCount,
      error_message: 'stale error text',
      error_type: 'upstream_error',
    })
  }

  it('requeues abandoned rows and leaves queued schedules untouched', async () => {
    await insertTask('queued-due', 'openai-compat', 1)
    await insertTestTasks(db, {
      id: 'queued-future',
      provider: 'openai-compat',
      model: 'test-model',
      status: 'queued',
      request_payload: { prompt: 'future' },
      submitted_at: 2,
      attempt_count: 1,
      next_retry_at: now + 60_000,
    })
    await insertInProgress('abandoned', now - QUEUE_TIMEOUTS.STALE_IN_PROGRESS_MS - 1)

    expect(await recoverAbandonedTasks([], now)).toEqual({
      requeued: 1,
      failed: 0,
      resumedPolling: 0,
    })

    const rows = await db
      .select({
        id: schema.tasks.id,
        status: schema.tasks.status,
        attempt: schema.tasks.attempt_count,
        next: schema.tasks.next_retry_at,
        errorMessage: schema.tasks.error_message,
      })
      .from(schema.tasks)
    expect(rows.find((row) => row.id === 'queued-due')).toMatchObject({
      status: 'queued',
      attempt: 0,
    })
    expect(rows.find((row) => row.id === 'queued-future')).toMatchObject({
      status: 'queued',
      attempt: 1,
      next: now + 60_000,
    })
    expect(rows.find((row) => row.id === 'abandoned')).toMatchObject({
      status: 'queued',
      attempt: 1,
      next: now + RETRY_BACKOFF_MS[0],
      errorMessage: null,
    })
  })

  it('fails an abandoned chat turn and refunds it instead of requeueing it', async () => {
    const settled: { taskId: string; outcome: string }[] = []
    _setPrivateBffOverlayForTesting({
      ...EMPTY_PRIVATE_BFF_OVERLAY,
      present: true,
      taskHooks: {
        ...EMPTY_PRIVATE_BFF_OVERLAY.taskHooks,
        async finalizeTask(input: { taskId: string; outcome: string }) {
          settled.push({ taskId: input.taskId, outcome: input.outcome })
        },
      },
    })
    // attempt_count=0：重试预算是满的，所以「没回队」只能是 kind 判出来的。
    await insertTestTasks(db, {
      id: 'chat-turn',
      kind: 'chat',
      provider: 'openai-compat',
      model: 'fixture-agent-model',
      status: 'in_progress',
      request_payload: { prompt: '', device_id: 'device-abcdefgh' },
      submitted_at: now - QUEUE_TIMEOUTS.STALE_IN_PROGRESS_MS - 1,
      started_at: now - QUEUE_TIMEOUTS.STALE_IN_PROGRESS_MS - 1,
    })

    expect(await recoverAbandonedTasks([], now)).toEqual({
      requeued: 0,
      failed: 1,
      resumedPolling: 0,
    })

    const [row] = await db
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, 'chat-turn'))
    expect(row!.status).toBe('failed')
    expect(settled).toEqual([{ taskId: 'chat-turn', outcome: 'failed' }])
    _setPrivateBffOverlayForTesting(EMPTY_PRIVATE_BFF_OVERLAY)
  })

  it('skips rows that are still young or still owned by this process', async () => {
    await insertInProgress('recent', now - 1_000)
    await insertInProgress('owned', now - QUEUE_TIMEOUTS.STALE_IN_PROGRESS_MS - 1)

    expect(await recoverAbandonedTasks(['owned'], now)).toEqual({
      requeued: 0,
      failed: 0,
      resumedPolling: 0,
    })

    const rows = await db.select({ status: schema.tasks.status }).from(schema.tasks)
    expect(rows.every((row) => row.status === 'in_progress')).toBe(true)
  })

  it('fails a row whose retry budget is spent so billing reversal still runs', async () => {
    await insertInProgress('spent', now - QUEUE_TIMEOUTS.STALE_IN_PROGRESS_MS - 1, MAX_ATTEMPTS - 1)

    expect(await recoverAbandonedTasks([], now)).toEqual({
      requeued: 0,
      failed: 1,
      resumedPolling: 0,
    })

    const [row] = await db
      .select({
        status: schema.tasks.status,
        errorType: schema.tasks.error_type,
        completedAt: schema.tasks.completed_at,
      })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, 'spent'))
    expect(row).toMatchObject({
      status: 'failed',
      errorType: 'interrupted',
      completedAt: now,
    })
  })

  it('recovers a named row regardless of age and ignores an empty id list', async () => {
    await insertInProgress('named', now - 1_000)

    expect(await recoverTasksByIds([], now)).toEqual({ requeued: 0, failed: 0, resumedPolling: 0 })
    expect(await recoverTasksByIds(['named'], now)).toEqual({
      requeued: 1,
      failed: 0,
      resumedPolling: 0,
    })

    const [row] = await db
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, 'named'))
    expect(row?.status).toBe('queued')
  })
})

describe('purgeOldTasks', () => {
  beforeEach(async () => {
    await db.delete(schema.tasks)
  })

  it('deletes rows before their object prefixes', async () => {
    await insertTestTasks(db, {
      id: 'expired-task',
      provider: 'openai-compat',
      model: 'test-model',
      status: 'completed',
      request_payload: { prompt: 'expired' },
      result_payload: { data: [{ object: 'expired-task/out/0', mime: 'image/png' }] },
      submitted_at: 1,
      completed_at: Date.now() - 1_000,
    })
    await storage.write('expired-task/in/0', Buffer.from('input'), 'image/png')
    await storage.write('expired-task/out/0', Buffer.from('output'), 'image/png')
    storage.beforeDeletePrefix = async (prefix) => {
      expect(prefix).toBe('expired-task/')
      const rows = await db
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, 'expired-task'))
      expect(rows).toHaveLength(0)
    }

    expect(await purgeOldTasks(1)).toBe(1)
    expect(storage.objects.size).toBe(0)
  })

  it('leaves a harmless lifecycle orphan when prefix deletion is interrupted', async () => {
    await insertTestTasks(db, {
      id: 'orphan-task',
      provider: 'openai-compat',
      model: 'test-model',
      status: 'failed',
      request_payload: { prompt: 'expired' },
      submitted_at: 1,
      completed_at: Date.now() - 1_000,
    })
    await storage.write('orphan-task/out/0', Buffer.from('orphan'), 'image/png')
    storage.deleteFailuresRemaining = 1

    expect(await purgeOldTasks(1)).toBe(1)
    expect(
      await db
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, 'orphan-task')),
    ).toHaveLength(0)
    expect(storage.objects.has('orphan-task/out/0')).toBe(true)
  })

  it('cleans durable prefixes for expired owned tasks and keeps the row when durable cleanup fails', async () => {
    const userId = 'purge-owner-user'
    await db
      .insert(schema.users)
      .values({
        id: userId,
        username: 'purge-owner@example.com',
        password_hash: 'hash',
        status: 'active',
        created_at: 1,
        updated_at: 1,
      })
      .onConflictDoNothing()
    await insertTestTasks(db, {
      id: 'owned-expired-task',
      user_id: userId,
      provider: 'openai-compat',
      model: 'test-model',
      status: 'completed',
      request_payload: { prompt: 'expired owned' },
      result_payload: {
        archive_store: 'durable',
        data: [{ object: 'owned-expired-task/out/0', mime: 'image/png' }],
      },
      submitted_at: 1,
      completed_at: Date.now() - 1_000,
    })
    await storage.write('owned-expired-task/in/0', Buffer.from('input'), 'image/png')
    await durable.write('owned-expired-task/in/0', Buffer.from('input'), 'image/png')
    await durable.write('owned-expired-task/out/0', Buffer.from('output'), 'image/png')

    durable.deleteFailuresRemaining = 1
    expect(await purgeOldTasks(1)).toBe(0)
    expect(
      await db
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, 'owned-expired-task')),
    ).toHaveLength(1)

    expect(await purgeOldTasks(1)).toBe(1)
    expect(
      await db
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, 'owned-expired-task')),
    ).toHaveLength(0)
    expect(storage.objects.size).toBe(0)
    expect(durable.objects.size).toBe(0)
  })
})

it('dispatches analysis through its own bounded consumer and includes it in deployment drain', async () => {
  await db.delete(schema.tasks)
  await insertTestTasks(
    db,
    ['analysis-first', 'analysis-second'].map((id, index) => ({
      id,
      kind: 'analysis' as const,
      provider: 'openai-compat' as const,
      model: 'analysis-model',
      status: 'queued' as const,
      request_payload: { prompt: '' },
      submitted_at: index + 1,
    })),
  )
  const { claimTaskExecution } = await import('../../workers/task-execution')
  expect(await claimTaskExecution('analysis-first')).toBeNull()
  const started: string[] = []
  let release = () => {}
  const scheduler = new TaskScheduler({
    pollIntervalMs: 10_000,
    analysisConcurrency: 1,
    executeTask: async () => {
      throw new Error('analysis must not enter generation consumer')
    },
    executeAnalysisTask: async (id) => {
      started.push(id)
      await new Promise<void>((resolve) => {
        release = resolve
      })
    },
  })
  try {
    scheduler.start()
    await waitFor(() => scheduler.lastSuccessfulPollAt() !== null)
    expect(started).toEqual(['analysis-first'])
    scheduler.drain()
    expect(scheduler.drainStatus()).toMatchObject({ draining: true, active: 1, safeToStop: false })
    expect(await scheduler.waitForIdle(10)).toBe(false)
    await scheduler.tick()
    expect(started).toHaveLength(1)
    release()
    expect(await scheduler.waitForIdle(1000)).toBe(true)
    expect(scheduler.drainStatus()).toMatchObject({ active: 0, safeToStop: true })
  } finally {
    scheduler.stop()
    release()
    await scheduler.waitForIdle(1000)
  }
})

it('AgentBatchLoop advances cursors independently and stops dispatching on drain', async () => {
  const { AgentBatchLoop } = await import('../../workers/agent-batch-loop')
  const seenCursors: (string | null)[] = []
  let canContinue = () => false
  let release = () => {}
  const loop = new AgentBatchLoop({
    pollIntervalMs: 10_000,
    advance: async (cursor, canDispatch) => {
      seenCursors.push(cursor)
      canContinue = canDispatch
      if (seenCursors.length === 2) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }
      return `cursor-${seenCursors.length}`
    },
  })
  try {
    loop.start()
    await waitFor(() => seenCursors.length === 1 && loop.isIdle())
    loop.tick()
    await waitFor(() => seenCursors.length === 2 && !loop.isIdle())
    expect(seenCursors).toEqual([null, 'cursor-1'])
    expect(canContinue()).toBe(true)

    loop.drain()
    expect(canContinue()).toBe(false)
    expect(await loop.waitForIdle(10)).toBe(false)
    release()
    expect(await loop.waitForIdle(1000)).toBe(true)
    expect(loop.isIdle()).toBe(true)

    // Drained run must not overwrite the saved cursor.
    loop.resume()
    loop.tick()
    await waitFor(() => seenCursors.length === 3 && loop.isIdle())
    expect(seenCursors[2]).toBe('cursor-1')
  } finally {
    loop.stop()
    release()
    await loop.waitForIdle(1000)
  }
})

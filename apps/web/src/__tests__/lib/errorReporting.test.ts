// @vitest-environment jsdom
import { CLIENT_ERROR_RECOVERY_OPERATIONS, CLIENT_ERRORS_PATH } from '@image-playground/shared'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setClientStorageScope } from '../../lib/authScope'
import {
  _resetErrorReportingForTesting,
  configureErrorReporting,
  flushClientErrors,
  reportClientError,
  reportDeliveryFailure,
  reportRecoverableClientError,
} from '../../lib/errorReporting'
import { _resetTraceContextForTesting, noteFailedTrace } from '../../lib/traceContext'

/** jsdom's Blob has no `text()`. */
function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

const sendBeacon = vi.fn((_url: string, _body: Blob) => true)
beforeEach(() => {
  _resetErrorReportingForTesting()
  _resetTraceContextForTesting()
  sendBeacon.mockClear()
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: sendBeacon })
  window.history.replaceState(null, '', '/workspace?code=secret#/projects')
})
afterEach(() => {
  setClientStorageScope(null)
  Reflect.deleteProperty(navigator, 'sendBeacon')
})

it('projects handled failures to fixed stage messages and finite diagnostic fields', async () => {
  configureErrorReporting('')
  const secret = 'SECRET-MARKER-signed-url-filename-prompt-bearer'
  const error = Object.assign(new Error(secret), {
    name: secret,
    code: secret,
    status: 503,
    stack: `https://storage.test/${secret}?signature=${secret}`,
  })
  Reflect.set(error, 'cause', error)
  const failures = [
    { operation: 'canvas.scene.save', stage: 'put' },
    { operation: 'canvas.scene.save', stage: 'catalog' },
    { operation: 'canvas.scene.save', stage: 'queue' },
    { operation: 'agent.artifact.delivery', stage: 'place' },
    { operation: 'agent.artifact.delivery', stage: 'focus' },
  ] as const
  for (const failure of failures) reportDeliveryFailure(failure, error)
  for (const stage of ['reserve', 'put', 'complete'] as const)
    reportDeliveryFailure({ operation: 'media.upload', stage }, error)
  for (const stage of ['original', 'fetch', 'blob', 'trigger'] as const)
    reportDeliveryFailure({ operation: 'download.prepare', stage }, error)
  flushClientErrors()
  const bodies = await sentBodies()
  const reports = bodies.flatMap((sent) => sent.body.errors)
  expect(reports).toHaveLength(12)
  expect(new Set(reports.map((report) => report.message)).size).toBe(12)
  expect(JSON.stringify(bodies)).not.toContain(secret)
  for (const report of reports) {
    expect(report.stack).toBeUndefined()
    expect(report.context).toMatchObject({ errorName: 'UnknownError', status: 503 })
    expect(report.context.errorCode).toBeUndefined()
    expect(report.context.causes).toBeUndefined()
  }
})

it('handles throwing diagnostic getters without reading message, stack or cause', async () => {
  configureErrorReporting('')
  const forbidden = vi.fn(() => {
    throw new Error('do not inspect')
  })
  const hostile = Object.defineProperties(
    {},
    {
      name: { get: forbidden },
      code: { get: forbidden },
      status: { get: forbidden },
      message: { get: forbidden },
      stack: { get: forbidden },
      cause: { get: forbidden },
    },
  )
  expect(() =>
    reportDeliveryFailure({ operation: 'media.upload', stage: 'put' }, hostile),
  ).not.toThrow()
  expect(forbidden).toHaveBeenCalledTimes(3)
  reportDeliveryFailure(
    { operation: 'media.upload', stage: 'reserve' },
    {
      name: 'TypeError',
      code: 'media_upload_failed',
      status: 999,
    },
  )
  flushClientErrors()
  const reports = (await sentBodies()).flatMap((sent) => sent.body.errors)
  expect(reports[0].context).toEqual({
    operation: 'media.upload',
    stage: 'put',
    errorName: 'UnknownError',
  })
  expect(reports[1].context).toEqual({
    operation: 'media.upload',
    stage: 'reserve',
    errorName: 'TypeError',
    errorCode: 'media_upload_failed',
  })
})

it.each(
  CLIENT_ERROR_RECOVERY_OPERATIONS,
)('accepts recovery only for the original %s account and endpoint', async (operation) => {
  configureErrorReporting('https://api.test')
  const same = reportRecoverableClientError(new Error('same scope'), { operation })
  const account = reportRecoverableClientError(new Error('old account'), { operation })
  const backend = reportRecoverableClientError(new Error('old endpoint'), { operation })
  same()
  flushClientErrors()
  setClientStorageScope('changed')
  account()
  setClientStorageScope(null)
  configureErrorReporting('https://other.test')
  backend()
  flushClientErrors()
  const batches = await sentBodies()
  const errors = batches.flatMap((sent) => sent.body.errors)
  expect(batches.flatMap((sent) => sent.body.recoveries ?? [])).toEqual([
    {
      incidentId: errors.find((error) => error.message === 'same scope').context.incidentId,
      operation,
    },
  ])
})

async function sentBodies() {
  return Promise.all(
    sendBeacon.mock.calls.map(async ([url, blob]) => ({
      url,
      body: JSON.parse(await readBlob(blob)),
    })),
  )
}

it('holds reports until the BFF address is known, then sends them without the query', async () => {
  reportClientError('error', new TypeError('x is undefined'))
  expect(sendBeacon).not.toHaveBeenCalled()

  configureErrorReporting('https://api.example.test/')
  flushClientErrors()
  const [sent] = await sentBodies()
  expect(sent?.url).toBe(`https://api.example.test${CLIENT_ERRORS_PATH}`)
  expect(sent?.body.errors).toEqual([
    expect.objectContaining({
      kind: 'error',
      name: 'TypeError',
      message: 'x is undefined',
      url: 'http://localhost:3000/workspace#/projects',
    }),
  ])
  expect(typeof sent?.body.deviceId).toBe('string')
})

it('drops everything on deployments without a BFF', () => {
  reportClientError('rejection', 'boom')
  configureErrorReporting(null)
  reportClientError('rejection', 'boom again')
  flushClientErrors()
  expect(sendBeacon).not.toHaveBeenCalled()
})

it('caps repeats of the same error and ignores browser noise', async () => {
  configureErrorReporting('')
  for (let i = 0; i < 10; i += 1) reportClientError('error', new Error('loop'))
  reportClientError('error', 'ResizeObserver loop completed with undelivered notifications.')
  flushClientErrors()
  const [sent] = await sentBodies()
  expect(sent?.url).toBe(CLIENT_ERRORS_PATH)
  expect(sent?.body.errors).toHaveLength(3)
})

it('splits batches by encoded size so long multibyte stacks still arrive', async () => {
  configureErrorReporting('')
  for (let i = 0; i < 8; i += 1) {
    const error = new Error(`第 ${i} 个错误`)
    error.stack = '堆栈'.repeat(4000)
    reportClientError('error', error)
  }
  vi.useFakeTimers()
  try {
    flushClientErrors()
    // 一拍只发 48 KiB，剩下的留到下一拍，不挤爆浏览器的在途配额。
    const firstTick = sendBeacon.mock.calls.reduce((sum, [, blob]) => sum + blob.size, 0)
    expect(firstTick).toBeLessThanOrEqual(48 * 1024)
    await vi.runAllTimersAsync()
  } finally {
    vi.useRealTimers()
  }
  const bodies = await sentBodies()
  expect(bodies.length).toBeGreaterThan(1)
  expect(bodies.flatMap((sent) => sent.body.errors)).toHaveLength(8)
  for (const [, blob] of sendBeacon.mock.calls) expect(blob.size).toBeLessThanOrEqual(24 * 1024)
})

it('preserves a bounded cause chain and reports a handled Error instance only once', async () => {
  configureErrorReporting('')
  const original = new DOMException('Storage temporarily unavailable', 'UnknownError')
  const error = Object.assign(new Error('Project catalog unavailable'), { cause: original })
  reportClientError('error', error, { operation: 'project.catalog', stage: 'read-local' })
  reportClientError('rejection', error)
  flushClientErrors()
  const [sent] = await sentBodies()
  expect(sent?.body.errors).toHaveLength(1)
  expect(sent?.body.errors[0].context).toMatchObject({
    stage: 'read-local',
    causes: [{ name: 'UnknownError', message: 'Storage temporarily unavailable' }],
  })
})

it('terminates cyclic causes without serializing arbitrary error properties', async () => {
  configureErrorReporting('')
  const cause = Object.assign(new Error('underlying'), { token: 'never-serialize' })
  const error = Object.assign(new Error('outer'), { cause })
  Reflect.set(cause, 'cause', error)
  reportClientError('error', error)
  flushClientErrors()
  const [sent] = await sentBodies()
  expect(sent?.body.errors[0].context.causes).toHaveLength(1)
  expect(JSON.stringify(sent?.body)).not.toContain('never-serialize')
})

it('sends recovery evidence only after explicit success, separately from errors and only once', async () => {
  configureErrorReporting('')
  const recovered = reportRecoverableClientError(new Error('failed'), {
    operation: 'project.catalog',
    stage: 'read-local',
  })
  flushClientErrors()
  const [failure] = await sentBodies()
  expect(failure?.body.recoveries).toBeUndefined()
  recovered()
  recovered()
  flushClientErrors()
  const bodies = await sentBodies()
  expect(bodies).toHaveLength(2)
  expect(bodies[1]?.body).toMatchObject({
    errors: [],
    recoveries: [
      {
        incidentId: failure?.body.errors[0].context.incidentId,
        operation: 'project.catalog',
      },
    ],
  })
})

it('retains diagnosis and recovery identity when a multibyte stack exceeds the payload budget', async () => {
  configureErrorReporting('')
  const error = Object.assign(new Error('Project catalog unavailable'), {
    cause: new DOMException('Storage unavailable', 'UnknownError'),
  })
  error.stack = '堆栈'.repeat(4000)
  reportRecoverableClientError(error, { operation: 'project.catalog', stage: 'read-local' })
  flushClientErrors()
  const [sent] = await sentBodies()
  expect(sent?.body.errors[0].context.incidentId).toEqual(expect.any(String))
  expect(sent?.body.errors[0].context.causes[0].name).toBe('UnknownError')
  expect(sendBeacon.mock.calls[0]?.[1].size).toBeLessThanOrEqual(24 * 1024)
})

it('does not upload arbitrary properties of an object cause without a message', async () => {
  configureErrorReporting('')
  const cause = {
    token: 'private-token',
    response: { body: 'private-response' },
    name: 'RemoteFailure',
    status: 502,
    code: 'bad_gateway',
  }
  reportClientError('error', Object.assign(new Error('Failed'), { cause }))
  flushClientErrors()
  const [sent] = await sentBodies()
  expect(sent?.body.errors[0].context.causes).toEqual([
    { name: 'RemoteFailure', message: 'Non-error cause', status: 502, code: 'bad_gateway' },
  ])
  expect(JSON.stringify(sent?.body)).not.toContain('private-')
})

it('bounds escaped cause chains to the server context limit while retaining recovery identity', async () => {
  configureErrorReporting('')
  let cause: unknown
  for (let i = 0; i < 4; i++)
    cause = Object.assign(new Error('\\'.repeat(1000)), { cause, stack: '\n'.repeat(1500) })
  const recovered = reportRecoverableClientError(
    Object.assign(new Error('catalog failed'), { cause }),
    { operation: 'project.catalog', stage: 'read-local' },
  )
  flushClientErrors()
  recovered()
  flushClientErrors()
  const [failure, success] = await sentBodies()
  const context = failure?.body.errors[0].context
  expect(JSON.stringify(context).length).toBeLessThanOrEqual(16 * 1024)
  expect(context).toMatchObject({
    operation: 'project.catalog',
    stage: 'read-local',
    incidentId: expect.any(String),
  })
  expect(context.causes).toHaveLength(4)
  expect(success?.body.recoveries[0].incidentId).toBe(context.incidentId)
})

it('retains incident identity when unrelated context is oversized or cyclic', async () => {
  configureErrorReporting('')
  const extra: Record<string, unknown> = { text: 'x'.repeat(20 * 1024) }
  extra.self = extra
  reportRecoverableClientError(
    Object.assign(new Error('failed'), { cause: new Error('original') }),
    { operation: 'project.catalog', stage: 'read-local', extra },
  )
  flushClientErrors()
  const [sent] = await sentBodies()
  const context = sent?.body.errors[0].context
  expect(JSON.stringify(context).length).toBeLessThanOrEqual(16 * 1024)
  expect(context).toMatchObject({
    operation: 'project.catalog',
    stage: 'read-local',
    incidentId: expect.any(String),
    causes: [{ name: 'Error', message: 'original' }],
  })
})

it('queues a recoverable diagnostic even when enumerable context getters throw', async () => {
  configureErrorReporting('')
  const context = {
    operation: 'project.catalog' as const,
    stage: 'read-local',
    get extra() {
      throw new Error('getter failed')
    },
  }
  const error = Object.assign(new Error('catalog failed'), { cause: new Error('original') })
  const recovered = reportRecoverableClientError(error, context)
  reportClientError('rejection', error)
  flushClientErrors()
  recovered()
  flushClientErrors()
  const [failure, success] = await sentBodies()
  expect(failure?.body.errors).toHaveLength(1)
  expect(failure?.body.errors[0].context).toMatchObject({
    operation: 'project.catalog',
    stage: 'read-local',
    causes: [{ name: 'Error', message: 'original' }],
  })
  expect(success?.body.recoveries[0].incidentId).toBe(failure?.body.errors[0].context.incidentId)
})

it('ignores inaccessible diagnostic identity fields without throwing or losing the error', async () => {
  configureErrorReporting('')
  const context = {
    get stage() {
      throw new Error('getter failed')
    },
    get online() {
      throw new Error('getter failed')
    },
  }
  expect(() => reportClientError('error', new Error('original'), context)).not.toThrow()
  flushClientErrors()
  const [sent] = await sentBodies()
  expect(sent?.body.errors[0].message).toBe('original')
})

it('keeps the root cause and incident within the HTTP byte limit for multibyte context', async () => {
  configureErrorReporting('')
  let cause: unknown
  for (let i = 0; i < 4; i++)
    cause = Object.assign(new Error('原因'.repeat(500)), { cause, stack: '堆栈'.repeat(750) })
  const error = Object.assign(new Error('catalog failed'), { cause, stack: '堆栈'.repeat(4000) })
  reportRecoverableClientError(error, { operation: 'project.catalog', stage: 'read-local' })
  flushClientErrors()
  const [sent] = await sentBodies()
  const context = sent?.body.errors[0].context
  expect(context).toMatchObject({
    operation: 'project.catalog',
    stage: 'read-local',
    incidentId: expect.any(String),
  })
  expect(context.causes.at(-1).message).toContain('原因')
  expect(sendBeacon.mock.calls[0]?.[1].size).toBeLessThanOrEqual(24 * 1024)
})

it('preserves fingerprint fields when multibyte context requires compact transmission', async () => {
  configureErrorReporting('')
  const cause = { name: 'n'.repeat(200), code: 'c'.repeat(200), message: 'original' }
  for (const extra of ['', '字'.repeat(10000)]) {
    reportClientError('error', Object.assign(new Error('catalog failed'), { cause }), {
      operation: 'project.catalog',
      stage: 'read-local',
      extra,
    })
    flushClientErrors()
  }
  const [ordinary, compact] = await sentBodies()
  const ordinaryContext = ordinary?.body.errors[0].context
  const compactContext = compact?.body.errors[0].context
  expect(compactContext.extra).toBeUndefined()
  expect(compactContext.stage).toBe(ordinaryContext.stage)
  expect(compactContext.causes[0]).toEqual(ordinaryContext.causes[0])
})

it('sends malformed caller-supplied causes without losing the remaining queue', async () => {
  configureErrorReporting('')
  reportClientError('error', new Error('first'), {
    causes: [null],
    extra: '字'.repeat(10000),
  })
  reportClientError('error', new Error('second'))
  expect(() => flushClientErrors()).not.toThrow()
  const bodies = await sentBodies()
  expect(
    bodies.flatMap(({ body }) => body.errors.map((error: { message: string }) => error.message)),
  ).toEqual(['first', 'second'])
})

it.each([
  'media_invalid_image',
  'media_unsupported_image',
  'media_image_pixels_exceeded',
  'media_image_processing_limit',
  'media_size_mismatch',
  'media_hash_mismatch',
])('retains the safe media rejection code %s', async (code) => {
  configureErrorReporting('')
  reportDeliveryFailure(
    { operation: 'media.upload', stage: 'complete' },
    {
      name: 'Error',
      status: 422,
      code,
    },
  )
  flushClientErrors()
  const reports = (await sentBodies()).flatMap((sent) => sent.body.errors)
  expect(reports[0].context).toMatchObject({ status: 422, errorCode: code })
})

it('never attributes a queue timeout or recovery to another failed request', async () => {
  configureErrorReporting('')
  noteFailedTrace('0af7651916cd43dd8448eb211c80319c')
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
  const context = { operation: 'queue.stall', pollRequestId: crypto.randomUUID() }
  reportClientError('error', new Error('queue poll-timeout'), context)
  reportClientError('error', new Error('queue image-exhausted'), {
    operation: 'queue.stall',
    stage: 'image-exhausted',
  })
  reportClientError('error', new Error('queue watchdog-result'), { ...context, traceId })
  flushClientErrors()
  const reports = (await sentBodies()).flatMap((sent) => sent.body.errors)
  expect(reports.map((report) => report.traceId)).toEqual([undefined, undefined, traceId])
})

it('carries the trace id the error names, else the BFF request that just failed', async () => {
  configureErrorReporting('')
  const own = '4bf92f3577b34da6a3ce929d0e0e4736'
  const failed = '0af7651916cd43dd8448eb211c80319c'
  reportClientError('error', new Error('no trace yet'))
  noteFailedTrace(failed)
  reportClientError('error', new Error('after a failed request'))
  reportClientError('error', Object.assign(new Error('names its own'), { traceId: own }))
  reportClientError('error', Object.assign(new Error('names junk'), { traceId: 'junk' }))
  reportClientError(
    'error',
    Object.assign(new Error('wraps one'), {
      cause: Object.assign(new Error('inner'), { traceId: own }),
    }),
  )
  flushClientErrors()
  const reports = (await sentBodies()).flatMap((sent) => sent.body.errors)
  expect(reports.map((report) => [report.message, report.traceId])).toEqual([
    ['no trace yet', undefined],
    ['after a failed request', failed],
    ['names its own', own],
    ['names junk', failed],
    ['wraps one', own],
  ])
})

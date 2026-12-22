import { createHash, randomUUID } from 'node:crypto'
import {
  CLIENT_ERROR_KINDS,
  CLIENT_ERROR_LIMITS,
  type ClientErrorKind,
  type ClientErrorRecovery,
  type ClientErrorReport,
  isClientErrorRecoveryOperation,
  TASK_PROGRESS_PHASES,
} from '@image-playground/shared'
import { inArray, lt } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { log } from './logger'
import { isUuidV4 } from './uuid'

export const CLIENT_ERROR_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

export interface ParsedClientErrorBatch {
  deviceId: string | null
  errors: ClientErrorReport[]
  recoveries: ClientErrorRecovery[]
}

const KINDS = new Set<string>(CLIENT_ERROR_KINDS)

/** W3C trace id：32 位小写十六进制，全零无效。 */
const TRACE_ID = /^(?!0{32}$)[0-9a-f]{32}$/

// PostgreSQL 的 text 与 jsonb 都存不了 NUL；留着它，一条坏数据会让整批 INSERT 失败。

function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.replaceAll('\0', '').trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}

/** 递归剔掉字符串与键名里的 NUL。层级封顶：上报方能塞进来的东西不该让这里递归失控。 */
function stripNul(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.replaceAll('\0', '')
  if (!value || typeof value !== 'object' || depth > 8) return depth > 8 ? undefined : value
  if (Array.isArray(value)) return value.map((item) => stripNul(item, depth + 1))
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key.replaceAll('\0', ''),
      stripNul(item, depth + 1),
    ]),
  )
}

function clipContext(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const clean = stripNul(value) as Record<string, unknown>
  const serialized = JSON.stringify(clean)
  return serialized !== undefined && serialized.length <= CLIENT_ERROR_LIMITS.context
    ? clean
    : undefined
}

/**
 * 请求体是发送方随手拼的 JSON，逐字段截断，认不出的条目直接跳过。整体不是 JSON 或没有
 * `errors` 数组才算坏请求。
 */
export function parseClientErrorBatch(raw: string): ParsedClientErrorBatch | null {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return null
  }
  if (!body || typeof body !== 'object') return null
  const { deviceId, errors, recoveries } = body as {
    deviceId?: unknown
    errors?: unknown
    recoveries?: unknown
  }
  if (!Array.isArray(errors)) return null
  const device = typeof deviceId === 'string' && /^[\w-]{8,64}$/.test(deviceId) ? deviceId : null
  const parsed: ClientErrorReport[] = []
  for (const item of errors.slice(0, CLIENT_ERROR_LIMITS.batch)) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const message = clip(entry.message, CLIENT_ERROR_LIMITS.message)
    if (typeof entry.kind !== 'string' || !KINDS.has(entry.kind) || !message) continue
    const context = clipContext(entry.context)
    const traceId =
      typeof entry.traceId === 'string' && TRACE_ID.test(entry.traceId) ? entry.traceId : undefined
    // 不单开列，并进 context：运营后台原样展示它，排查时拿去 `obs trace` 查服务端链路。
    // 合并后同样受 context 长度上限约束；超了宁可丢链路，保住原有诊断字段。
    const traced = traceId ? clipContext({ ...context, traceId }) : undefined
    parsed.push({
      kind: entry.kind as ClientErrorKind,
      message,
      name: clip(entry.name, CLIENT_ERROR_LIMITS.name),
      stack: clip(entry.stack, CLIENT_ERROR_LIMITS.stack),
      url: clip(entry.url, CLIENT_ERROR_LIMITS.url),
      release: clip(entry.release, CLIENT_ERROR_LIMITS.release),
      traceId: traced ? traceId : undefined,
      context: traced ?? context,
    })
  }
  const recovered: ClientErrorRecovery[] = []
  if (device && Array.isArray(recoveries)) {
    for (const item of recoveries.slice(0, CLIENT_ERROR_LIMITS.batch)) {
      if (!item || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      if (!isClientErrorRecoveryOperation(entry.operation) || !isUuidV4(entry.incidentId)) continue
      recovered.push({ incidentId: entry.incidentId, operation: entry.operation })
    }
  }
  return { deviceId: device, errors: parsed, recoveries: recovered }
}

/** 把每次都会变的部分（数字、ID、地址）换成占位符，同一类错误才能落进同一组。 */
function normalizeMessage(message: string): string {
  return message
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/\d+/g, '<n>')
}

/**
 * 栈顶第一帧去掉行列号与 vite 的文件名哈希（`index-BxY12z.js` → `index.js`）：
 * 换一次构建哈希与行号都会变，留着它们同一个 bug 每次发版都会变成新问题。
 */
function topFrame(stack: string | undefined): string {
  if (!stack) return ''
  const frame = stack
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('at ') || line.includes('@'))
  if (!frame) return ''
  return frame
    .replace(/https?:\/\/[^/\s)]+/g, '')
    .replace(/-[\w-]{8}\.(m?js)/g, '.$1')
    .replace(/:\d+(:\d+)?\)?$/, '')
}

export function clientErrorFingerprint(report: ClientErrorReport): string {
  // 启动失败的 message 只是原因（timeout / resource / preload），按原因分组即可。
  const parts =
    report.kind === 'boot'
      ? [report.kind, report.message]
      : [report.kind, report.name ?? '', normalizeMessage(report.message), topFrame(report.stack)]
  if (report.context?.operation === 'project.catalog') {
    const causes = report.context.causes
    const cause = Array.isArray(causes) ? causes.at(-1) : undefined
    parts.push(
      clip(report.context.stage, 80) ?? '',
      clip(cause?.name, CLIENT_ERROR_LIMITS.name) ?? '',
      clip(cause?.code, 200) ?? '',
    )
  }
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16)
}

export interface ClientErrorMeta {
  deviceId: string | null
  userId: string | null
  userAgent: string | null
}

const STALL_STAGES = [
  'poll-failing',
  'poll-timeout',
  'watchdog-result',
  'poll-exhausted',
  'image-timeout',
  'image-exhausted',
]
const STALL_PHASES = [...TASK_PROGRESS_PHASES, 'running']
const STALL_FAILURES = ['timeout', 'network', 'http', 'decode', 'oversize']
const STALL_ERRORS = [
  'Error',
  'TypeError',
  'SyntaxError',
  'AbortError',
  'NetworkError',
  'SecurityError',
  'TimeoutError',
  'UserFacingError',
  'ImageDeliveryError',
]

function allowedValue(value: unknown, allowed: readonly string[]): string | undefined {
  return typeof value === 'string' && allowed.includes(value) ? value : undefined
}

function finiteNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined
}

/**
 * 浏览器端 `reportQueueStall` 上报的轮询/取图卡顿事件额外落一条结构化 warn 日志，
 * 方便服务端日志直接按 `event: 'client.queue_stall'` 或 `taskId` 定位「后台早已完成、前端卡住」的现场。
 * 字段严格白名单收窄，不透传任意客户端 JSON。
 */
export function logClientQueueStalls(
  reports: readonly ClientErrorReport[],
  meta: ClientErrorMeta,
): void {
  for (const report of reports) {
    const context = report.context
    if (!context || context.operation !== 'queue.stall') continue
    const { attempt, httpStatus, pollRequestId, taskId, visibility } = context
    log.warn(
      {
        event: 'client.queue_stall',
        stage: allowedValue(context.stage, STALL_STAGES),
        taskId: typeof taskId === 'string' && /^[\w-]{1,80}$/.test(taskId) ? taskId : undefined,
        phase: allowedValue(context.phase, STALL_PHASES),
        errorName: allowedValue(context.errorName, STALL_ERRORS),
        // requestId 属于上报请求。用 pollRequestId 关联被诊断的 http.request。
        pollRequestId: isUuidV4(pollRequestId) ? pollRequestId : undefined,
        headersMs: finiteNonNegativeInt(context.headersMs),
        bodyMs: finiteNonNegativeInt(context.bodyMs),
        visibility: visibility === 'visible' || visibility === 'hidden' ? visibility : undefined,
        httpStatus:
          typeof httpStatus === 'number' &&
          Number.isInteger(httpStatus) &&
          httpStatus >= 100 &&
          httpStatus < 600
            ? httpStatus
            : undefined,
        failureKind: allowedValue(context.failureKind, STALL_FAILURES),
        online: typeof context.online === 'boolean' ? context.online : undefined,
        elapsedMs: finiteNonNegativeInt(context.elapsedMs),
        streak: finiteNonNegativeInt(context.streak),
        attempt:
          typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt >= 1
            ? attempt
            : undefined,
        index: finiteNonNegativeInt(context.index),
        userId: meta.userId ?? undefined,
        deviceId: meta.deviceId ?? undefined,
        release: report.release && /^[\w.-]+$/.test(report.release) ? report.release : undefined,
        clientTraceId: report.traceId,
      },
      'client reported queue stall',
    )
  }
}

export async function recordClientErrors(
  reports: readonly ClientErrorReport[],
  meta: ClientErrorMeta,
  now = Date.now(),
): Promise<void> {
  if (reports.length === 0) return
  const userAgent = meta.userAgent?.slice(0, CLIENT_ERROR_LIMITS.userAgent) ?? null
  await db.insert(schema.client_errors).values(
    reports.map((report) => ({
      id: randomUUID(),
      received_at: now,
      kind: report.kind,
      fingerprint: clientErrorFingerprint(report),
      name: report.name ?? null,
      message: report.message,
      stack: report.stack ?? null,
      url: report.url ?? null,
      release: report.release ?? null,
      device_id: meta.deviceId,
      user_id: meta.userId,
      user_agent: userAgent,
      context: report.context ?? null,
    })),
  )
}

export async function recordClientErrorRecoveries(
  recoveries: readonly ClientErrorRecovery[],
  meta: ClientErrorMeta,
  now = Date.now(),
): Promise<void> {
  if (!meta.deviceId || !recoveries.length) return
  const deviceId = meta.deviceId
  await db.insert(schema.client_error_recoveries).values(
    recoveries.map((recovery) => ({
      id: randomUUID(),
      incident_id: recovery.incidentId,
      operation: recovery.operation,
      received_at: now,
      device_id: deviceId,
      user_id: meta.userId,
    })),
  )
}

const PURGE_BATCH = 5000
/** 一轮最多删这么多批，积压留给下一轮，不拖住同一维护循环里的其他步骤。 */
const PURGE_BATCHES_PER_ROUND = 10

export async function purgeOldClientErrors(
  retentionMs = CLIENT_ERROR_RETENTION_MS,
  now = Date.now(),
): Promise<number> {
  // 子查询每次执行都重新求值，每一轮删的是当时最早的下一批。
  const expired = db
    .select({ id: schema.client_errors.id })
    .from(schema.client_errors)
    .where(lt(schema.client_errors.received_at, now - retentionMs))
    .limit(PURGE_BATCH)
  let removed = 0
  for (let round = 0; round < PURGE_BATCHES_PER_ROUND; round += 1) {
    const rows = await db
      .delete(schema.client_errors)
      .where(inArray(schema.client_errors.id, expired))
      .returning({ id: schema.client_errors.id })
    removed += rows.length
    if (rows.length < PURGE_BATCH) break
  }
  const expiredRecoveries = db
    .select({ id: schema.client_error_recoveries.id })
    .from(schema.client_error_recoveries)
    .where(lt(schema.client_error_recoveries.received_at, now - retentionMs))
    .limit(PURGE_BATCH)
  for (let round = 0; round < PURGE_BATCHES_PER_ROUND; round += 1) {
    const rows = await db
      .delete(schema.client_error_recoveries)
      .where(inArray(schema.client_error_recoveries.id, expiredRecoveries))
      .returning({ id: schema.client_error_recoveries.id })
    if (rows.length < PURGE_BATCH) break
  }
  return removed
}

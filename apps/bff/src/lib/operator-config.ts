import { readFileSync } from 'node:fs'
import {
  type AttachmentLimits,
  CAPABILITIES,
  type CapabilityKey,
  type CapabilityValues,
  type ClientCapabilityKey,
  type ClientCapabilityManifest,
  MAX_IMAGE_UPLOAD_BYTES,
  type MediaLimits,
  QUOTAS,
  type QuotaKey,
  type QuotaValues,
  RETIRED_CAPABILITIES,
  RETIRED_QUOTAS,
  retentionStartsAt,
} from '@image-playground/shared'
import { MEDIA_UPLOAD_MAX_PIXELS } from './media-image-limits'
import { isObject } from './type-guards'

export type OperatorValueSource = 'default' | 'file' | `preset:${string}`

export interface ResolvedOperatorConfig {
  readonly capabilities: CapabilityValues
  readonly capabilitySources: Readonly<Record<CapabilityKey, OperatorValueSource>>
  readonly capabilityUsers: Readonly<Record<string, readonly CapabilityKey[]>>
  readonly quotas: QuotaValues
  readonly quotaSources: Readonly<Record<QuotaKey, OperatorValueSource>>
  readonly channelsFile: string | null
  readonly file: string | null
  readonly loaded: boolean
}

type ParsedCapabilityValues = Partial<Record<CapabilityKey, boolean>>
type ParsedQuotaValues = Partial<Record<QuotaKey, number>>

interface ParsedPreset {
  readonly capabilities: ParsedCapabilityValues
}

interface ParsedOperatorConfig {
  readonly preset?: string
  readonly presets: Readonly<Record<string, ParsedPreset>>
  readonly capabilities: ParsedCapabilityValues
  readonly capabilityUsers: Readonly<Record<string, readonly CapabilityKey[]>>
  readonly quotas: ParsedQuotaValues
  readonly channelsFile: string | null
}

const capabilityKeys = Object.keys(CAPABILITIES) as CapabilityKey[]
const clientCapabilityKeys = capabilityKeys.filter(
  (key): key is ClientCapabilityKey => CAPABILITIES[key].clientExposed,
)
const quotaKeys = Object.keys(QUOTAS) as QuotaKey[]

function assertOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  at: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${at} contains unknown key: ${key}`)
  }
}

function parseCapabilities(value: unknown, at: string): ParsedCapabilityValues {
  if (value === undefined) return {}
  if (!isObject(value)) throw new Error(`${at} must be an object`)

  const parsed: ParsedCapabilityValues = {}
  for (const [key, enabled] of Object.entries(value)) {
    if (RETIRED_CAPABILITIES.includes(key)) continue
    if (!Object.hasOwn(CAPABILITIES, key))
      throw new Error(`${at} contains unknown capability: ${key}`)
    if (typeof enabled !== 'boolean') throw new Error(`${at}.${key} must be a boolean`)
    parsed[key as CapabilityKey] = enabled
  }
  return parsed
}

function parseQuotas(value: unknown): ParsedQuotaValues {
  if (value === undefined) return {}
  if (!isObject(value)) throw new Error('operator config quotas must be an object')

  const parsed: ParsedQuotaValues = {}
  for (const [key, quota] of Object.entries(value)) {
    if (RETIRED_QUOTAS.includes(key)) continue
    if (!Object.hasOwn(QUOTAS, key))
      throw new Error(`operator config quotas contains unknown quota: ${key}`)
    if (typeof quota !== 'number' || !Number.isSafeInteger(quota) || quota < 0) {
      throw new Error(`operator config quotas.${key} must be a non-negative safe integer`)
    }
    parsed[key as QuotaKey] = quota
  }
  return parsed
}

function parseCapabilityUsers(value: unknown): Readonly<Record<string, readonly CapabilityKey[]>> {
  if (value === undefined) return {}
  if (!isObject(value)) throw new Error('operator config capabilityUsers must be an object')
  const users: Record<string, CapabilityKey[]> = {}
  for (const [userId, granted] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(userId)) {
      throw new Error(`operator config capabilityUsers has an invalid user id: ${userId}`)
    }
    if (!Array.isArray(granted)) {
      throw new Error(`operator config capabilityUsers.${userId} must be an array`)
    }
    for (const key of granted) {
      if (typeof key !== 'string' || RETIRED_CAPABILITIES.includes(key)) continue
      throw new Error(
        `operator config capabilityUsers.${userId} contains an unsupported capability`,
      )
    }
    users[userId] = []
  }
  return users
}

function parsePresets(value: unknown): Readonly<Record<string, ParsedPreset>> {
  if (value === undefined) return {}
  if (!isObject(value)) throw new Error('operator config presets must be an object')

  const presets: Record<string, ParsedPreset> = {}
  for (const [name, preset] of Object.entries(value)) {
    if (!name.trim()) throw new Error('operator config preset names must not be empty')
    if (!isObject(preset)) throw new Error(`operator config presets.${name} must be an object`)
    assertOnlyKeys(preset, ['capabilities'], `operator config presets.${name}`)
    presets[name] = {
      capabilities: parseCapabilities(
        preset.capabilities,
        `operator config presets.${name}.capabilities`,
      ),
    }
  }
  return presets
}

function parseOperatorConfig(value: unknown): ParsedOperatorConfig {
  if (!isObject(value)) throw new Error('operator config must be a JSON object')
  assertOnlyKeys(
    value,
    ['preset', 'presets', 'capabilities', 'capabilityUsers', 'quotas', 'channelsFile'],
    'operator config',
  )

  if (value.preset !== undefined && (typeof value.preset !== 'string' || !value.preset.trim())) {
    throw new Error('operator config preset must be a non-empty string')
  }
  if (
    value.channelsFile !== undefined &&
    (typeof value.channelsFile !== 'string' || !value.channelsFile.trim())
  ) {
    throw new Error('operator config channelsFile must be a non-empty string')
  }

  const presets = parsePresets(value.presets)
  const preset = value.preset as string | undefined
  if (preset !== undefined && !Object.hasOwn(presets, preset)) {
    throw new Error(`operator config selects unknown preset: ${preset}`)
  }

  return {
    preset,
    presets,
    capabilities: parseCapabilities(value.capabilities, 'operator config capabilities'),
    capabilityUsers: parseCapabilityUsers(value.capabilityUsers),
    quotas: parseQuotas(value.quotas),
    channelsFile: typeof value.channelsFile === 'string' ? value.channelsFile.trim() : null,
  }
}

function defaults(file: string | null = null): ResolvedOperatorConfig {
  const capabilities = {} as Record<CapabilityKey, boolean>
  const capabilitySources = {} as Record<CapabilityKey, OperatorValueSource>
  for (const key of capabilityKeys) {
    capabilities[key] = CAPABILITIES[key].defaultValue
    capabilitySources[key] = 'default'
  }

  const quotas = {} as Record<QuotaKey, number>
  const quotaSources = {} as Record<QuotaKey, OperatorValueSource>
  for (const key of quotaKeys) {
    quotas[key] = QUOTAS[key].defaultValue
    quotaSources[key] = 'default'
  }

  return {
    capabilities,
    capabilitySources,
    capabilityUsers: {},
    quotas,
    quotaSources,
    channelsFile: null,
    file,
    loaded: false,
  }
}

/** 同步依赖登录：登录关闭时视为关，而不是像 self-register 那样拒绝启动。 */
function applyCapabilityDependencies(capabilities: Record<CapabilityKey, boolean>): void {
  if (!capabilities['accounts:login']) capabilities['accounts:sync'] = false
  if (!capabilities['agent:chat']) capabilities['agent:production'] = false
}

function assertCapabilityCompatibility(capabilities: CapabilityValues): void {
  if (capabilities['accounts:self-register'] && !capabilities['accounts:login']) {
    throw new Error('accounts:self-register requires accounts:login')
  }
  // 没有积分体系就没有「免积分」可言：开着只会在页脚挂一句没有对照物的营销话术。
  if (capabilities['billing:chat-free'] && !capabilities['billing:credits']) {
    throw new Error('billing:chat-free requires billing:credits')
  }
  if (!capabilities['billing:credits']) return
  if (!capabilities['accounts:login']) {
    throw new Error('billing:credits requires accounts:login')
  }
}

function resolveParsedConfig(parsed: ParsedOperatorConfig, file: string): ResolvedOperatorConfig {
  const resolved = defaults(file)
  const capabilities = { ...resolved.capabilities }
  const capabilitySources = { ...resolved.capabilitySources }
  const quotas = { ...resolved.quotas }
  const quotaSources = { ...resolved.quotaSources }

  if (parsed.preset !== undefined) {
    for (const [key, enabled] of Object.entries(parsed.presets[parsed.preset]!.capabilities)) {
      capabilities[key as CapabilityKey] = enabled
      capabilitySources[key as CapabilityKey] = `preset:${parsed.preset}`
    }
  }
  for (const [key, enabled] of Object.entries(parsed.capabilities)) {
    capabilities[key as CapabilityKey] = enabled
    capabilitySources[key as CapabilityKey] = 'file'
  }
  for (const [key, quota] of Object.entries(parsed.quotas)) {
    quotas[key as QuotaKey] = quota
    quotaSources[key as QuotaKey] = 'file'
  }

  applyCapabilityDependencies(capabilities)
  if (!capabilities['accounts:sync'] || quotas['sync:attachment-lease-seconds'] <= 0)
    capabilities['agent:attachments'] = false
  if (
    !capabilities['agent:chat'] ||
    !capabilities['agent:attachments'] ||
    !capabilities['accounts:login']
  )
    capabilities['agent:batch-plans'] = false
  if (!capabilities['agent:batch-plans']) capabilities['agent:batch-execution'] = false
  for (const [key, maximum] of [
    ['agent:attachment-logical-references', 100],
    ['agent:attachment-image-pixels', MEDIA_UPLOAD_MAX_PIXELS],
    ['agent:attachment-upload-concurrency', 4],
  ] as const) {
    if (quotas[key] > maximum) throw new Error(`${key} must not exceed ${maximum}`)
  }
  if (
    !capabilities['agent:attachments'] ||
    !capabilities['agent:chat'] ||
    quotas['sync:asset-image-bytes'] <= 0 ||
    quotas['agent:attachment-logical-references'] <= 0 ||
    quotas['agent:attachment-image-bytes'] <= 0 ||
    quotas['agent:attachment-image-pixels'] <= 0 ||
    quotas['agent:attachment-upload-concurrency'] <= 0
  )
    capabilities['agent:bulk-attachments'] = false
  assertCapabilityCompatibility(capabilities)
  return {
    capabilities,
    capabilitySources,
    capabilityUsers: parsed.capabilityUsers,
    quotas,
    quotaSources,
    channelsFile: parsed.channelsFile,
    file,
    loaded: true,
  }
}

export function loadOperatorConfig(file: string | null): ResolvedOperatorConfig {
  if (!file) return defaults()

  let source: string
  try {
    source = readFileSync(file, 'utf8')
  } catch (error) {
    if (isObject(error) && error.code === 'ENOENT') return defaults(file)
    throw new Error(`Cannot read operator config ${file}`, { cause: error })
  }

  let value: unknown
  try {
    value = JSON.parse(source)
  } catch (error) {
    throw new Error(`Operator config ${file} is not valid JSON`, { cause: error })
  }

  try {
    return resolveParsedConfig(parseOperatorConfig(value), file)
  } catch (error) {
    const reason = error instanceof Error ? `: ${error.message}` : ''
    throw new Error(`Operator config ${file} is invalid${reason}`, { cause: error })
  }
}

export interface OperatorRuntimePrerequisites {
  readonly auth: { readonly internalApiToken: string }
  readonly email: {
    readonly resendApiKey: string
    readonly from: string
    readonly codeSecret: string
  }
  readonly agent: { readonly model: string }
}

/** Shared startup and hot-candidate checks; callers supply the actual runtime credentials. */
export function assertOperatorRuntimePrerequisites(
  capabilities: CapabilityValues,
  runtime: OperatorRuntimePrerequisites,
): void {
  if (capabilities['accounts:login'] && !runtime.auth.internalApiToken) {
    throw new Error('Missing env: INTERNAL_API_TOKEN')
  }
  if (capabilities['accounts:email-verification']) {
    if (!capabilities['accounts:self-register']) {
      throw new Error('accounts:email-verification requires the accounts:self-register capability')
    }
    if (!runtime.email.resendApiKey) throw new Error('Missing env: RESEND_API_KEY')
    if (!runtime.email.from) throw new Error('Missing env: EMAIL_FROM')
    if (
      runtime.email.from.startsWith('"') ||
      runtime.email.from.endsWith('"') ||
      !/^(?:[^<>]+ <)?[^@\s<>]+@[^@\s<>]+>$|^[^@\s<>]+@[^@\s<>]+$/.test(runtime.email.from)
    ) {
      throw new Error('EMAIL_FROM must be an email or Name <email@example.com> without quotes')
    }
    if (runtime.email.codeSecret.length < 32) {
      throw new Error('EMAIL_CODE_SECRET must be at least 32 characters')
    }
  }
  if (capabilities['agent:chat'] && !runtime.agent.model) {
    throw new Error('Missing env: AGENT_CHAT_MODEL (required by agent:chat)')
  }
}

/** Validate a complete effective snapshot using startup runtime, dependency and derived rules. */
export function validateOperatorConfigValues(
  base: ResolvedOperatorConfig,
  capabilities: CapabilityValues,
  quotas: QuotaValues,
  runtime: OperatorRuntimePrerequisites,
): ResolvedOperatorConfig {
  const resolved = resolveParsedConfig(
    {
      capabilities: parseCapabilities(capabilities, 'operator config capabilities'),
      quotas: parseQuotas(quotas),
      capabilityUsers: base.capabilityUsers,
      channelsFile: base.channelsFile,
      presets: {},
    },
    base.file ?? '',
  )
  assertOperatorRuntimePrerequisites(resolved.capabilities, runtime)
  return { ...base, capabilities: resolved.capabilities, quotas: resolved.quotas }
}

export function evaluateCapability(config: ResolvedOperatorConfig, key: string): boolean {
  return Object.hasOwn(CAPABILITIES, key) ? config.capabilities[key as CapabilityKey] : false
}

export function hasCapability(config: ResolvedOperatorConfig, key: CapabilityKey): boolean {
  return evaluateCapability(config, key)
}

export const BULK_ATTACHMENT_MAX_REFERENCES = 100

export function attachmentLimits(config: ResolvedOperatorConfig): AttachmentLimits | undefined {
  if (!config.capabilities['agent:bulk-attachments']) return undefined
  return {
    logicalReferences: config.quotas['agent:attachment-logical-references'],
    imageBytes: Math.min(
      config.quotas['agent:attachment-image-bytes'],
      config.quotas['sync:asset-image-bytes'],
      MAX_IMAGE_UPLOAD_BYTES,
    ),
    imagePixels: config.quotas['agent:attachment-image-pixels'],
    uploadConcurrency: config.quotas['agent:attachment-upload-concurrency'],
  }
}

/** 普通云媒体的单张上限：与 `reserveMedia` 不带用途时、`completeMedia` 的像素上限同源。 */
export function mediaLimits(config: ResolvedOperatorConfig): MediaLimits | undefined {
  if (!config.capabilities['accounts:sync']) return undefined
  return {
    imageBytes: Math.min(config.quotas['sync:asset-image-bytes'], MAX_IMAGE_UPLOAD_BYTES),
    imagePixels: MEDIA_UPLOAD_MAX_PIXELS,
  }
}

/**
 * 生成记录的保留天数与开始日期，只在到期删除真正启用时给出：dry-run 或没填日期时不对用户承诺「只留 N 天」。
 * 开始日期之前就给，前端据此提前预告。
 */
export function generationRetention(
  config: ResolvedOperatorConfig,
): { days: number; startsAt: number } | undefined {
  const days = config.quotas['sync:generation-retention-days']
  const enabled = (['accounts:sync', 'sync:media-cleanup', 'sync:media-retention'] as const).every(
    (key) => config.capabilities[key],
  )
  if (!enabled) return undefined
  const startsAt = retentionStartsAt(config.quotas['sync:generation-retention-start'])
  return days > 0 && startsAt !== undefined ? { days, startsAt } : undefined
}

export function clientCapabilityManifest(config: ResolvedOperatorConfig): ClientCapabilityManifest {
  const manifest = {} as Record<ClientCapabilityKey, boolean>
  for (const key of clientCapabilityKeys) manifest[key] = config.capabilities[key]
  const limits = attachmentLimits(config)
  const media = mediaLimits(config)
  const retention = generationRetention(config)
  return {
    ...manifest,
    ...(limits ? { attachmentLimits: limits } : {}),
    ...(media ? { mediaLimits: media } : {}),
    ...(retention
      ? {
          generationRetentionDays: retention.days,
          generationRetentionStartsAt: retention.startsAt,
        }
      : {}),
  }
}

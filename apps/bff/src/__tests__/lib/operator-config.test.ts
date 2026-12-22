import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { CapabilityKey } from '@image-playground/shared'
import {
  clientCapabilityManifest,
  evaluateCapability,
  hasCapability,
  loadOperatorConfig,
} from '../../lib/operator-config'

const appRoot = resolve(import.meta.dir, '../../..')
const sampleFile = join(appRoot, 'operator-config.example.json')
const temporaryDirectories: string[] = []

function temporaryFile(contents: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'image-playground-operator-config-'))
  temporaryDirectories.push(directory)
  const file = join(directory, 'operator.json')
  writeFileSync(file, contents)
  return file
}

async function configModuleExitCode(operatorConfigFile: string): Promise<number> {
  const child = Bun.spawn([process.execPath, '--eval', "await import('./src/config.ts')"], {
    cwd: appRoot,
    env: {
      ...process.env,
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgresql://localhost/image_playground_test',
      OPERATOR_CONFIG_FILE: operatorConfigFile,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  return child.exited
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('operator config', () => {
  it('starts with closed defaults when the configured file is missing', async () => {
    const missing = join(tmpdir(), `missing-operator-config-${crypto.randomUUID()}.json`)
    const resolved = loadOperatorConfig(missing)
    expect(resolved.loaded).toBe(false)

    expect(Object.values(resolved.capabilities).every((value) => value === false)).toBe(true)
    expect(resolved.quotas['sync:asset-image-bytes']).toBe(50 * 1024 * 1024)
    expect(resolved.quotas['sync:user-asset-bytes']).toBe(500 * 1024 * 1024)
    expect(resolved.quotas['sync:user-media-bytes']).toBe(100 * 1024 * 1024 * 1024)
    expect(Object.values(resolved.quotaSources).every((source) => source === 'default')).toBe(true)
    expect(Object.values(resolved.capabilitySources).every((source) => source === 'default')).toBe(
      true,
    )
    expect(await configModuleExitCode(missing)).toBe(0)
  })

  it('expands the selected preset, applies file overrides, and discards preset state', () => {
    const resolved = loadOperatorConfig(sampleFile)
    expect(resolved.loaded).toBe(true)

    expect(resolved.capabilities['accounts:login']).toBe(true)
    expect(resolved.capabilitySources['accounts:login']).toBe('preset:authenticated-example')
    expect(resolved.capabilities['billing:credits']).toBe(false)
    expect(resolved.capabilitySources['billing:credits']).toBe('file')
    expect(resolved.quotas['generation:daily-images']).toBe(0)
    expect(resolved.quotaSources['generation:daily-images']).toBe('file')
    expect(resolved.quotas['sync:asset-image-bytes']).toBe(50 * 1024 * 1024)
    expect(resolved.quotas['sync:user-asset-bytes']).toBe(500 * 1024 * 1024)
    expect(resolved.quotas['sync:user-media-bytes']).toBe(100 * 1024 * 1024 * 1024)
    expect(resolved.quotaSources['sync:user-media-bytes']).toBe('file')
    expect(resolved.channelsFile).toBe('/run/operator/channels.json')
    expect(resolved).not.toHaveProperty('preset')
    expect(resolved).not.toHaveProperty('presets')
  })

  it('fails startup when a present file is malformed or schema-invalid', async () => {
    const malformed = temporaryFile('{')
    const invalid = temporaryFile(
      JSON.stringify({ config: { channelsFile: '/tmp/channels.json' } }),
    )

    expect(() => loadOperatorConfig(malformed)).toThrow()
    expect(() => loadOperatorConfig(invalid)).toThrow()
    expect(await configModuleExitCode(malformed)).not.toBe(0)
    expect(await configModuleExitCode(invalid)).not.toBe(0)
  })

  it('rejects billing without login', () => {
    const withoutLogin = temporaryFile(
      JSON.stringify({
        capabilities: {
          'accounts:login': false,
          'billing:credits': true,
          'generation:byok': false,
        },
      }),
    )
    const registrationWithoutLogin = temporaryFile(
      JSON.stringify({
        capabilities: {
          'accounts:login': false,
          'accounts:self-register': true,
        },
      }),
    )

    expect(() => loadOperatorConfig(registrationWithoutLogin)).toThrow(
      'accounts:self-register requires accounts:login',
    )
    expect(() => loadOperatorConfig(withoutLogin)).toThrow(
      'billing:credits requires accounts:login',
    )
  })

  it('ignores a retired generation:byok flag in an older operator file', () => {
    const file = temporaryFile(
      JSON.stringify({
        capabilities: {
          'accounts:login': true,
          'billing:credits': true,
          'generation:byok': true,
        },
      }),
    )
    const resolved = loadOperatorConfig(file)
    expect(resolved.capabilities['billing:credits']).toBe(true)
    expect(resolved.capabilities).not.toHaveProperty('generation:byok')
  })

  it('treats accounts:sync as off when login is off', () => {
    const syncWithoutLogin = temporaryFile(
      JSON.stringify({
        capabilities: {
          'accounts:login': false,
          'accounts:sync': true,
        },
      }),
    )
    const syncWithLogin = temporaryFile(
      JSON.stringify({
        capabilities: {
          'accounts:login': true,
          'accounts:sync': true,
        },
      }),
    )

    expect(loadOperatorConfig(syncWithoutLogin).capabilities['accounts:sync']).toBe(false)
    expect(loadOperatorConfig(syncWithLogin).capabilities['accounts:sync']).toBe(true)
  })

  it('ignores retired capabilities left in an older file but still rejects unknown ones', async () => {
    const retired = temporaryFile(
      JSON.stringify({
        capabilities: {
          'quota:daily': true,
          'canvas:nodes': false,
          'canvas:blank-generate': true,
          'canvas:node-run': false,
          'canvas:script': true,
          'generation:storyboard': true,
          'matte:server': true,
          'remix:analyze': false,
          'remix:listing': true,
        },
      }),
    )
    const resolved = loadOperatorConfig(retired)
    expect(resolved.capabilities['quota:daily']).toBe(true)
    expect(evaluateCapability(resolved, 'canvas:nodes')).toBe(false)
    expect(resolved.capabilities).not.toHaveProperty('canvas:nodes')
    expect(evaluateCapability(resolved, 'matte:server')).toBe(false)
    expect(evaluateCapability(resolved, 'generation:storyboard')).toBe(false)
    expect(resolved.capabilities).not.toHaveProperty('matte:server')
    expect(await configModuleExitCode(retired)).toBe(0)

    const unknown = temporaryFile(JSON.stringify({ capabilities: { 'made:up': true } }))
    expect(() => loadOperatorConfig(unknown)).toThrow('unknown capability: made:up')
  })

  // 配额退役时生产配置文件里那个键还在，跳不掉就是 BFF 起不来——这条路以前没有测试。
  it('ignores retired quotas left in an older file but still rejects unknown ones', () => {
    const retired = temporaryFile(
      JSON.stringify({
        quotas: { 'agent:compaction-max-folds': 5, 'agent:compaction-keep-tokens': 6_000 },
      }),
    )
    const resolved = loadOperatorConfig(retired)
    expect(resolved.quotas['agent:compaction-keep-tokens']).toBe(6_000)
    expect(resolved.quotas).not.toHaveProperty('agent:compaction-max-folds')

    const unknown = temporaryFile(JSON.stringify({ quotas: { 'made:up': 1 } }))
    expect(() => loadOperatorConfig(unknown)).toThrow('unknown quota: made:up')
  })

  it('keeps known keys typed while evaluating runtime unknown keys as false', () => {
    const known: CapabilityKey = 'accounts:login'
    const resolved = loadOperatorConfig(sampleFile)

    expect(hasCapability(resolved, known)).toBe(true)
    expect(() => evaluateCapability(resolved, 'unknown:capability')).not.toThrow()
    expect(evaluateCapability(resolved, 'unknown:capability')).toBe(false)
  })
})

it('ignores retired canvas flags and per-user grants left in an older file', () => {
  const resolved = loadOperatorConfig(
    temporaryFile(
      JSON.stringify({
        capabilities: {
          'accounts:login': true,
          'canvas:nodes': true,
          'canvas:blank-generate': true,
          'canvas:node-run': true,
          'canvas:script': false,
        },
        capabilityUsers: {
          'user-allowed': ['canvas:blank-generate', 'canvas:node-run', 'canvas:script'],
        },
      }),
    ),
  )
  expect(resolved.capabilities).not.toHaveProperty('canvas:nodes')
  expect(resolved.capabilities).not.toHaveProperty('canvas:script')
  expect(resolved.capabilityUsers['user-allowed']).toEqual([])
  expect(() =>
    loadOperatorConfig(
      temporaryFile(
        JSON.stringify({
          capabilityUsers: { 'user-allowed': ['accounts:login'] },
        }),
      ),
    ),
  ).toThrow('unsupported capability')
})

it('only advertises bulk attachments after explicit resource limits and dependencies are ready', () => {
  const capabilities = {
    'accounts:login': true,
    'accounts:sync': true,
    'agent:chat': true,
    'agent:attachments': true,
    'agent:bulk-attachments': true,
  }
  const quotas = {
    'sync:attachment-lease-seconds': 120,
    'sync:asset-image-bytes': 1_000_000,
    'agent:attachment-logical-references': 100,
    'agent:attachment-image-bytes': 2_000_000,
    'agent:attachment-image-pixels': 20_000_000,
    'agent:attachment-upload-concurrency': 2,
  }
  const manifest = (value: unknown) =>
    clientCapabilityManifest(loadOperatorConfig(temporaryFile(JSON.stringify(value))))
  expect(manifest({ capabilities, quotas })).toMatchObject({
    'agent:bulk-attachments': true,
    attachmentLimits: {
      logicalReferences: 100,
      imageBytes: 1_000_000,
      imagePixels: 20_000_000,
      uploadConcurrency: 2,
    },
  })
  for (const value of [
    { capabilities, quotas: { 'sync:attachment-lease-seconds': 120 } },
    { capabilities: { ...capabilities, 'agent:chat': false }, quotas },
    { capabilities: { ...capabilities, 'accounts:login': false }, quotas },
    { capabilities: { ...capabilities, 'agent:bulk-attachments': false }, quotas },
  ]) {
    const closed = manifest(value)
    expect(closed['agent:bulk-attachments']).toBe(false)
    expect(closed).not.toHaveProperty('attachmentLimits')
  }
  for (const invalid of [
    { 'agent:attachment-logical-references': 101 },
    { 'agent:attachment-image-pixels': 1_000_000_001 },
    { 'agent:attachment-upload-concurrency': 5 },
  ]) {
    expect(() => manifest({ capabilities, quotas: { ...quotas, ...invalid } })).toThrow()
  }
})

it('client manifest carries the ordinary media limit whenever cloud sync is on', () => {
  const manifest = (value: unknown) =>
    clientCapabilityManifest(loadOperatorConfig(temporaryFile(JSON.stringify(value))))
  const synced = manifest({
    capabilities: { 'accounts:login': true, 'accounts:sync': true, 'agent:attachments': false },
    quotas: { 'sync:asset-image-bytes': 10_485_760 },
  })
  expect(synced['agent:attachments']).toBe(false)
  expect(synced.mediaLimits).toEqual({ imageBytes: 10_485_760, imagePixels: 1_000_000_000 })
  expect(
    manifest({
      capabilities: { 'accounts:login': true, 'accounts:sync': true },
      quotas: { 'sync:asset-image-bytes': 200 * 1024 * 1024 },
    }).mediaLimits?.imageBytes,
  ).toBe(50 * 1024 * 1024)
  expect(
    manifest({ capabilities: { 'accounts:login': true, 'accounts:sync': false } }),
  ).not.toHaveProperty('mediaLimits')
})

it('client manifest promises a retention period only once retention actually deletes', () => {
  const manifest = (value: unknown) =>
    clientCapabilityManifest(loadOperatorConfig(temporaryFile(JSON.stringify(value))))
  const synced = { 'accounts:login': true, 'accounts:sync': true }
  const expiring = { ...synced, 'sync:media-cleanup': true, 'sync:media-retention': true }
  const start = { 'sync:generation-retention-start': 20270122 }
  // 默认 dry-run、或只清理已删作品：不对用户承诺保留天数。
  for (const capabilities of [
    synced,
    { ...synced, 'sync:media-cleanup': true },
    { ...synced, 'sync:media-retention': true },
  ])
    expect(manifest({ capabilities, quotas: start })).not.toHaveProperty('generationRetentionDays')
  expect(manifest({ capabilities: expiring, quotas: start })).toMatchObject({
    generationRetentionDays: 30,
    generationRetentionStartsAt: Date.parse('2027-01-22T00:00:00+08:00'),
  })
  expect(
    manifest({
      capabilities: expiring,
      quotas: { ...start, 'sync:generation-retention-days': 45 },
    }).generationRetentionDays,
  ).toBe(45)
  // 没填日期、日期不存在、或保留天数为 0：都不删，也不提示。
  for (const quotas of [
    {},
    { 'sync:generation-retention-start': 20270230 },
    { ...start, 'sync:generation-retention-days': 0 },
  ])
    expect(manifest({ capabilities: expiring, quotas })).not.toHaveProperty(
      'generationRetentionDays',
    )
})

// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

const root = resolve(__dirname, '../../../../..')
const script = join(root, 'scripts/upload-posthog-sourcemaps.sh')

let dist: string
let stubBin: string

beforeEach(async () => {
  dist = await mkdtemp(join(tmpdir(), 'posthog-sourcemaps-'))
  stubBin = await mkdtemp(join(tmpdir(), 'posthog-stub-bin-'))
  await mkdir(join(dist, 'assets'))
  await writeFile(join(dist, 'assets/main-abc-12345678.js'), 'export {}')
  await writeFile(join(dist, 'assets/main-abc-12345678.js.map'), '{}')
  await writeFile(join(dist, 'assets/lazy-def-12345678.js.map'), '{}')
})
afterEach(async () => {
  await rm(dist, { recursive: true, force: true })
  await rm(stubBin, { recursive: true, force: true })
})

/** 只带最小环境，保证外面的 POSTHOG_* 不会漏进来影响判断。 */
function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync('sh', [script, ...args], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir(), ...env },
    encoding: 'utf8',
  })
}

const assetFiles = async () => (await readdir(join(dist, 'assets'))).sort()

it('refuses to run without a dist directory', () => {
  expect(run([]).status).toBe(1)
  expect(run([join(dist, 'missing')]).status).toBe(1)
})

it('skips without a key but still removes every .map so none can be deployed', async () => {
  const result = run([dist])
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('skipped')
  expect(await assetFiles()).toEqual(['main-abc-12345678.js'])
})

it('skips when the project id is missing', async () => {
  const result = run([dist], { POSTHOG_CLI_API_KEY: 'fixture-key' })
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('skipped')
  expect(await assetFiles()).toEqual(['main-abc-12345678.js'])
})

it('does not block the release when the CLI download fails, and still removes every .map', async () => {
  const curl = join(stubBin, 'curl')
  await writeFile(curl, '#!/bin/sh\nexit 22\n')
  await chmod(curl, 0o755)
  const result = run([dist], {
    POSTHOG_CLI_API_KEY: 'fixture-key',
    POSTHOG_CLI_PROJECT_ID: '1',
    PATH: `${stubBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
  })
  expect(result.status).toBe(0)
  expect(`${result.stdout}${result.stderr}`).toContain('Failed to download posthog-cli')
  expect(`${result.stdout}${result.stderr}`).not.toContain('fixture-key')
  expect(await assetFiles()).toEqual(['main-abc-12345678.js'])
})

it('does not block the release when the downloaded CLI fails its SHA256 check', async () => {
  const curl = join(stubBin, 'curl')
  // 假装下载成功，但内容不是固定版本的 posthog-cli。
  await writeFile(
    curl,
    '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\necho tampered > "$out"\n',
  )
  await chmod(curl, 0o755)
  const result = run([dist], {
    POSTHOG_CLI_API_KEY: 'fixture-key',
    POSTHOG_CLI_PROJECT_ID: '1',
    PATH: `${stubBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
  })
  expect(result.status).toBe(0)
  const output = `${result.stdout}${result.stderr}`
  // 不支持的平台会先于校验跳过；两种结果都必须放行发布并清掉 .map。
  expect(output).toMatch(/SHA256 mismatch|unsupported platform/)
  expect(await assetFiles()).toEqual(['main-abc-12345678.js'])
})

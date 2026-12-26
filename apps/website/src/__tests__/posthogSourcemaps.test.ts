import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const SCRIPT = resolve(import.meta.dirname, '../../../../scripts/upload-posthog-sourcemaps.sh')
const WEBSITE_CONFIG = resolve(import.meta.dirname, '../../vite.config.ts')

function makeTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('upload-posthog-sourcemaps.sh', () => {
  it('skips upload without credentials and deletes .map files in both assets and website-assets', () => {
    const dir = makeTempDir('posthog-sourcemaps-nocreds-')
    try {
      mkdirSync(join(dir, 'assets'), { recursive: true })
      mkdirSync(join(dir, 'website-assets'), { recursive: true })
      writeFileSync(join(dir, 'assets/main-abc12345-deadbeef.js'), 'console.log(1)')
      writeFileSync(join(dir, 'assets/main-abc12345-deadbeef.js.map'), '{}')
      writeFileSync(join(dir, 'website-assets/index-abc12345-deadbeef.js'), 'console.log(2)')
      writeFileSync(join(dir, 'website-assets/index-abc12345-deadbeef.js.map'), '{}')

      const stdout = execFileSync('sh', [SCRIPT, dir], {
        env: { PATH: process.env.PATH ?? '' },
        encoding: 'utf8',
      })
      expect(stdout).toMatch(/POSTHOG_CLI_API_KEY or POSTHOG_CLI_PROJECT_ID is not set/)
      expect(existsSync(join(dir, 'assets/main-abc12345-deadbeef.js'))).toBe(true)
      expect(existsSync(join(dir, 'website-assets/index-abc12345-deadbeef.js'))).toBe(true)
      expect(existsSync(join(dir, 'assets/main-abc12345-deadbeef.js.map'))).toBe(false)
      expect(existsSync(join(dir, 'website-assets/index-abc12345-deadbeef.js.map'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('skips upload when neither assets nor website-assets contains .map files', () => {
    const dir = makeTempDir('posthog-sourcemaps-empty-')
    try {
      mkdirSync(join(dir, 'assets'), { recursive: true })
      mkdirSync(join(dir, 'website-assets'), { recursive: true })
      writeFileSync(join(dir, 'assets/main-abc12345.js'), 'console.log(1)')
      writeFileSync(join(dir, 'website-assets/index-abc12345.js'), 'console.log(2)')

      const stdout = execFileSync('sh', [SCRIPT, dir], {
        env: {
          PATH: process.env.PATH ?? '',
          POSTHOG_CLI_API_KEY: 'phx_dummy',
          POSTHOG_CLI_PROJECT_ID: '797563',
        },
        encoding: 'utf8',
      })
      expect(stdout).toMatch(/no \.map files found in .*assets or .*website-assets/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('discovers website-assets-only .map files, stays non-blocking on curl failure, and cleans up .map', () => {
    const dir = makeTempDir('posthog-sourcemaps-website-')
    const binDir = makeTempDir('posthog-sourcemaps-bin-')
    try {
      mkdirSync(join(dir, 'website-assets'), { recursive: true })
      writeFileSync(join(dir, 'website-assets/index-abc12345-deadbeef.js'), 'console.log(2)')
      writeFileSync(join(dir, 'website-assets/index-abc12345-deadbeef.js.map'), '{}')

      const fakeCurl = join(binDir, 'curl')
      writeFileSync(fakeCurl, '#!/bin/sh\nexit 22\n')
      chmodSync(fakeCurl, 0o755)

      const stdout = execFileSync('sh', [SCRIPT, dir], {
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          POSTHOG_CLI_API_KEY: 'phx_dummy',
          POSTHOG_CLI_PROJECT_ID: '797563',
        },
        encoding: 'utf8',
      })
      expect(stdout).not.toMatch(/no \.map files found/)
      expect(stdout).toMatch(/Failed to download posthog-cli/)
      expect(existsSync(join(dir, 'website-assets/index-abc12345-deadbeef.js'))).toBe(true)
      expect(existsSync(join(dir, 'website-assets/index-abc12345-deadbeef.js.map'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(binDir, { recursive: true, force: true })
    }
  })
})

describe('apps/website/vite.config.ts PostHog sourcemap config', () => {
  it('enables hidden client sourcemaps and 8-hex salted website-assets filenames when POSTHOG_SOURCEMAPS=true', async () => {
    const prev = process.env.POSTHOG_SOURCEMAPS
    try {
      process.env.POSTHOG_SOURCEMAPS = 'true'
      const mod = await import(`${WEBSITE_CONFIG}?sourcemaps=true`)
      const clientBuild = mod.default.environments?.client?.build
      expect(clientBuild?.sourcemap).toBe('hidden')
      const output = clientBuild?.rolldownOptions?.output
      expect(output?.entryFileNames).toMatch(/^website-assets\/\[name\]-\[hash\]-[0-9a-f]{8}\.js$/)
      expect(output?.chunkFileNames).toBe(output?.entryFileNames)
    } finally {
      if (prev === undefined) delete process.env.POSTHOG_SOURCEMAPS
      else process.env.POSTHOG_SOURCEMAPS = prev
    }
  })

  it('disables client sourcemaps when POSTHOG_SOURCEMAPS is not true', async () => {
    const prev = process.env.POSTHOG_SOURCEMAPS
    try {
      process.env.POSTHOG_SOURCEMAPS = 'false'
      const mod = await import(`${WEBSITE_CONFIG}?sourcemaps=false`)
      const clientBuild = mod.default.environments?.client?.build
      expect(clientBuild?.sourcemap).toBe(false)
      expect(clientBuild?.rolldownOptions).toBeUndefined()
    } finally {
      if (prev === undefined) delete process.env.POSTHOG_SOURCEMAPS
      else process.env.POSTHOG_SOURCEMAPS = prev
    }
  })
})

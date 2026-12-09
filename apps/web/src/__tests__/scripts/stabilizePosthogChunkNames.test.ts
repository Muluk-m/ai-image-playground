// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 30_000 })

const root = resolve(__dirname, '../../../../..')
const { stabilizeChunkNames } = await import(
  pathToFileURL(join(root, 'scripts/stabilize-posthog-chunk-names.mjs')).href
)
const uploadScript = join(root, 'scripts/upload-posthog-sourcemaps.sh')

/**
 * Stands in for posthog-cli 0.20.2 (event mode). Like the real one it prepends a snippet carrying
 * a chunk id derived from the chunk's own content, appends `//# chunkId=`, and writes the id into
 * the map; with `--release-id` it also embeds a release id, as the real CLI does when it resolves
 * a release. `upload` checks that every map names a JS file that exists and agrees with the file's
 * chunk id, records what it saw in $HOME/uploaded.json, and deletes the maps on --delete-after.
 */
const FAKE_CLI = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const args = process.argv.slice(2)
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const dir = flag('--directory')
const log = (entry) => fs.appendFileSync(path.join(process.env.HOME, 'calls.log'), JSON.stringify(entry) + '\\n')
const chunkId = (text) => {
  const h = crypto.createHash('sha256').update(text).digest('hex')
  return [h.slice(0, 8), h.slice(8, 12), '5' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-')
}
const jsFiles = () => fs.readdirSync(dir).filter((f) => f.endsWith('.js') && fs.existsSync(path.join(dir, f + '.map')))
if (args[1] === 'inject') {
  log({ cmd: 'inject', cwd: process.cwd(), dir })
  process.on('exit', () => {
    // Test hook: leave one map unparsable, so the step after inject has something to trip on.
    if (!fs.existsSync(path.join(process.env.HOME, 'corrupt-map'))) return
    const map = jsFiles()[0] + '.map'
    fs.writeFileSync(path.join(dir, map), '{not json')
  })
  const release = flag('--release-id') || (fs.existsSync(path.join(process.env.HOME, 'release-id')) ? 'release-1' : undefined)
  for (const f of jsFiles()) {
    const file = path.join(dir, f)
    const text = fs.readFileSync(file, 'utf8')
    const id = chunkId(text)
    const snippet = '!function(){try{var e=globalThis;' + (release ? 'e._posthogReleaseId=e._posthogReleaseId||"' + release + '";' : '') + 'e._posthogChunkIds=e._posthogChunkIds||{},e._posthogChunkIds[(new Error).stack]="' + id + '"}catch(e){}}();'
    fs.writeFileSync(file, snippet + text + '\\n//# chunkId=' + id)
    const mapFile = file + '.map'
    const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'))
    map.chunk_id = id
    fs.writeFileSync(mapFile, JSON.stringify(map))
  }
} else if (args[1] === 'upload') {
  log({ cmd: 'upload', cwd: process.cwd(), dir })
  const uploaded = []
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.js.map'))) {
    const map = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
    const served = map.file.split('/').pop()
    if (!fs.existsSync(path.join(dir, served))) throw new Error(f + ' names missing file ' + map.file)
    const text = fs.readFileSync(path.join(dir, served), 'utf8')
    if (!text.includes('chunkId=' + map.chunk_id)) throw new Error(f + ' chunk id does not match ' + served)
    uploaded.push({ chunk_id: map.chunk_id, file: served })
  }
  fs.writeFileSync(path.join(process.env.HOME, 'uploaded.json'), JSON.stringify(uploaded))
  if (args.includes('--delete-after')) for (const f of fs.readdirSync(dir)) if (f.endsWith('.map')) fs.rmSync(path.join(dir, f))
} else {
  process.exit(2)
}
`

interface Parts {
  vendor?: string
  lazy?: string
  main?: string
  /** Order of the entry's dependency list; the chunks, and so their Rollup names, stay the same. */
  order?: 'vendor-first' | 'lazy-first'
}

/** Rollup's shape: 8 url-safe characters over the chunk's content and the names it references. */
const rollupHash = (...parts: string[]) =>
  createHash('sha256').update(parts.join('\0')).digest('base64url').slice(0, 8)

/** A Vite-like dist: hidden sourcemaps, so no `sourceMappingURL` comments except the one we add. */
async function writeDist(
  dist: string,
  { vendor = 'v1', lazy = 'l1', main = 'm1', order = 'vendor-first' }: Parts = {},
) {
  const hv = rollupHash('vendor', vendor)
  const hl = rollupHash('lazy', lazy, hv)
  const hm = rollupHash('main', main, hv, hl)
  const files: Record<string, string> = {
    [`react-vendor-${hv}.js`]: `export const react="${vendor}";`,
    [`Lazy-${hl}.js`]: `import{react}from"./react-vendor-${hv}.js";export const lazy="${lazy}"+react;\n//# sourceMappingURL=Lazy-${hl}.js.map`,
    [`main-${hm}.js`]: `import{react}from"./react-vendor-${hv}.js";const deps=${JSON.stringify(order === 'vendor-first' ? [`assets/react-vendor-${hv}.js`, `assets/Lazy-${hl}.js`] : [`assets/Lazy-${hl}.js`, `assets/react-vendor-${hv}.js`])};export const run=()=>import("./Lazy-${hl}.js");const m="${main}";`,
  }
  await mkdir(join(dist, 'assets'), { recursive: true })
  await mkdir(join(dist, 'en'), { recursive: true })
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(dist, 'assets', name), body)
    // Vite writes `file` both as a bare name and as `assets/<name>`; keep both shapes covered.
    const file = name.startsWith('Lazy') ? `assets/${name}` : name
    await writeFile(
      join(dist, 'assets', `${name}.map`),
      JSON.stringify({ version: 3, file, sources: ['src/x.ts'], mappings: 'AAAA' }),
    )
  }
  await writeFile(
    join(dist, 'assets', 'style-AbCdEf12.css'),
    `body{background:url(bg-12345678.png)}`,
  )
  await writeFile(
    join(dist, 'workbench.html'),
    `<script type="module" crossorigin src="/assets/main-${hm}.js"></script><link rel="modulepreload" href="/assets/react-vendor-${hv}.js">`,
  )
  await writeFile(
    join(dist, 'en', 'index.html'),
    `<link rel="modulepreload" href="/assets/Lazy-${hl}.js">`,
  )
  await writeFile(
    join(dist, '_headers'),
    `/assets/react-vendor-${hv}.js\n  Cache-Control: immutable\n`,
  )
  return { hv, hl, hm }
}

async function injectFake(dist: string, bin: string, extra: string[] = []) {
  const home = join(dist, '..', 'home-inject')
  await mkdir(home, { recursive: true })
  const result = spawnSync(
    bin,
    ['sourcemap', 'inject', '--directory', join(dist, 'assets'), ...extra],
    { env: { PATH: process.env.PATH ?? '', HOME: home }, encoding: 'utf8' },
  )
  expect(result.status, result.stderr).toBe(0)
}

const REF = /(?<![A-Za-z0-9_$.-])([A-Za-z0-9_$.-]+-[A-Za-z0-9_-]{8}\.js)(?![A-Za-z0-9_$-])/g

async function texts(dir: string): Promise<[string, string][]> {
  const out: [string, string][] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await texts(path)))
    else if (!/\.(map|png)$/.test(entry.name)) out.push([path, await readFile(path, 'latin1')])
  }
  return out
}

/** Every `<name>-<hash>.js` mentioned anywhere in the bundle is a file that is served. */
async function danglingReferences(dist: string) {
  const present = new Set(await readdir(join(dist, 'assets')))
  const missing: string[] = []
  for (const [path, text] of await texts(dist))
    for (const [, name] of text.matchAll(REF))
      if (!present.has(name)) missing.push(`${path}: ${name}`)
  return missing
}

let tmp: string
let bin: string
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'posthog-names-'))
  bin = join(tmp, 'posthog-cli')
  await writeFile(bin, FAKE_CLI)
  await chmod(bin, 0o755)
})
afterEach(() => rm(tmp, { recursive: true, force: true }))

/** Build, inject, rename: what the release does to one build. */
async function release(name: string, parts: Parts = {}, extra: string[] = []) {
  const dist = join(tmp, name)
  await writeDist(dist, parts)
  await injectFake(dist, bin, extra)
  const result = await stabilizeChunkNames(dist)
  return { dist, ...result }
}

const served = async (dist: string) => (await readdir(join(dist, 'assets'))).sort()
const pick = (names: string[], prefix: string) => {
  const name = names.find((n) => n.startsWith(prefix) && n.endsWith('.js'))
  if (!name) throw new Error(`no ${prefix} chunk`)
  return name
}

it('keeps the file name of an unchanged vendor chunk across two builds', async () => {
  const a = await release('a', { main: 'm1' })
  const b = await release('b', { main: 'm2' })
  const namesA = await served(a.dist)
  const namesB = await served(b.dist)

  const vendorA = pick(namesA, 'react-vendor')
  expect(pick(namesB, 'react-vendor')).toBe(vendorA)
  expect(await readFile(join(b.dist, 'assets', vendorA))).toEqual(
    await readFile(join(a.dist, 'assets', vendorA)),
  )
  // The lazy chunk's own bytes and references did not change either.
  expect(pick(namesB, 'Lazy')).toBe(pick(namesA, 'Lazy'))
  // The entry changed, so it gets a new name.
  expect(pick(namesB, 'main')).not.toBe(pick(namesA, 'main'))
})

it('gives a changed chunk a new name, and the chunks that reference it too', async () => {
  const a = await release('a', { lazy: 'l1' })
  const b = await release('b', { lazy: 'l2' })
  const namesA = await served(a.dist)
  const namesB = await served(b.dist)

  expect(pick(namesB, 'Lazy')).not.toBe(pick(namesA, 'Lazy'))
  // main imports the lazy chunk by name, so its bytes changed.
  expect(pick(namesB, 'main')).not.toBe(pick(namesA, 'main'))
  expect(pick(namesB, 'react-vendor')).toBe(pick(namesA, 'react-vendor'))
})

it('never serves different bytes under the same name', async () => {
  const bytes = new Map<string, string>()
  for (const [index, parts] of [{}, { main: 'm2' }, { lazy: 'l2' }, { vendor: 'v2' }].entries()) {
    const { dist } = await release(`build-${index}`, parts)
    for (const name of await served(dist)) {
      if (!name.endsWith('.js')) continue
      const body = await readFile(join(dist, 'assets', name), 'latin1')
      expect(bytes.get(name) ?? body, name).toBe(body)
      bytes.set(name, body)
    }
  }
})

it('renames with the same length and rewrites every reference, map included', async () => {
  const before = await writeDist(join(tmp, 'x'), {})
  await injectFake(join(tmp, 'x'), bin)
  const { renamed } = await stabilizeChunkNames(join(tmp, 'x'))
  const dist = join(tmp, 'x')

  expect(renamed.size).toBe(3)
  for (const [from, to] of renamed) expect(to.length).toBe(from.length)
  expect(await danglingReferences(dist)).toEqual([])

  const names = await served(dist)
  const vendor = pick(names, 'react-vendor')
  const lazy = pick(names, 'Lazy')
  const main = pick(names, 'main')
  // HTML, headers, JS imports, the dependency list, dynamic import and the sourceMappingURL comment.
  expect(await readFile(join(dist, 'workbench.html'), 'utf8')).toContain(`/assets/${main}`)
  expect(await readFile(join(dist, 'workbench.html'), 'utf8')).toContain(`/assets/${vendor}`)
  expect(await readFile(join(dist, 'en', 'index.html'), 'utf8')).toContain(`/assets/${lazy}`)
  expect(await readFile(join(dist, '_headers'), 'utf8')).toContain(`/assets/${vendor}`)
  const mainText = await readFile(join(dist, 'assets', main), 'utf8')
  expect(mainText).toContain(`"./${vendor}"`.replace('"./', '"./'))
  expect(mainText).toContain(`"assets/${lazy}"`)
  expect(mainText).toContain(`import("./${lazy}")`)
  expect(await readFile(join(dist, 'assets', lazy), 'utf8')).toContain(
    `sourceMappingURL=${lazy}.map`,
  )
  // Nothing refers to a Rollup name any more, and a hashed non-chunk file keeps its name.
  for (const old of [before.hv, before.hl, before.hm])
    for (const [, text] of await texts(dist)) expect(text).not.toContain(old)
  expect(names).toContain('style-AbCdEf12.css')
  expect(await readFile(join(dist, 'assets', 'style-AbCdEf12.css'), 'utf8')).toContain(
    'bg-12345678.png',
  )

  // Every map sits beside the JS it describes and says so, in the form the bundler wrote.
  for (const name of [vendor, lazy, main]) {
    const map = JSON.parse(await readFile(join(dist, 'assets', `${name}.map`), 'utf8'))
    expect(map.file.split('/').pop()).toBe(name)
    expect(map.file.startsWith('assets/')).toBe(name === lazy)
    expect(map.chunk_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(await readFile(join(dist, 'assets', name), 'utf8')).toContain(`chunkId=${map.chunk_id}`)
  }
})

it('names a chunk differently when only the order of its references differs', async () => {
  // Same chunks, same Rollup names, same references: only their order in the entry differs.
  // Not injected, so no chunk id can tell the two apart: the name alone has to.
  const names: string[] = []
  for (const order of ['vendor-first', 'lazy-first'] as const) {
    const dist = join(tmp, order)
    await writeDist(dist, { order })
    await stabilizeChunkNames(dist)
    const main = pick(await served(dist), 'main')
    names.push(main)
    expect(await danglingReferences(dist)).toEqual([])
  }
  expect(names[0]).not.toBe(names[1])
})

it('refuses to name chunks that carry a release id, and writes nothing', async () => {
  const dist = join(tmp, 'rel')
  const { hv } = await writeDist(dist)
  await injectFake(dist, bin, ['--release-id', 'release-1'])
  const before = await Promise.all(
    (await served(dist)).map(async (name) => [
      name,
      await readFile(join(dist, 'assets', name), 'latin1'),
    ]),
  )
  await expect(stabilizeChunkNames(dist)).rejects.toThrow('release id')
  expect(
    await Promise.all(
      (await served(dist)).map(async (name) => [
        name,
        await readFile(join(dist, 'assets', name), 'latin1'),
      ]),
    ),
  ).toEqual(before)
  expect(await served(dist)).toContain(`react-vendor-${hv}.js`)
})

it('does nothing, and says so, when there is nothing to rename', async () => {
  await mkdir(join(tmp, 'empty', 'assets'), { recursive: true })
  await writeFile(join(tmp, 'empty', 'assets', 'plain-AbCdEf12.js'), 'x')
  expect((await stabilizeChunkNames(join(tmp, 'empty'))).renamed.size).toBe(0)
  await expect(stabilizeChunkNames(join(tmp, 'missing'))).rejects.toThrow('does not exist')
})

/** The whole script with a stand-in for the downloaded CLI, the way a release runs it. */
async function runUploadScript(
  name: string,
  parts: Parts = {},
  env: Record<string, string> = {},
  { corruptMap = false, releaseId = false } = {},
) {
  const dist = join(tmp, name)
  const home = join(tmp, `home-${name}`)
  const stubs = join(tmp, `stubs-${name}`)
  await mkdir(home, { recursive: true })
  await mkdir(stubs, { recursive: true })
  if (corruptMap) await writeFile(join(home, 'corrupt-map'), '')
  if (releaseId) await writeFile(join(home, 'release-id'), '')
  const hashes = await writeDist(dist, parts)

  const archive = join(tmp, 'archive')
  await mkdir(archive, { recursive: true })
  await writeFile(join(archive, 'posthog-cli'), FAKE_CLI)
  await chmod(join(archive, 'posthog-cli'), 0o755)
  const tarball = join(tmp, 'cli.tar.gz')
  spawnSync('tar', ['-czf', tarball, '-C', archive, 'posthog-cli'])

  // The script pins the real archive's SHA-256 per platform; answer with the one it expects.
  const script = await readFile(uploadScript, 'utf8')
  const os = process.platform === 'darwin' ? 'Darwin' : 'Linux'
  const arch = process.arch === 'arm64' ? '(?:arm64|aarch64)' : 'x86_64'
  const sha = script.match(
    new RegExp(`${os}:${arch}[^)]*\\)[^;]*?expected_sha="([0-9a-f]{64})"`, 's'),
  )?.[1]
  expect(sha).toBeTruthy()
  await writeFile(
    join(stubs, 'curl'),
    `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\ncp '${tarball}' "$out"\n`,
  )
  await writeFile(join(stubs, 'sha256sum'), `#!/bin/sh\necho "${sha}  $1"\n`)
  await chmod(join(stubs, 'curl'), 0o755)
  await chmod(join(stubs, 'sha256sum'), 0o755)

  const result = spawnSync('sh', [uploadScript, dist], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: `${stubs}:${process.env.PATH}`,
      HOME: home,
      POSTHOG_CLI_API_KEY: 'phx_test',
      POSTHOG_CLI_PROJECT_ID: '1',
      ...env,
    },
  })
  return { dist, home, result, hashes }
}

it('renames, uploads and ships the renamed bundle with no map left', async () => {
  const { dist, home, result } = await runUploadScript('script-a')
  expect(result.status, result.stderr + result.stdout).toBe(0)

  // No map survives and no staging directory is left beside dist.
  expect((await served(dist)).filter((n) => n.endsWith('.map'))).toEqual([])
  expect(
    (await readdir(tmp)).filter((n) => n.includes('posthog-stage') || n.includes('posthog-prev')),
  ).toEqual([])
  expect(await danglingReferences(dist)).toEqual([])

  // The CLI ran outside the checkout, so it could not resolve a release from git.
  const calls = (await readFile(join(home, 'calls.log'), 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  expect(calls.map((c) => c.cmd)).toEqual(['inject', 'upload'])
  expect(calls[0].cwd.startsWith(root)).toBe(false)

  // What PostHog received names the files that are served.
  const uploaded = JSON.parse(await readFile(join(home, 'uploaded.json'), 'utf8'))
  expect(uploaded.map((u: { file: string }) => u.file).sort()).toEqual(
    (await served(dist)).filter((n) => n.endsWith('.js')),
  )
})

it('ships the same vendor file name from two runs of the script', async () => {
  const a = await runUploadScript('script-b1', { main: 'm1' })
  const b = await runUploadScript('script-b2', { main: 'm2' })
  expect(a.result.status).toBe(0)
  expect(b.result.status).toBe(0)
  expect(pick(await served(b.dist), 'react-vendor')).toBe(
    pick(await served(a.dist), 'react-vendor'),
  )
  expect(pick(await served(b.dist), 'main')).not.toBe(pick(await served(a.dist), 'main'))
})

it('leaves dist as Vite built it, minus the maps, when a step after inject fails', async () => {
  const { dist, result, hashes } = await runUploadScript('script-c', {}, {}, { corruptMap: true })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout + result.stderr).toContain('Renaming injected chunks failed')

  // Same names, same bytes as built: nothing was injected into the real dist, and no map is left.
  const names = await served(dist)
  expect(names).toContain(`react-vendor-${hashes.hv}.js`)
  expect(names.filter((n) => n.endsWith('.map'))).toEqual([])
  for (const [path, text] of await texts(dist)) expect(text, path).not.toContain('chunkId=')
  expect(
    (await readdir(tmp)).filter((n) => n.includes('posthog-stage') || n.includes('posthog-prev')),
  ).toEqual([])
})

it('publishes without sourcemaps, as built, when the CLI embedded a release id', async () => {
  const { dist, result, hashes } = await runUploadScript('script-d', {}, {}, { releaseId: true })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout + result.stderr).toContain('Renaming injected chunks failed')

  const names = await served(dist)
  expect(names).toContain(`react-vendor-${hashes.hv}.js`)
  expect(names.filter((n) => n.endsWith('.map'))).toEqual([])
  for (const [path, text] of await texts(dist)) expect(text, path).not.toContain('chunkId=')
  expect(
    (await readdir(tmp)).filter((n) => n.includes('posthog-stage') || n.includes('posthog-prev')),
  ).toEqual([])
})

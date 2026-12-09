#!/usr/bin/env node
// Renames each injected JS chunk from the hash of its FINAL bytes and rewrites every reference.
//
// Why: `posthog-cli sourcemap inject` appends a snippet and a chunk id to every JS file, so the
// bytes Pages serves are no longer the bytes Rollup hashed. /assets/* is cached for a year as
// immutable and releases verify same-URL files byte for byte, so a file name must say what the
// bytes are. Salting every name per build (the first version of #2096) was safe but gave up the
// cache for chunks that did not change, such as react-vendor. Naming by final content keeps the
// URL stable when the bytes are stable and changes it when they are not.
//
// Usage: node scripts/stabilize-posthog-chunk-names.mjs <dist-dir>
// Run it on a disposable copy of dist, after inject and before upload: it edits files in place.
// It validates everything before writing, and exits non-zero without touching anything when a
// check fails.
//
// Name rule: `<name>-<hash>.js` -> `<name>-<new hash>.js`. The new hash is 8 url-safe base64
// characters, the same shape and length as Rollup's, so chunk-to-chunk references and the
// sourcemap column positions do not move. It is the SHA-256 of
//   - the file's final bytes, with every reference to another renamed chunk replaced by a
//     placeholder, and
//   - the old names of the chunks it references. Those are Rollup hashes, so they cover the
//     referenced chunks' content, and using old names keeps cycles between dynamic imports
//     from needing a fixpoint.
// A chunk keeps its name when neither its own bytes nor anything it references changed.
//
// Rewritten: every text file under dist (HTML, JS, CSS, JSON, headers), the `.map` file names and
// each map's `file` field, so the chunk id -> file mapping uploaded to PostHog names the files
// that are actually served. Chunk ids themselves live in the JS and are not touched.
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ASSETS = 'assets'
const NAME = /^(.+)-([A-Za-z0-9_-]{8})\.js$/
/** Bytes we never scan: images, fonts, wasm, archives, and sourcemaps (handled on their own). */
const BINARY = /\.(?:png|jpe?g|webp|avif|gif|ico|woff2?|ttf|otf|wasm|mp[34]|webm|zip|gz|br|pdf|map)$/i
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

async function walk(dir) {
  const files = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await walk(path)))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

const digest = (text) => createHash('sha256').update(text).digest('base64url').slice(0, 8)

/** Set by `posthog-cli sourcemap inject` when it resolved a release; the SDK reads it per event. */
const RELEASE_SNIPPET = /\._posthogReleaseId=\w+\._posthogReleaseId\|\|/

/**
 * @returns {Promise<{ renamed: Map<string, string>, releaseBound: string[] }>}
 *   `renamed` maps old file name -> new file name. `releaseBound` lists chunks whose injected
 *   snippet carries a release id: their bytes change with every release, so their names do too.
 *   Naming stays correct; it just cannot be stable for them.
 */
export async function stabilizeChunkNames(distDir) {
  const assetsDir = join(distDir, ASSETS)
  if (!existsSync(assetsDir)) throw new Error(`${assetsDir} does not exist`)

  const names = []
  for (const entry of await readdir(assetsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !NAME.test(entry.name)) continue
    // Only chunks the CLI processed have a map beside them; an unmapped file is served as built.
    if (existsSync(join(assetsDir, `${entry.name}.map`))) names.push(entry.name)
  }
  if (!names.length) return { renamed: new Map(), releaseBound: [] }

  // Byte-exact round trip: latin1 maps bytes 1:1, and the names we look for are ASCII.
  const refs = new RegExp(
    `(?<![A-Za-z0-9_$.-])(?:${names.map(escapeRegExp).join('|')})(?![A-Za-z0-9_$-])`,
    'g',
  )
  const files = (await walk(distDir)).filter((file) => !BINARY.test(file))
  const texts = new Map()
  for (const file of files) texts.set(file, await readFile(file, 'latin1'))

  const next = new Map()
  const taken = new Set(await readdir(assetsDir))
  for (const name of names) {
    const text = texts.get(join(assetsDir, name))
    if (text === undefined) throw new Error(`${name} was not read`)
    const used = new Set()
    const normalized = text.replace(refs, (match) => {
      used.add(match)
      return '\0'
    })
    const [, stem] = name.match(NAME)
    const hash = digest(`${normalized}\0${[...used].sort().join('\n')}`)
    const renamed = `${stem}-${hash}.js`
    if (renamed.length !== name.length) throw new Error(`${name} -> ${renamed} changes length`)
    if (renamed !== name && (taken.has(renamed) || [...next.values()].includes(renamed)))
      throw new Error(`${name} -> ${renamed} collides with another file`)
    next.set(name, renamed)
    taken.add(renamed)
  }

  // Compute every new content first so a failure leaves the directory untouched.
  const rewrites = new Map()
  for (const [file, text] of texts) {
    const out = text.replace(refs, (match) => next.get(match) ?? match)
    if (out !== text) rewrites.set(file, out)
  }
  const mapEdits = new Map()
  for (const [name, renamed] of next) {
    const mapPath = join(assetsDir, `${name}.map`)
    const map = await readFile(mapPath, 'latin1')
    // `file` is either the bare name or `assets/<name>`; keep whatever prefix the bundler wrote.
    const field = new RegExp(`("file"\\s*:\\s*"(?:[^"]*/)?)${escapeRegExp(name)}(")`)
    mapEdits.set(name, field.test(map) ? map.replace(field, `$1${renamed}$2`) : map)
  }

  for (const [file, out] of rewrites) await writeFile(file, out, 'latin1')
  for (const [name, renamed] of next) {
    if (renamed === name) continue
    await rename(join(assetsDir, name), join(assetsDir, renamed))
    await rm(join(assetsDir, `${name}.map`))
    await writeFile(join(assetsDir, `${renamed}.map`), mapEdits.get(name), 'latin1')
  }
  for (const [name, renamed] of next) {
    if (renamed === name) await writeFile(join(assetsDir, `${name}.map`), mapEdits.get(name), 'latin1')
  }

  // Nothing may still point at an old name, and every renamed file must exist.
  for (const file of await walk(distDir)) {
    if (BINARY.test(file)) continue
    const text = await readFile(file, 'latin1')
    for (const [name, renamed] of next) {
      if (name !== renamed && new RegExp(`(?<![A-Za-z0-9_$.-])${escapeRegExp(name)}(?![A-Za-z0-9_$-])`).test(text))
        throw new Error(`${relative(distDir, file)} still references ${name}`)
    }
  }
  for (const renamed of next.values()) {
    if (!existsSync(join(assetsDir, renamed))) throw new Error(`${renamed} is missing after rename`)
  }
  for (const renamed of next.values()) {
    const file = JSON.parse(await readFile(join(assetsDir, `${renamed}.map`), 'utf8')).file
    if (typeof file === 'string' && file.split('/').pop() !== renamed)
      throw new Error(`${renamed}.map says it describes ${file}`)
  }
  return {
    renamed: new Map([...next].filter(([name, renamed]) => name !== renamed)),
    releaseBound: names.filter((name) => RELEASE_SNIPPET.test(texts.get(join(assetsDir, name)) ?? '')),
  }
}

const isMain = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (isMain) {
  const dist = process.argv[2]
  if (!dist) {
    console.error('Usage: node scripts/stabilize-posthog-chunk-names.mjs <dist-dir>')
    process.exit(1)
  }
  try {
    const { renamed, releaseBound } = await stabilizeChunkNames(dist)
    console.log(`Renamed ${renamed.size} injected chunks by final content hash in ${dist}/assets.`)
    if (releaseBound.length)
      console.warn(
        `::warning::${releaseBound.length} chunks carry a PostHog release id, so their names change on every release; run inject outside the git checkout to keep them stable.`,
      )
  } catch (error) {
    console.error(`Chunk renaming failed: ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  }
}

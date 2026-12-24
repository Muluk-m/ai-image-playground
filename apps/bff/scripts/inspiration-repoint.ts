/**
 * Point inspiration items' cover/image (and optional referenceImages) at absolute URLs.
 * publicAssetUrl() passes absolute http(s) keys through unchanged.
 *
 *   bun run scripts/inspiration-repoint.ts <map.json> [--apply] [--operator <id>] [--hosts <a,b>]
 * map.json:
 *   {
 *     "<id>": {
 *       "cover": "<url>",
 *       "image": "<url>",
 *       "referenceImages"?: [{ "key": "<url>", "name": "<label>" }]
 *     }
 *   }
 *
 * The map is validated as a whole before anything is written: every URL must be https on an
 * allowed host (default assets.muvloom.online, override with --hosts), without credentials or an
 * explicit port (not even :443), and is stored in its normalized form; every id must exist; published items run
 * the same publish validation the admin edit runs (channels are loaded for it).
 * --apply then updates the whole batch in ONE transaction: it locks every id in the map (including
 * the ones already pointing at their target), aborts without writing if any column of any of them
 * changed since the check, writes only cover_key / image_key (and reference_images when specified)
 * in a single UPDATE, records an `inspiration.update` audit per changed item and refreshes the
 * publication once. Either every item ends up at its target or nothing is written. A re-run is a no-op.
 */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { InspirationReferenceInput, InspirationWriteInput } from '@image-playground/shared'
import { asc, inArray, type SQL, sql } from 'drizzle-orm'
import { config } from '../src/config'
import { close, db, schema } from '../src/db/client'
import { initChannels } from '../src/lib/channels'
import {
  InspirationOperationError,
  refreshPublication,
  validateForPublish,
} from '../src/lib/inspirations'
import { parseArgs } from './inspiration-cli'

const USAGE =
  'inspiration-repoint.ts <map.json> [--apply] [--operator <id>] [--hosts <a,b>] [--allow-existing-invalid-model]'
const { file, flags, options } = parseArgs(process.argv.slice(2), {
  flags: ['--apply', '--allow-existing-invalid-model'],
  options: ['--operator', '--hosts'],
  usage: USAGE,
})
const apply = flags.has('--apply')
const allowExistingInvalidModel = flags.has('--allow-existing-invalid-model')
const operatorId = options.get('--operator') ?? 'inspiration-repoint-script'
const hosts = new Set(
  (options.get('--hosts') ?? 'assets.muvloom.online')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean),
)

type Row = typeof schema.inspiration_items.$inferSelect
/** Keeps one transaction's locks, CASE update and audit insert well within PostgreSQL limits. */
const MAX_BATCH = 1000
const MAX_REFERENCE_IMAGES = 8
type Target = {
  cover: string
  image: string
  referenceImages?: InspirationReferenceInput[]
}

/** Stable comparison of a whole row (Date and jsonb values included, key order ignored). */
const fingerprint = (row: Row): string =>
  JSON.stringify(row, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value,
  )

/** Normalized https URL on an allowed host, or a reason it is rejected. */
function checkUrl(value: unknown): { href: string } | { error: string } {
  if (typeof value !== 'string') return { error: 'not a string' }
  // URL silently drops tabs/newlines and trims; reject them so the raw checks below see what URL sees.
  if (/[\u0000-\u0020\u007f]/.test(value))
    return { error: 'contains whitespace or control characters' }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return { error: 'not a URL' }
  }
  if (url.protocol !== 'https:') return { error: 'not https' }
  if (url.username || url.password) return { error: 'contains credentials' }
  // URL normalizes the default :443 away, so check the raw authority for any explicit port.
  const authority =
    value
      .trim()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
      .split(/[/?#\\]/)[0] ?? ''
  if (url.port || /:\d*$/.test(authority.replace(/^\[[^\]]*\]/, ''))) {
    return { error: 'explicit port' }
  }
  if (!hosts.has(url.hostname)) return { error: `host ${url.hostname} not allowed` }
  if (url.href.length > 2048) return { error: 'exceeds 2048 characters' }
  return { href: url.href }
}

function checkReferences(
  id: string,
  value: unknown,
  problems: string[],
): InspirationReferenceInput[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    problems.push(`${id}: referenceImages must be an array`)
    return null
  }
  if (value.length > MAX_REFERENCE_IMAGES) {
    problems.push(`${id}: referenceImages exceeds max ${MAX_REFERENCE_IMAGES}`)
    return null
  }
  const normalized: InspirationReferenceInput[] = []
  const seenKeys = new Set<string>()
  let ok = true
  for (let index = 0; index < value.length; index++) {
    const item = value[index] as { key?: unknown; name?: unknown } | null
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      problems.push(`${id}: referenceImages[${index}] expected { key, name }`)
      ok = false
      continue
    }
    const key = checkUrl(item.key)
    if ('error' in key) {
      problems.push(`${id}: referenceImages[${index}].key ${key.error}`)
      ok = false
    } else if (seenKeys.has(key.href)) {
      problems.push(`${id}: referenceImages[${index}].key duplicates an earlier reference`)
      ok = false
    } else {
      seenKeys.add(key.href)
    }
    const rawName = item.name
    const trimmedName = typeof rawName === 'string' ? rawName.trim() : ''
    if (
      typeof rawName !== 'string' ||
      /[\u0000-\u001f\u007f]/.test(rawName) ||
      !trimmedName ||
      trimmedName.length > 256
    ) {
      problems.push(
        `${id}: referenceImages[${index}].name must be a non-empty string of at most 256 characters`,
      )
      ok = false
    }
    if ('href' in key && trimmedName && trimmedName.length <= 256) {
      normalized.push({ key: key.href, name: trimmedName })
    }
  }
  return ok ? normalized : null
}

const sameReferences = (
  current: InspirationReferenceInput[],
  next?: InspirationReferenceInput[],
): boolean =>
  next === undefined ||
  (current.length === next.length &&
    current.every((ref, index) => ref.key === next[index]?.key && ref.name === next[index]?.name))

const withUrls = (row: Row, url: Target): InspirationWriteInput => ({
  id: row.id,
  kind: row.kind,
  featured: row.featured,
  title: row.title,
  description: row.description,
  categoryId: row.category_id,
  prompt: row.prompt,
  recommendedProvider: row.recommended_provider,
  recommendedModel: row.recommended_model,
  params: row.params,
  tags: row.tags,
  coverKey: url.cover,
  imageKey: url.image,
  referenceImages: url.referenceImages ?? row.reference_images,
  skillName: row.skill_name,
  sourceUrl: row.source_url,
  author: row.author,
  sort: row.sort,
})

try {
  const raw: unknown = JSON.parse(await Bun.file(resolve(process.cwd(), file)).text())
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${file} must be an object of { "<id>": { cover, image, referenceImages? } }`)
  }
  const channels = initChannels(config.channelsFile ?? undefined)
  for (const warning of channels.warnings) console.log(`  ! channels: ${warning}`)
  const problems: string[] = []
  const entryCount = Object.keys(raw).length
  if (entryCount > MAX_BATCH) {
    // Stop before any query or validation is built for an oversized batch.
    throw new Error(`map has ${entryCount} entries; split it into batches of at most ${MAX_BATCH}`)
  }
  const targets = new Map<string, Target>()
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const entry = value as { cover?: unknown; image?: unknown; referenceImages?: unknown } | null
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${id}: expected { cover, image, referenceImages? }`)
      continue
    }
    const cover = checkUrl(entry.cover)
    const image = checkUrl(entry.image)
    const referenceImages = checkReferences(id, entry.referenceImages, problems)
    if ('error' in cover) problems.push(`${id}: cover ${cover.error}`)
    if ('error' in image) problems.push(`${id}: image ${image.error}`)
    if ('href' in cover && 'href' in image && referenceImages !== null) {
      targets.set(id, {
        cover: cover.href,
        image: image.href,
        ...(referenceImages !== undefined ? { referenceImages } : {}),
      })
    }
  }
  const snapshot: Row[] = targets.size
    ? await db
        .select()
        .from(schema.inspiration_items)
        .where(inArray(schema.inspiration_items.id, [...targets.keys()]))
    : []
  const byId = new Map(snapshot.map((row) => [row.id, row]))
  const rows: { row: Row; url: Target }[] = []
  let unchanged = 0
  for (const [id, url] of targets) {
    const row = byId.get(id)
    if (!row) {
      problems.push(`${id}: missing`)
      continue
    }
    if (
      row.cover_key === url.cover &&
      row.image_key === url.image &&
      sameReferences(row.reference_images, url.referenceImages)
    ) {
      unchanged++
      continue
    }
    if (row.status === 'published') {
      try {
        await validateForPublish(withUrls(row, url))
      } catch (error) {
        if (!(error instanceof InspirationOperationError)) throw error
        if (allowExistingInvalidModel && error.code === 'invalid_model') {
          console.log(
            `  ~ ${id}: keeping existing retired model ${row.recommended_provider}/${row.recommended_model}`,
          )
        } else {
          problems.push(`${id}: ${error.code} (published items are re-validated on update)`)
          continue
        }
      }
    }
    rows.push({ row, url })
  }
  console.log(
    `${apply ? 'APPLY' : 'DRY RUN'}: ${rows.length} to update, ${unchanged} already pointing, ` +
      `${problems.length} problems`,
  )
  for (const { row, url } of rows) {
    const refNote =
      url.referenceImages !== undefined
        ? ` (refs: ${row.reference_images.length} -> ${url.referenceImages.length})`
        : ''
    console.log(
      `  ${row.id}\t${row.status}\t${row.cover_key} -> ${url.cover} | ${url.image}${refNote}`,
    )
  }
  for (const p of problems) console.log(`  ! ${p}`)
  if (problems.length) process.exitCode = 1
  else if (!apply) console.log('Nothing written. Re-run with --apply to update.')
  else if (rows.length === 0) console.log('Nothing to update.')
  else {
    const publication = await db.transaction(async (tx) => {
      // Lock every id in the map, not only the ones being written, so the batch as a whole is
      // checked: an item that was already at its target but got changed back also aborts.
      const locked: Row[] = await tx
        .select()
        .from(schema.inspiration_items)
        .where(
          inArray(
            schema.inspiration_items.id,
            snapshot.map((row) => row.id),
          ),
        )
        // Lock in id order so overlapping batches (this script or inspiration-status) can't deadlock.
        .orderBy(asc(schema.inspiration_items.id))
        .for('update')
      const current = new Map(locked.map((row) => [row.id, row]))
      const moved = snapshot.filter((row) => {
        const now = current.get(row.id)
        return !now || fingerprint(now) !== fingerprint(row)
      })
      if (moved.length) {
        throw new Error(
          `changed since the check, nothing written; re-run: ${moved.map((row) => row.id).join(', ')}`,
        )
      }
      const now = Date.now()
      // One statement for the whole batch keeps the locked window short.
      const column = (pick: (url: Target) => string): SQL =>
        sql`CASE ${schema.inspiration_items.id} ${sql.join(
          rows.map(({ row, url }) => sql`WHEN ${row.id} THEN ${pick(url)}`),
          sql` `,
        )} END`
      const rowsWithReferences = rows.filter(({ url }) => url.referenceImages !== undefined)
      const updated = await tx
        .update(schema.inspiration_items)
        .set({
          cover_key: column((url) => url.cover),
          image_key: column((url) => url.image),
          ...(rowsWithReferences.length > 0
            ? {
                reference_images: sql`CASE ${schema.inspiration_items.id} ${sql.join(
                  rowsWithReferences.map(
                    ({ row, url }) =>
                      sql`WHEN ${row.id} THEN ${JSON.stringify(url.referenceImages)}::text::jsonb`,
                  ),
                  sql` `,
                )} ELSE ${schema.inspiration_items.reference_images} END`,
              }
            : {}),
          updated_at: now,
          updated_by: operatorId,
        })
        .where(
          inArray(
            schema.inspiration_items.id,
            rows.map(({ row }) => row.id),
          ),
        )
        .returning({ id: schema.inspiration_items.id })
      if (updated.length !== rows.length) {
        throw new Error(`expected ${rows.length} updates, got ${updated.length}; rolled back`)
      }
      await tx.insert(schema.operator_audits).values(
        rows.map(({ row, url }) => ({
          id: randomUUID(),
          operator_id: operatorId,
          action: 'inspiration.update',
          target_type: 'inspiration',
          target_id: row.id,
          details: {
            bulk: true,
            script: 'inspiration-repoint',
            from: {
              cover: row.cover_key,
              image: row.image_key,
              ...(url.referenceImages !== undefined
                ? { referenceImages: row.reference_images }
                : {}),
            },
            to: url,
          },
          created_at: now,
        })),
      )
      return refreshPublication(tx)
    })
    console.log(
      `Updated ${rows.length} items; publication version ${publication.version} ` +
        `(${publication.item_count} published)`,
    )
  }
} finally {
  await close()
}

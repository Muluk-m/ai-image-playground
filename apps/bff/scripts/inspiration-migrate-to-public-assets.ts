/**
 * 将旧外链灵感素材（及可选额外公开素材，如 billing/ 收款码）幂等拷贝到当前部署的
 * PUBLIC_ASSET_BUCKET（公司账号 R2），并生成可供 `inspiration-repoint.ts` 使用的 map.json。
 *
 * 默认 dry run，不写 R2、不写数据库；加 `--apply` 才实际下载校验并上传至 R2。
 *
 *   bun run scripts/inspiration-migrate-to-public-assets.ts \
 *     --source-hosts <old-host1,old-host2> \
 *     [--extra-urls <url1,url2>] \
 *     [--prefix inspirations/migrated] \
 *     [--out-map /tmp/repoint-map.json] \
 *     [--apply]
 */
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { asc } from 'drizzle-orm'
import { config } from '../src/config'
import { close, db, schema } from '../src/db/client'
import { buildMigrationPlan, detectImageContentType } from './inspiration-migrate-lib'

const USAGE =
  'inspiration-migrate-to-public-assets.ts --source-hosts <h1,h2> ' +
  '[--extra-urls <u1,u2>] [--prefix <dir>] [--out-map <file>] [--apply]'

function parseCli(argv: string[]) {
  const flags = new Set<string>()
  const options = new Map<string, string>()
  const knownFlags = new Set(['--apply'])
  const knownOptions = new Set(['--source-hosts', '--extra-urls', '--prefix', '--out-map'])
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ''
    if (knownOptions.has(arg)) {
      const value = argv[index + 1]
      if (!value || value.startsWith('-')) throw new Error(`${arg} needs a value\nusage: ${USAGE}`)
      if (options.has(arg)) throw new Error(`${arg} given twice\nusage: ${USAGE}`)
      options.set(arg, value.trim())
      index++
    } else if (knownFlags.has(arg)) {
      flags.add(arg)
    } else {
      throw new Error(`unknown argument ${arg}\nusage: ${USAGE}`)
    }
  }
  const sourceHostsRaw = options.get('--source-hosts')
  if (!sourceHostsRaw) throw new Error(`--source-hosts is required\nusage: ${USAGE}`)
  const sourceHosts = new Set(
    sourceHostsRaw
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  )
  if (sourceHosts.size === 0) throw new Error(`--source-hosts is empty\nusage: ${USAGE}`)
  const extraUrls = (options.get('--extra-urls') ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean)
  return {
    apply: flags.has('--apply'),
    sourceHosts,
    extraUrls,
    prefix: options.get('--prefix') ?? 'inspirations/migrated',
    outMap: options.get('--out-map'),
  }
}

try {
  const cli = parseCli(process.argv.slice(2))
  if (!config.publicAssets.bucket || !config.publicAssets.baseUrl) {
    throw new Error('PUBLIC_ASSET_BUCKET and PUBLIC_ASSET_BASE_URL must be configured')
  }
  const dbRows = await db
    .select()
    .from(schema.inspiration_items)
    .orderBy(asc(schema.inspiration_items.id))
  const plan = buildMigrationPlan({
    rows: dbRows.map((row) => ({
      id: row.id,
      coverKey: row.cover_key,
      imageKey: row.image_key,
      referenceImages: row.reference_images,
    })),
    sourceHosts: cli.sourceHosts,
    targetBaseUrl: config.publicAssets.baseUrl,
    prefix: cli.prefix,
    extraUrls: cli.extraUrls,
  })

  console.log(
    `${cli.apply ? 'APPLY' : 'DRY RUN'}: ${plan.objects.length} unique object(s) to mirror into ` +
      `${config.publicAssets.bucket}, ${Object.keys(plan.repointMap).length} inspiration item(s) ` +
      `to repoint, ${plan.skippedItems.length} item(s) unchanged`,
  )

  if (!cli.apply) {
    for (const obj of plan.objects.slice(0, 15)) {
      console.log(`  ${obj.sourceUrl} -> ${obj.destKey}`)
    }
    if (plan.objects.length > 15) {
      console.log(`  ... and ${plan.objects.length - 15} more`)
    }
    console.log('Nothing uploaded. Re-run with --apply to upload objects to R2.')
  } else {
    if (
      !config.objectStore.endpoint ||
      !config.objectStore.accessKeyId ||
      !config.objectStore.secretAccessKey
    ) {
      throw new Error('S3_ENDPOINT, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required')
    }
    const s3 = new Bun.S3Client({
      endpoint: config.objectStore.endpoint,
      bucket: config.publicAssets.bucket,
      region: 'auto',
      accessKeyId: config.objectStore.accessKeyId,
      secretAccessKey: config.objectStore.secretAccessKey,
    })
    let uploaded = 0
    let skipped = 0
    for (const obj of plan.objects) {
      const target = s3.file(obj.destKey)
      if (await target.exists()) {
        skipped++
        continue
      }
      const response = await fetch(obj.sourceUrl, {
        headers: { 'user-agent': 'muvloom-public-assets-migrator/1.0' },
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) {
        throw new Error(`failed to fetch ${obj.sourceUrl}: HTTP ${response.status}`)
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      const contentType = detectImageContentType(bytes)
      if (!contentType) {
        throw new Error(`unrecognized image bytes from ${obj.sourceUrl} (${bytes.length} bytes)`)
      }
      await target.write(bytes, { type: contentType })
      uploaded++
    }
    console.log(`Done: uploaded ${uploaded}, skipped existing ${skipped}.`)
  }

  // --apply 仅在全部对象确认落桶后才写 repoint map，避免半途失败产出指向 404 的映射。
  if (cli.outMap) {
    const outPath = resolve(process.cwd(), cli.outMap)
    writeFileSync(outPath, `${JSON.stringify(plan.repointMap, null, 2)}\n`, 'utf8')
    console.log(`Wrote repoint map to ${outPath}`)
  }
} finally {
  await close()
}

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
import { close, db, directSql, schema } from '../src/db/client'
import {
  buildMigrationPlan,
  bytesEqual,
  detectImageContentType,
  MAX_MIGRATION_ASSET_BYTES,
  readResponseCapped,
} from './inspiration-migrate-lib'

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
    if (plan.verifyExistingKeys.length > 0) {
      console.log(
        `  ${plan.verifyExistingKeys.length} existing bare key(s) will be verified in target bucket on --apply`,
      )
    }
    if (cli.outMap) {
      console.log('Dry run does not write --out-map. Re-run with --apply to upload and write map.')
    } else {
      console.log('Nothing uploaded. Re-run with --apply to upload objects to R2.')
    }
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
    // 跨进程互斥锁：防止两个迁移进程同时写同一个 destKey 绕过冲突比对。
    const lockConn = await directSql().reserve()
    const lockIdentity = `public-assets-migrate:${config.publicAssets.bucket}`
    let locked = false
    try {
      const [lockRow] =
        await lockConn`SELECT pg_try_advisory_lock(hashtextextended(${lockIdentity}, 0)) AS locked`
      locked = lockRow?.locked === true
      if (!locked) {
        throw new Error('another public-assets migration is already running; aborting')
      }
      const concurrency = 12
      let uploaded = 0
      let skipped = 0
      let nextIndex = 0
      let firstError: unknown = null

      async function migrateOne(obj: (typeof plan.objects)[number]): Promise<void> {
        const response = await fetch(obj.sourceUrl, {
          headers: { 'user-agent': 'muvloom-public-assets-migrator/1.0' },
          signal: AbortSignal.timeout(30_000),
        })
        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          throw new Error(`failed to fetch ${obj.sourceUrl}: HTTP ${response.status}`)
        }
        const bytes = await readResponseCapped(response, MAX_MIGRATION_ASSET_BYTES)
        const contentType = detectImageContentType(bytes)
        if (!contentType) {
          throw new Error(`unrecognized image bytes from ${obj.sourceUrl} (${bytes.length} bytes)`)
        }
        const target = s3.file(obj.destKey)
        if (await target.exists()) {
          const stat = await target.stat()
          if (stat.size !== bytes.byteLength) {
            throw new Error(
              `existing object ${obj.destKey} size (${stat.size}) differs from ${obj.sourceUrl} (${bytes.byteLength}); aborting`,
            )
          }
          const existingBytes = await readResponseCapped(
            new Response(target.stream()),
            bytes.byteLength,
          )
          if (!bytesEqual(existingBytes, bytes)) {
            throw new Error(
              `existing object ${obj.destKey} in ${config.publicAssets.bucket} differs from ${obj.sourceUrl}; aborting to prevent collision`,
            )
          }
          skipped++
        } else {
          await target.write(bytes, { type: contentType })
          uploaded++
        }
        const processed = uploaded + skipped
        if (processed % 25 === 0 || processed === plan.objects.length) {
          Bun.gc(true)
          console.log(
            `Progress: ${processed}/${plan.objects.length} (uploaded ${uploaded}, identical ${skipped})`,
          )
        }
      }

      const workers = Array.from(
        { length: Math.min(concurrency, plan.objects.length) },
        async () => {
          while (!firstError) {
            const idx = nextIndex++
            const obj = plan.objects[idx]
            if (!obj) break
            try {
              await migrateOne(obj)
            } catch (error) {
              firstError ??= error
              break
            }
          }
        },
      )
      await Promise.all(workers)
      if (firstError) throw firstError
      for (const bareKey of plan.verifyExistingKeys) {
        if (!(await s3.file(bareKey).exists())) {
          throw new Error(
            `referenced bare key ${bareKey} does not exist in target bucket ${config.publicAssets.bucket}`,
          )
        }
      }
      console.log(
        `Done: uploaded ${uploaded}, verified identical existing ${skipped}, verified bare keys ${plan.verifyExistingKeys.length}.`,
      )
      // 仅在 --apply 全部对象确认落桶且裸 key 存在性校验通过后才写 repoint map。
      if (cli.outMap) {
        const outPath = resolve(process.cwd(), cli.outMap)
        writeFileSync(outPath, `${JSON.stringify(plan.repointMap, null, 2)}\n`, 'utf8')
        console.log(`Wrote repoint map to ${outPath}`)
      }
    } finally {
      if (locked) {
        await lockConn`SELECT pg_advisory_unlock(hashtextextended(${lockIdentity}, 0))`.catch(
          () => {},
        )
      }
      lockConn.release()
    }
  }
} finally {
  await close()
}

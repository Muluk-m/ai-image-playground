import type { InspirationReferenceInput } from '@image-playground/shared'

export interface MigrationRow {
  id: string
  coverKey: string
  imageKey: string | null
  referenceImages: InspirationReferenceInput[]
}

export interface MigrationObjectTask {
  sourceUrl: string
  destKey: string
  publicUrl: string
}

export interface RepointMapEntry {
  cover: string
  image: string
  referenceImages?: InspirationReferenceInput[]
}

export interface MigrationPlan {
  objects: MigrationObjectTask[]
  repointMap: Record<string, RepointMapEntry>
  skippedItems: string[]
  /** 仍以相对裸 key 引用公开桶的条目对应的对象 key，--apply 时须逐一核验已存在于目标桶。 */
  verifyExistingKeys: string[]
}

export const MAX_MIGRATION_ASSET_BYTES = 25 * 1024 * 1024
/** 与 deploy/public-assets-worker/src/index.ts 的 MAX_KEY_LENGTH 保持一致。 */
export const MAX_ASSET_KEY_LENGTH = 512

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'])

function validatePrefix(prefix: string): string {
  if (!prefix) return ''
  if (prefix.includes('\\')) throw new Error(`unsafe prefix: ${prefix}`)
  const trimmed = prefix.replace(/^\/+|\/+$/g, '')
  if (!trimmed) return ''
  const segments = trimmed.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || /[\u0000-\u001f\u007f]/.test(segment)) {
      throw new Error(`unsafe prefix segment in ${prefix}`)
    }
  }
  return segments.join('/')
}

/** 按单文件上限有界读取 HTTP 响应体，防止超大响应打爆一次性容器内存。 */
export async function readResponseCapped(
  response: Response,
  maxBytes = MAX_MIGRATION_ASSET_BYTES,
): Promise<Uint8Array> {
  const lengthHeader = response.headers.get('content-length')
  if (lengthHeader) {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`response exceeds max size (${declared} > ${maxBytes} bytes)`)
    }
  }
  if (!response.body) return new Uint8Array(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`response exceeds max size (> ${maxBytes} bytes)`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function extensionOf(path: string): string {
  const dot = path.lastIndexOf('.')
  const slash = path.lastIndexOf('/')
  if (dot <= slash) return ''
  return path.slice(dot).toLowerCase()
}

/** 校验图片真实魔数并返回规范 Content-Type；无法识别返回 null。 */
export function detectImageContentType(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif'
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70 &&
    bytes[8] === 0x61 &&
    bytes[9] === 0x76 &&
    bytes[10] === 0x69 &&
    (bytes[11] === 0x66 || bytes[11] === 0x73)
  ) {
    return 'image/avif'
  }
  return null
}

/**
 * 把旧外链路径归一化为目标公开桶的对象 key：
 * - 去掉 `/cdn-cgi/image/.../` 前缀和查询串；
 * - 校验每一段不含 `..` / 空段 / 控制字符且为合法图片后缀；
 * - 按 `prefix`（如 `inspirations/migrated`）拼接；若已以该前缀开头则不再重复拼。
 */
export function deriveMigratedKey(rawUrl: string, prefix: string): string {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'https:') throw new Error(`source URL must be https: ${rawUrl}`)
  const rawPath = rawUrl.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0] ?? ''
  for (const rawSeg of rawPath.replace(/^\/+/, '').split('/')) {
    let seg: string
    try {
      seg = decodeURIComponent(rawSeg)
    } catch {
      throw new Error(`unsafe path segment in ${rawUrl}`)
    }
    if (seg === '.' || seg === '..') {
      throw new Error(`unsafe path segment in ${rawUrl}`)
    }
  }
  let pathname = parsed.pathname.replace(/^\/cdn-cgi\/image\/[^/]+\//, '/')
  pathname = pathname.replace(/^\/+/, '')
  const segments = pathname.split('/').map((raw) => {
    const decoded = decodeURIComponent(raw)
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      /[\u0000-\u001f\u007f\\/]/.test(decoded)
    ) {
      throw new Error(`unsafe path segment in ${rawUrl}`)
    }
    return decoded
  })
  const normalizedPath = segments.join('/')
  if (!IMAGE_EXTENSIONS.has(extensionOf(normalizedPath))) {
    throw new Error(`unsupported image extension in ${rawUrl}`)
  }
  const cleanPrefix = validatePrefix(prefix)
  const destKey =
    !cleanPrefix || normalizedPath.startsWith(`${cleanPrefix}/`)
      ? normalizedPath
      : `${cleanPrefix}/${normalizedPath}`
  if (destKey.length > MAX_ASSET_KEY_LENGTH) {
    throw new Error(`destination key exceeds max length (${MAX_ASSET_KEY_LENGTH}): ${destKey}`)
  }
  return destKey
}

function encodePublicKeyPath(key: string): string {
  return key
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/')
}

function resolveExistingKeyUrl(key: string, baseUrl: string): string {
  if (/^https?:\/\//i.test(key)) return key
  const cleanKey = key.replace(/^\/+/, '')
  return `${baseUrl}/${encodePublicKeyPath(cleanKey)}`
}

function canonicalSourceUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl)
  const unwrappedPath = parsed.pathname.replace(/^\/cdn-cgi\/image\/[^/]+\//, '/')
  return `${parsed.origin}${unwrappedPath}`
}

/**
 * 扫描灵感库行与可选额外文件（如 billing/ 收款码），生成去重上传列表与 inspiration-repoint 映射。
 */
export function buildMigrationPlan(input: {
  rows: readonly MigrationRow[]
  sourceHosts: ReadonlySet<string>
  targetBaseUrl: string
  prefix?: string
  extraUrls?: readonly string[]
}): MigrationPlan {
  const baseUrl = input.targetBaseUrl.replace(/\/+$/, '')
  const prefix = validatePrefix(input.prefix ?? 'inspirations/migrated')
  const objectsByKey = new Map<string, MigrationObjectTask>()
  const verifyExistingKeys = new Set<string>()
  const repointMap: Record<string, RepointMapEntry> = {}
  const skippedItems: string[] = []

  const trackBareKey = (raw: string): void => {
    if (/^https?:\/\//i.test(raw)) return
    const clean = raw.replace(/^\/+/, '')
    if (clean) verifyExistingKeys.add(clean)
  }

  const register = (rawUrl: string, keyPrefix: string): string | null => {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      return null
    }
    if (parsed.protocol !== 'https:' || !input.sourceHosts.has(parsed.hostname.toLowerCase())) {
      return null
    }
    const cleanSource = canonicalSourceUrl(rawUrl)
    const destKey = deriveMigratedKey(cleanSource, keyPrefix)
    const publicUrl = `${baseUrl}/${encodePublicKeyPath(destKey)}`
    const existing = objectsByKey.get(destKey)
    if (existing && existing.sourceUrl !== cleanSource) {
      throw new Error(
        `destination key collision for ${destKey}: ${existing.sourceUrl} vs ${cleanSource}`,
      )
    }
    objectsByKey.set(destKey, { sourceUrl: cleanSource, destKey, publicUrl })
    return publicUrl
  }

  for (const row of input.rows) {
    trackBareKey(row.coverKey)
    if (row.imageKey) trackBareKey(row.imageKey)
    for (const ref of row.referenceImages) trackBareKey(ref.key)

    const nextCover = register(row.coverKey, prefix)
    const nextImage = row.imageKey ? register(row.imageKey, prefix) : null
    let refsChanged = false
    const seenRefKeys = new Set<string>()
    const nextRefs: InspirationReferenceInput[] = []
    for (const ref of row.referenceImages) {
      const migrated = register(ref.key, prefix)
      const finalKey = migrated ?? resolveExistingKeyUrl(ref.key, baseUrl)
      if (migrated) refsChanged = true
      if (seenRefKeys.has(finalKey)) {
        refsChanged = true
        continue
      }
      seenRefKeys.add(finalKey)
      nextRefs.push({ key: finalKey, name: ref.name })
    }
    if (!nextCover && !nextImage && !refsChanged) {
      skippedItems.push(row.id)
      continue
    }
    const resolvedCover = nextCover ?? resolveExistingKeyUrl(row.coverKey, baseUrl)
    const resolvedImage =
      nextImage ??
      (row.imageKey ? resolveExistingKeyUrl(row.imageKey, baseUrl) : null) ??
      resolvedCover
    repointMap[row.id] = {
      cover: resolvedCover,
      image: resolvedImage,
      ...(refsChanged ? { referenceImages: nextRefs } : {}),
    }
  }

  for (const extra of input.extraUrls ?? []) {
    const clean = canonicalSourceUrl(extra)
    const destKey = deriveMigratedKey(clean, '')
    const publicUrl = `${baseUrl}/${encodePublicKeyPath(destKey)}`
    const existing = objectsByKey.get(destKey)
    if (existing && existing.sourceUrl !== clean) {
      throw new Error(`destination key collision for ${destKey}: ${existing.sourceUrl} vs ${clean}`)
    }
    objectsByKey.set(destKey, { sourceUrl: clean, destKey, publicUrl })
  }

  return {
    objects: [...objectsByKey.values()].sort((a, b) => a.destKey.localeCompare(b.destKey)),
    repointMap,
    skippedItems,
    verifyExistingKeys: [...verifyExistingKeys].sort(),
  }
}

import type { GenerationDeleteScope, GenerationDetail } from '@image-playground/shared'
import { authenticatedBffFetch } from './authClient'
import { bffBaseUrl } from './runtimeConfig'

/** 云媒体引用：像素留在平台，文档里只存这个稳定身份（见 `lib/cloudMedia.ts`）。 */
export function mediaRef(mediaId: string): string {
  return `aip-media:${mediaId}`
}

/** 读一条平台生成的完整记录；读不到（含 404、离线）返回 null，调用方保持已有的卡不变。 */
export async function readRemoteGeneration(id: string): Promise<GenerationDetail | null> {
  try {
    const response = await authenticatedBffFetch(
      `${bffBaseUrl()}/api/generations/${encodeURIComponent(id)}`,
      { cache: 'no-store' },
    )
    if (!response.ok) return null
    return (await response.json()) as GenerationDetail
  } catch {
    return null
  }
}

/** 删平台上的生成记录。删成功（或它已经不在了）返回 true。 */
export async function deleteRemoteGeneration(id: string): Promise<boolean> {
  try {
    const response = await authenticatedBffFetch(
      `${bffBaseUrl()}/api/generations/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    )
    return response.ok || response.status === 404
  } catch {
    return false
  }
}

async function requestGenerations(path: string, body: unknown): Promise<Response | null> {
  try {
    const response = await authenticatedBffFetch(`${bffBaseUrl()}/api/generations/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return response.ok ? response : null
  } catch {
    return null
  }
}

async function postGenerations(path: string, body: unknown): Promise<boolean> {
  return (await requestGenerations(path, body)) !== null
}

const BATCH = 500
const GENERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 批量删平台记录，返回平台上已经没有的那些 id；某一批失败只影响那一批。 */
export async function deleteRemoteGenerations(ids: readonly string[]): Promise<Set<string>> {
  // 平台只有 uuid 记录：认不出的 id 平台上本来就没有，混进去会让整批被拒。
  const gone = new Set(ids.filter((id) => !GENERATION_ID.test(id)))
  const remote = ids.filter((id) => GENERATION_ID.test(id))
  for (let start = 0; start < remote.length; start += BATCH) {
    const batch = remote.slice(start, start + BATCH)
    if (await postGenerations('delete', { ids: batch })) for (const id of batch) gone.add(id)
  }
  return gone
}

/** 删掉当前筛选下的全部平台记录，包括还没翻到的；还在生成的由平台保留。 */
export function deleteRemoteGenerationsMatching(scope: GenerationDeleteScope): Promise<boolean> {
  return postGenerations('delete-matching', scope)
}

/** 平台只收 uuid 记录；直连时代的本机记录没有对应的平台条目。 */
export function isGenerationId(id: string): boolean {
  return GENERATION_ID.test(id)
}

export interface FavoriteResult {
  /** 平台记下了的。 */
  readonly saved: ReadonlySet<string>
  /** 请求没成的；两边都不在的是平台上没有这条。 */
  readonly failed: ReadonlySet<string>
}

/** 收藏 / 取消收藏平台记录。重发是幂等的，某一批失败只影响那一批。 */
export async function setRemoteFavorites(
  ids: readonly string[],
  favorite: boolean,
): Promise<FavoriteResult> {
  const saved = new Set<string>()
  const failed = new Set<string>()
  for (let start = 0; start < ids.length; start += BATCH) {
    const batch = ids.slice(start, start + BATCH)
    const response = await requestGenerations('favorite', { ids: batch, favorite })
    const body = (await response?.json().catch(() => null)) as { ids?: unknown } | null | undefined
    if (Array.isArray(body?.ids)) for (const id of body.ids) saved.add(String(id))
    else for (const id of batch) failed.add(id)
  }
  return { saved, failed }
}

/** 告诉平台这个账号的旧收藏补传完了；在此之前它的作品不会到期。 */
export function reportFavoritesSynced(): Promise<boolean> {
  return postGenerations('favorites-synced', {})
}

/**
 * 删平台记录里的一张产出（位置号是平台上的原始位置，不随删除重排）。
 * 返回 null 表示没删成；`generationDeleted` 为真说明那是最后一张，整条记录也一并删了。
 * 404 当成已经删掉（另一台设备先删了），整条是否还在交给下一次列表刷新。
 */
export async function deleteRemoteGenerationOutput(
  id: string,
  position: number,
): Promise<{ generationDeleted: boolean } | null> {
  try {
    const response = await authenticatedBffFetch(
      `${bffBaseUrl()}/api/generations/${encodeURIComponent(id)}/outputs/${position}`,
      { method: 'DELETE' },
    )
    if (response.status === 404) return { generationDeleted: false }
    if (!response.ok) return null
    const body = (await response.json()) as { generationDeleted?: unknown }
    return { generationDeleted: body.generationDeleted === true }
  } catch {
    return null
  }
}

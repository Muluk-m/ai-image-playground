import type { GenerationPage } from '@image-playground/shared'
import { useCallback, useEffect, useRef, useState } from 'react'
import { authenticatedBffFetch } from '../lib/authClient'
import { scopedStorageName } from '../lib/authScope'
import { flushFavorites, migrateLocalFavorites } from '../lib/favorites'
import { cloudWorksClearedEvent, receivePlatformPage } from '../lib/platformGenerations'
import { canvasWorkPromotedEvent } from '../lib/promoteCanvasWork'
import { bffBaseUrl } from '../lib/runtimeConfig'
import { isVideoRecord, sourceOfRecord, type WorkSource, type WorksSnapshot } from '../lib/works'
import { useStore } from '../store'

const PAGE_SIZE = 50

export interface CloudGenerations {
  readonly loading: boolean
  readonly failed: boolean
  readonly hasMore: boolean
  /** 第一页带回的服务端总数，以及之后确认过存在的记录；页签计数用它，不按翻到的条数数。 */
  readonly snapshot: WorksSnapshot | null
  loadMore(): void
  reload(): void
}

/**
 * 作品页的平台记录：读到之后进一份可整体替换的缓存（`lib/platformGenerations`），不写成本机任务。
 *
 * 按游标往后累积而不是翻页：作品页只有一条时间线，本机任务不分页，翻页会把它切断。
 * 每一页都带着它覆盖的时间上界交给缓存——平台在这个窗口里是权威，窗口内它没返回的记录就是已经删了。
 * 账号命名空间一变就整份重读，不把上一个账号的记录并进来。
 */
export function useCloudGenerations(enabled: boolean): CloudGenerations {
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [snapshot, setSnapshot] = useState<WorksSnapshot | null>(null)
  const request = useRef<AbortController | null>(null)
  const epoch = useRef(0)
  const tail = useRef(Promise.resolve())
  const scope = scopedStorageName('generation-history')

  const load = useCallback(
    async (next: string | null) => {
      const ticket = ++epoch.current
      request.current?.abort()
      const controller = new AbortController()
      request.current = controller
      const current = () =>
        ticket === epoch.current &&
        !controller.signal.aborted &&
        scopedStorageName('generation-history') === scope
      const run = tail.current.then(async () => {
        if (ticket !== epoch.current) return
        setLoading(true)
        setFailed(false)
        const startedAt = Date.now()
        try {
          const query = next ? `&cursor=${encodeURIComponent(next)}` : ''
          const response = await authenticatedBffFetch(
            `${bffBaseUrl()}/api/generations?limit=${PAGE_SIZE}${query}`,
            { cache: 'no-store', signal: controller.signal },
          )
          if (!response.ok) throw new Error('load_failed')
          const page: GenerationPage = await response.json()
          if (!current()) return
          await migrateLocalFavorites()
          if (!current()) return
          const { dropped } = await receivePlatformPage(page.items, {
            until: cursorCreatedAt(next),
            hasMore: page.nextCursor !== null,
          })
          if (!current()) return
          setCursor(page.nextCursor)
          if (!next) void flushFavorites()
          const returned = page.items.map((item): [string, WorkSource] => [
            item.id,
            sourceOfRecord(item),
          ])
          if (!next && page.totals) {
            // 第一页：总数换新，已在缓存里的记录（第一页窗口内没返回的已经被丢掉）都算服务端确认过的。
            const known = new Map<string, WorkSource>(
              useStore
                .getState()
                .platformGenerations.map((row): [string, WorkSource] => [
                  row.id,
                  sourceOfRecord(row.record),
                ]),
            )
            for (const [id, source] of returned) known.set(id, source)
            const knownVideos = new Set(
              useStore
                .getState()
                .platformGenerations.filter((row) => isVideoRecord(row.record))
                .map((row) => row.id),
            )
            setSnapshot({ totals: page.totals, known, knownVideos, at: startedAt })
          } else {
            setSnapshot((previous) => {
              if (!previous) return previous
              const known = new Map(previous.known)
              for (const id of dropped) known.delete(id)
              for (const [id, source] of returned) known.set(id, source)
              const knownVideos = new Set(previous.knownVideos)
              for (const item of page.items) if (isVideoRecord(item)) knownVideos.add(item.id)
              return { ...previous, known, knownVideos }
            })
          }
        } catch {
          if (current()) setFailed(true)
        } finally {
          if (current()) {
            request.current = null
            setLoading(false)
          }
        }
      })
      tail.current = run.then(
        () => undefined,
        () => undefined,
      )
      await run
    },
    [scope],
  )

  useEffect(() => {
    if (!enabled) {
      setCursor(null)
      setSnapshot(null)
      setLoading(false)
      setFailed(false)
      return
    }
    void load(null)
    const restart = () => void load(null)
    window.addEventListener(canvasWorkPromotedEvent, restart)
    window.addEventListener(cloudWorksClearedEvent, restart)
    return () => {
      window.removeEventListener(canvasWorkPromotedEvent, restart)
      window.removeEventListener(cloudWorksClearedEvent, restart)
      epoch.current += 1
      request.current?.abort()
    }
  }, [enabled, load])

  const loadMore = useCallback(() => {
    if (!request.current && cursor) void load(cursor)
  }, [cursor, load])

  const reload = useCallback(() => void load(null), [load])

  return {
    loading,
    failed,
    hasMore: cursor !== null,
    snapshot,
    loadMore,
    reload,
  }
}

/**
 * 游标是上一页最后一条的位置，也是这一页覆盖的时间上界。第一页没有上界；认不出来的游标
 * 按「窗口为空」处理——宁可留着一条已经删掉的卡，也不能因为看不懂边界就把没读到的记录抹掉。
 */
export function cursorCreatedAt(cursor: string | null): number {
  if (!cursor) return Number.POSITIVE_INFINITY
  try {
    const normalized = cursor.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
    const decoded: unknown = JSON.parse(atob(padded))
    if (Array.isArray(decoded) && typeof decoded[0] === 'number') return decoded[0]
    if (decoded && typeof decoded === 'object' && 'createdAt' in decoded) {
      const createdAt = decoded.createdAt
      if (typeof createdAt === 'number') return createdAt
    }
    return Number.NEGATIVE_INFINITY
  } catch {
    return Number.NEGATIVE_INFINITY
  }
}

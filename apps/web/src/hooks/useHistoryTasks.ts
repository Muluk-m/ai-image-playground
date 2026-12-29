import { useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from '../i18n'
import { pendingFavorites, subscribeFavorites } from '../lib/favoriteState'
import { mergeHistory } from '../lib/platformGenerations'
import { useStore } from '../store'
import type { TaskRecord } from '../types'

// 网格、详情、灯箱和批量操作共享同一份投影。任务数组被替换后旧投影可随之回收。
const projections = new WeakMap<
  TaskRecord[],
  {
    rows: Parameters<typeof mergeHistory>[1]
    favorites: ReturnType<typeof pendingFavorites>
    language: string | undefined
    history: TaskRecord[]
  }
>()

/**
 * 作品页那一条时间线。
 *
 * 读时合并：本机记录是本机数据，平台记录是一份可整体替换的缓存（`lib/platformGenerations`），
 * 两者在这里投影成同一种卡。写时不合并——把平台状态抄进本机表，就得为它的删除、状态、
 * 参考图各写一条对账回头路。
 */
export function useHistoryTasks(): TaskRecord[] {
  const { i18n } = useTranslation('errors')
  const tasks = useStore((s) => s.tasks)
  const platformGenerations = useStore((s) => s.platformGenerations)
  const favorites = useSyncExternalStore(subscribeFavorites, pendingFavorites, pendingFavorites)
  const language = i18n.resolvedLanguage
  return useMemo(() => {
    const cached = projections.get(tasks)
    if (
      cached?.rows === platformGenerations &&
      cached.favorites === favorites &&
      cached.language === language
    ) {
      return cached.history
    }
    const history = mergeHistory(tasks, platformGenerations, favorites)
    projections.set(tasks, { rows: platformGenerations, favorites, language, history })
    return history
  }, [tasks, platformGenerations, favorites, language])
}

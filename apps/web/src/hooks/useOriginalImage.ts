import { useCallback, useSyncExternalStore } from 'react'
import { onClientStorageScopeChange, scopedStorageName } from '../lib/authScope'
import { mediaIdentity, resolveMediaBlob } from '../lib/cloudMedia'
import { loadLocalOriginal } from '../lib/imageSource'

interface Original {
  src: string
  blob?: Blob
}

interface OpenImage {
  controller: AbortController
  listeners: Set<() => void>
  image?: Original
}

// 只共享正在查看的原图。详情和灯箱都关闭后不持有像素，导出仍可持有 Blob。
const openImages = new Map<string, OpenImage>()

async function readOriginal(entry: OpenImage, id: string) {
  const { signal } = entry.controller
  try {
    const source = mediaIdentity(id)
      ? await resolveMediaBlob(id, 'original', true, signal)
      : await loadLocalOriginal(id)
    if (signal.aborted) return
    entry.image =
      source && typeof source !== 'string'
        ? { src: URL.createObjectURL(source), blob: source }
        : { src: source ?? '' }
  } catch {
    if (signal.aborted) return
    entry.image = { src: '' }
  }
  for (const notify of entry.listeners) notify()
}

const currentScope = () => scopedStorageName('media')
const empty = () => undefined

export function useOriginalImage(id: string | null, attempt = 0) {
  const scope = useSyncExternalStore(onClientStorageScopeChange, currentScope, currentScope)
  const key = id && `${scope}:${id}`
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!id || !key) return empty
      let entry = openImages.get(key)
      if (!entry) {
        entry = { controller: new AbortController(), listeners: new Set() }
        openImages.set(key, entry)
        void readOriginal(entry, id)
      } else if (entry.image?.src === '' && attempt > 0) {
        entry.image = undefined
        void readOriginal(entry, id)
        for (const listener of entry.listeners) listener()
      }
      entry.listeners.add(notify)
      return () => {
        entry.listeners.delete(notify)
        if (entry.listeners.size) return
        openImages.delete(key)
        entry.controller.abort()
        if (entry.image?.blob) URL.revokeObjectURL(entry.image.src)
      }
    },
    [id, key, attempt],
  )
  return useSyncExternalStore(
    subscribe,
    () => (key ? openImages.get(key)?.image : undefined),
    empty,
  )
}

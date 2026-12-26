import { useEffect, useState } from 'react'
import { mediaIdentity, resolveMediaBlob } from '../lib/cloudMedia'
import { loadLocalOriginal } from '../lib/imageSource'

interface Original {
  id: string
  attempt: number
  src: string
  blob?: Blob
}

// Each viewer owns its URL. Export retains the Blob even after the viewer closes.
export function useOriginalImage(id: string | null, attempt = 0) {
  const [image, setImage] = useState<Original>()
  useEffect(() => {
    if (!id) {
      setImage(undefined)
      return
    }
    const controller = new AbortController()
    let url: string | undefined
    async function load(ref: string) {
      try {
        const source = mediaIdentity(ref)
          ? await resolveMediaBlob(ref, 'original', true, controller.signal)
          : await loadLocalOriginal(ref)
        if (controller.signal.aborted) return
        if (typeof source === 'string') {
          setImage({ id: ref, attempt, src: source })
          return
        }
        if (source) url = URL.createObjectURL(source)
        setImage({ id: ref, attempt, src: url ?? '', blob: source })
      } catch {
        if (!controller.signal.aborted) setImage({ id: ref, attempt, src: '' })
      }
    }
    void load(id)
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [id, attempt])
  return image && image.id === id && image.attempt === attempt ? image : undefined
}

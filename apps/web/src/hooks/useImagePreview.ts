import { useEffect, useState } from 'react'
import { peekImagePreview } from '../lib/imageCache'
import { type ImagePreview, isMediaRef, loadImagePreview } from '../lib/imageSource'
import { subscribeImageThumbnail } from '../store'

/**
 * 读一张图的预览源，不区分本机图与平台图。本机图的缩略图缓存里没有时由 store
 * 后台生成，好了再经订阅推回来；平台图没有这一步，拿到临时 URL 就结束。
 */
export function useImagePreview(ref: string | undefined): ImagePreview | null {
  return useImagePreviewState(ref).preview
}

/** 同上，另给 `loading`：还在取时画骨架，取不到才画占位图标。 */
export function useImagePreviewState(ref: string | undefined): {
  preview: ImagePreview | null
  loading: boolean
} {
  const [image, setImage] = useState<{ ref: string; preview: ImagePreview }>()
  const preview = image && image.ref === ref ? image.preview : ref ? peekImagePreview(ref) : null
  const [settledRef, setSettledRef] = useState<string>()

  useEffect(() => {
    setImage(undefined)
    setSettledRef(undefined)
    if (!ref) return

    const controller = new AbortController()
    const apply = (next: ImagePreview) => {
      if (!controller.signal.aborted) setImage({ ref, preview: next })
    }
    const unsubscribe = isMediaRef(ref)
      ? undefined
      : subscribeImageThumbnail(ref, (thumbnail) =>
          apply({ url: thumbnail.dataUrl, width: thumbnail.width, height: thumbnail.height }),
        )
    // loadImagePreview 自己吞掉失败：读不到就保持 null，让调用方渲染占位图，
    // 绝不能把空 src 交给 <img>。
    void loadImagePreview(ref, controller.signal).then((next) => {
      if (controller.signal.aborted) return
      if (next) apply(next)
      setSettledRef(ref)
    })

    return () => {
      controller.abort()
      unsubscribe?.()
    }
  }, [ref])

  return { preview, loading: Boolean(ref) && !preview && settledRef !== ref }
}

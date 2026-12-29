import { bytesToDataUrl } from '../imageBytes'
import { THUMBNAIL_QUALITY, THUMBNAIL_VERSION, type Thumbnail, thumbnailSize } from './thumbnail'

async function render(blob: Blob): Promise<Thumbnail> {
  const image = await createImageBitmap(blob, { imageOrientation: 'from-image' })
  const { width, height } = image
  let canvas: OffscreenCanvas
  try {
    const size = thumbnailSize(width, height)
    canvas = new OffscreenCanvas(size.width, size.height)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('thumbnail_context_unavailable')
    context.drawImage(image, 0, 0, size.width, size.height)
  } finally {
    image.close()
  }
  try {
    const encoded = await canvas.convertToBlob({ type: 'image/webp', quality: THUMBNAIL_QUALITY })
    return {
      width,
      height,
      thumbnailVersion: THUMBNAIL_VERSION,
      thumbnailDataUrl: bytesToDataUrl(await encoded.arrayBuffer(), encoded.type),
    }
  } finally {
    canvas.width = canvas.height = 0
  }
}

self.onmessage = async ({ data }: MessageEvent<Blob>) => {
  // 例如浏览器能用 Image 加载的格式，位图解码器不一定支持。
  self.postMessage(await render(data).catch(() => null))
}

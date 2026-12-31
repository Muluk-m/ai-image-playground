import type { ResultImageMeta } from '@image-playground/shared'
import { durableMediaStore } from './durableMediaStore'
import { readDirectGenerationOutputs } from './generations'
import { log } from './logger'

/** 只用当前用户未删除的归档对象签名。调用方必须禁止缓存带签名的响应。 */
export async function attachDirectGenerationOutputs(
  id: string,
  userId: string,
  images: ResultImageMeta[],
): Promise<void> {
  if (!images.some((image) => image.mime.startsWith('image/'))) return
  try {
    const outputs = await readDirectGenerationOutputs(id, userId)
    for (const output of outputs) {
      // 删过部分图片的归档仍以原位置编号，数组下标会变化。
      const image = images.find((item) => item.index === output.position)
      if (!output.key || !image || image.mime !== output.mime) continue
      image.direct = { url: durableMediaStore().sign(output.key, 'GET'), bytes: output.bytes }
      if (output.previewKey && output.previewBytes && output.previewBytes < output.bytes) {
        image.preview = {
          url: durableMediaStore().sign(output.previewKey, 'GET'),
          bytes: output.previewBytes,
        }
      }
    }
  } catch {
    // 签名失败仍交付终态，不记录可能包含签名或存储配置的异常。
    log.warn({ event: 'queue.direct_download_unavailable', taskId: id }, 'Serving result via queue')
  }
}

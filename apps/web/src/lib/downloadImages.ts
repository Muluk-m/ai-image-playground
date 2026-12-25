import { fetchDownloadBlob } from './downloadRequest'
import { reportDeliveryFailure } from './errorReporting'
import { loadImageOriginal } from './imageSource'
import { trackProductEvent } from './posthog'

export interface DownloadResult {
  success: number
  failed: number
}

/** click() 只是排队下载，浏览器随后才异步读 blob；同步 revoke 会让下载空落盘。 */
export const REVOKE_OBJECT_URL_DELAY_MS = 40_000

/** 浏览器只认这套 anchor 动作，套图导出与单图下载共用。 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_OBJECT_URL_DELAY_MS)
}

/**
 * 按图片引用（本机 id 或云媒体引用）顺序下载到本地。InputBar 批量下载和
 * TaskCard 单卡下载共用，不在 helper 里发 toast，由调用方按场景文案自定义。
 *
 * 100ms 间歇是为了让浏览器把每次 a.click() 当成独立用户动作，否则连续触发
 * 部分浏览器只会保留最后一次下载。
 */
export async function downloadImagesByIds(
  ids: readonly string[],
  filenamePrefix = 'image',
): Promise<DownloadResult> {
  let success = 0
  let failed = 0
  for (const id of ids) {
    let stage: 'original' | 'fetch' | 'blob' | 'trigger' = 'original'
    try {
      const url = await loadImageOriginal(id)
      if (!url) {
        reportDeliveryFailure(
          { operation: 'download.prepare', stage },
          { code: 'original_missing' },
        )
        failed++
        continue
      }
      const blob = await fetchDownloadBlob(url, {}, (next) => {
        stage = next
      })
      const ext = blob.type.split('/')[1] || 'png'
      stage = 'trigger'
      downloadBlob(blob, `${filenamePrefix}-${Date.now()}-${success}.${ext}`)
      success++
      await new Promise((r) => setTimeout(r, 100))
    } catch (err) {
      console.error(err)
      reportDeliveryFailure({ operation: 'download.prepare', stage }, err)
      failed++
    }
  }
  if (ids.length > 0)
    trackProductEvent('output_downloaded', { count: success, failed_count: failed })
  return { success, failed }
}

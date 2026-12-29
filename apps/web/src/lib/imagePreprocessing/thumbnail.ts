import type { StoredImageThumbnail } from '../../types'

export const THUMBNAIL_QUALITY = 0.9
export const THUMBNAIL_VERSION = 2
export type Thumbnail = Omit<StoredImageThumbnail, 'id'>

export function thumbnailSize(width: number, height: number) {
  const scale = Math.min(1, 720 / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

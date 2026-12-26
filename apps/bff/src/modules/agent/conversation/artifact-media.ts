import type { AgentToolArtifact } from '@image-playground/shared'
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { db, schema } from '../../../db/client'

/**
 * 给图片产物补上它归档成的云媒体 id：前端据此走签名直链与本机媒体缓存，当参考图时按 id 发。
 * 生成记录与媒体都按这个用户确权。没有可补的返回 null，调用方原样返回。
 */
export async function artifactMediaAttacher(
  userId: string,
  artifacts: readonly AgentToolArtifact[],
): Promise<((artifact: AgentToolArtifact) => AgentToolArtifact) | null> {
  const missing = (artifact: AgentToolArtifact) => artifact.media === 'image' && !artifact.mediaId
  const taskIds = [...new Set(artifacts.filter(missing).map((artifact) => artifact.taskId))]
  if (!taskIds.length) return null
  const media = new Map<string, string>()
  try {
    // 长会话的产物很多：分批查，免得一条语句的参数撑爆。
    for (let start = 0; start < taskIds.length; start += 500) {
      const rows = await db
        .select({
          generationId: schema.generation_images.generation_id,
          position: schema.generation_images.position,
          mediaId: schema.media_objects.id,
        })
        .from(schema.generation_images)
        .innerJoin(
          schema.generation_records,
          eq(schema.generation_records.id, schema.generation_images.generation_id),
        )
        .innerJoin(
          schema.media_objects,
          eq(schema.media_objects.id, schema.generation_images.media_id),
        )
        .where(
          and(
            inArray(schema.generation_images.generation_id, taskIds.slice(start, start + 500)),
            eq(schema.generation_images.role, 'output'),
            eq(schema.generation_records.user_id, userId),
            eq(schema.generation_records.status, 'completed'),
            isNull(schema.generation_records.deleted_at),
            eq(schema.media_objects.user_id, userId),
            eq(schema.media_objects.status, 'ready'),
            isNotNull(schema.media_objects.object_key),
            // 取图要走 `/access`，它要求预览档已生成。
            isNotNull(schema.media_objects.preview_key),
          ),
        )
      for (const row of rows) media.set(`${row.generationId}:${row.position}`, row.mediaId)
    }
  } catch {
    // 只是让前端少走一趟：补不上就按旧路径取图，不能因此读不到历史或批次。
    return null
  }
  if (!media.size) return null
  return (artifact) => {
    const mediaId = missing(artifact)
      ? media.get(`${artifact.taskId}:${artifact.outputIndex}`)
      : undefined
    return mediaId ? { ...artifact, mediaId } : artifact
  }
}

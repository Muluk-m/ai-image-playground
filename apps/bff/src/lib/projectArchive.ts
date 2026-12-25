import {
  AGENT_IMAGE_MAX_N,
  type AgentToolErrorCode,
  isProjectDocument,
  PROJECT_DOCUMENT_MAX_BYTES,
  type ProjectElement,
  type ProjectGeneration,
  projectArtifactId,
} from '@image-playground/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { schema } from '../db/client'
import { syncLegacyCanvasWrite } from './canvasSyncStore'
import type { BffTransaction } from './private-overlay'
import { lockMediaOwner } from './projectMedia'

export async function reserveProjectOutputs(
  tx: BffTransaction,
  input: {
    userId: string
    generationId: string
    conversationId: string
    turnId: string
    count: number
    /** 接替这个失败占位：第一件产物落在它的位置上，它本身从项目里撤掉（单张重试）。 */
    replaceObjectId?: string
  },
) {
  if (!Number.isSafeInteger(input.count) || input.count < 1 || input.count > AGENT_IMAGE_MAX_N)
    throw new Error('invalid_output_count')
  const [project] = await tx
    .select()
    .from(schema.canvas_projects)
    .where(
      and(
        eq(schema.canvas_projects.user_id, input.userId),
        eq(schema.canvas_projects.conversation_id, input.conversationId),
      ),
    )
  if (!project) return false
  if (project.deleted_at != null) throw new Error('project_deleted')
  const right = Math.max(
    0,
    ...project.document.elements.map((element) =>
      'x' in element
        ? element.x + element.width
        : Math.max(0, ...element.points.filter((_, index) => index % 2 === 0)),
    ),
  )
  // 只接替失败占位：还在生成的位置与已经落下的产物都不是重试能动的东西。
  const replaced = project.document.elements.find(
    (element): element is ProjectGeneration =>
      element.id === input.replaceObjectId &&
      element.type === 'generation' &&
      element.errorCode !== undefined,
  )
  const outputs: ProjectGeneration[] = Array.from({ length: input.count }, (_, position) => ({
    id: projectArtifactId(input.generationId, position),
    type: 'generation',
    generationId: input.generationId,
    position,
    ...(replaced && position === 0
      ? { x: replaced.x, y: replaced.y, width: replaced.width, height: replaced.height }
      : { x: right + 24 + position * 384, y: 0, width: 360, height: 360 }),
  }))
  // 接替的那一件就地换进原来的层级，其余照常叠在最上面。展开原文档：画布类型这类
  // 不由服务端决定的字段要原样留住，重写元素不等于重写整份文档。
  const document = {
    ...project.document,
    elements: replaced
      ? [
          ...project.document.elements.map((element) =>
            element === replaced ? outputs[0]! : element,
          ),
          ...outputs.slice(1),
        ]
      : [...project.document.elements, ...outputs],
  }
  if (
    !isProjectDocument(document) ||
    Buffer.byteLength(JSON.stringify(document)) > PROJECT_DOCUMENT_MAX_BYTES
  )
    throw new Error('项目画布已满，请清理画布后再生成')
  await tx.insert(schema.project_generation_outputs).values(
    outputs.map((output) => ({
      generation_id: input.generationId,
      position: output.position,
      user_id: input.userId,
      project_id: project.id,
      conversation_id: input.conversationId,
      turn_id: input.turnId,
      object_id: output.id,
    })),
  )
  await syncLegacyCanvasWrite(tx, project.id, project.document, document)
  await tx
    .update(schema.canvas_projects)
    .set({
      document,
      revision: project.revision + 1,
      element_count: document.elements.length,
      updated_at: Date.now(),
    })
    .where(eq(schema.canvas_projects.id, project.id))
  return true
}

/**
 * 产物在预留框里居中 contain。原图尺寸缺席（旧记录没量过）时只能原样用框，没有更好的答案。
 */
function fitInto(
  box: { x: number; y: number; width: number; height: number },
  naturalWidth: number | null,
  naturalHeight: number | null,
): { x: number; y: number; width: number; height: number } {
  if (!naturalWidth || !naturalHeight)
    return { x: box.x, y: box.y, width: box.width, height: box.height }
  const scale = Math.min(box.width / naturalWidth, box.height / naturalHeight)
  const width = naturalWidth * scale
  const height = naturalHeight * scale
  return {
    x: box.x + (box.width - width) / 2,
    y: box.y + (box.height - height) / 2,
    width,
    height,
  }
}

/**
 * 任务到了终态，把它在项目里预留的位置换成产物。`failure` 有值即任务失败：没出产物的位置
 * 留作带错误码的失败占位（跨设备可见，用户自己删），不再悄悄收掉；缺席时（成功但少出了几张、
 * 取消）照旧收掉没用上的位置。
 */
export async function publishProjectOutputs(
  tx: BffTransaction,
  userId: string,
  generationId: string,
  links: readonly { role: string; position: number; mediaId: string }[],
  failure?: AgentToolErrorCode,
) {
  const outputs = await tx
    .select()
    .from(schema.project_generation_outputs)
    .where(
      and(
        eq(schema.project_generation_outputs.generation_id, generationId),
        eq(schema.project_generation_outputs.user_id, userId),
      ),
    )
  if (!outputs.length) return
  await lockMediaOwner(tx, userId)
  const [project] = await tx
    .select()
    .from(schema.canvas_projects)
    .where(
      and(
        eq(schema.canvas_projects.id, outputs[0]!.project_id),
        eq(schema.canvas_projects.user_id, userId),
      ),
    )
  if (!project || project.deleted_at != null) return
  const mediaIds = links.filter((link) => link.role === 'output').map((link) => link.mediaId)
  const media = mediaIds.length
    ? await tx
        .select({
          id: schema.media_objects.id,
          status: schema.media_objects.status,
          width: schema.media_objects.width,
          height: schema.media_objects.height,
        })
        .from(schema.media_objects)
        .where(
          and(eq(schema.media_objects.user_id, userId), inArray(schema.media_objects.id, mediaIds)),
        )
    : []
  const placed: string[] = []
  let touched = false
  let elements: ProjectElement[] = project.document.elements.flatMap((element) => {
    if (element.type !== 'generation' || element.generationId !== generationId) return [element]
    const reserved = outputs.find(
      (output) => output.object_id === element.id && output.position === element.position,
    )
    if (!reserved) return [element]
    touched = true
    const link = links.find((link) => link.role === 'output' && link.position === reserved.position)
    const asset = link && media.find((one) => one.id === link.mediaId && one.status === 'ready')
    if (!asset) return failure ? [{ ...element, errorCode: failure }] : []
    placed.push(asset.id)
    // 预留的位置是个框，产物按自己的长宽比 contain 进去——沿用本机落图的那条规则
    // （placeImagesIntoTargets）。直接套用框的宽高，1597x985 的图会被拉成框的形状。
    const box = fitInto(element, asset.width, asset.height)
    return [
      {
        id: element.id,
        type: 'image' as const,
        mediaId: asset.id,
        ...box,
        rotation: 0,
        ...(asset.width ? { naturalWidth: asset.width } : {}),
        ...(asset.height ? { naturalHeight: asset.height } : {}),
        groupId: generationId,
      },
    ]
  })
  if (!touched) return
  // 重写的只有元素；画布类型这类不由服务端决定的字段跟着原文档走。
  if (
    !isProjectDocument({ ...project.document, elements }) ||
    Buffer.byteLength(JSON.stringify({ ...project.document, elements })) >
      PROJECT_DOCUMENT_MAX_BYTES
  ) {
    // 画布装不下时原件仍归档到创作记录；只收掉本任务的预留位置。
    elements = project.document.elements.filter(
      (element) => element.type !== 'generation' || element.generationId !== generationId,
    )
    placed.length = 0
  }
  if (placed.length)
    await tx
      .insert(schema.media_references)
      .values(
        [...new Set(placed)].map((mediaId) => ({
          user_id: userId,
          media_id: mediaId,
          owner_kind: 'project' as const,
          owner_id: project.id,
          created_at: Date.now(),
        })),
      )
      .onConflictDoNothing()
  await syncLegacyCanvasWrite(tx, project.id, project.document, { ...project.document, elements })
  await tx
    .update(schema.canvas_projects)
    .set({
      document: { ...project.document, elements },
      revision: project.revision + 1,
      element_count: elements.length,
      cover_media_id:
        elements.filter((element) => element.type === 'image').at(-1)?.mediaId ?? null,
      updated_at: Date.now(),
    })
    .where(eq(schema.canvas_projects.id, project.id))
}

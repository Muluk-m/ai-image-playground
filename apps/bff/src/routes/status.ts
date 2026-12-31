import {
  IMAGE26_DEGRADE_KINDS,
  type Image26DegradeKind,
  type StatusResponse,
  type TaskErrorType,
} from '@image-playground/shared'
import { Elysia, t } from 'elysia'
import { durableMediaStore } from '../lib/durableMediaStore'
import { extractMeta } from '../lib/extractImages'
import { readDirectGenerationOutputs, readGeneration } from '../lib/generations'
import { log } from '../lib/logger'
import { publicTaskErrorMessage } from '../lib/public-task-error'
import { asQueueProvider } from '../lib/queueProvider'
import { taskProgressPhase } from '../lib/task-progress'
import { partialFailureField } from '../lib/upstream/partial'
import { requireUserOrService } from '../lib/user-auth'
import { findAccessibleTaskStatus } from '../modules/execution'

/**
 * GET /v1/queue/requests/:id/status
 *
 * completed 时把 result 元信息（images, actual_params, raw_image_urls）也塞进
 * 同一份响应。前端 poll 拿到 completed 就直接拿到图列表，省一次 GET /requests/:id。
 * 二进制还是 GET /image/{index} 单拉，不放进 JSON。
 */
export const statusRoutes = new Elysia().use(requireUserOrService).get(
  '/v1/queue/requests/:id/status',
  async ({ params, status, authUser, serviceIdentity, query, set }) => {
    const task = await findAccessibleTaskStatus(params.id, authUser?.id ?? null, serviceIdentity)

    if (!task) {
      const generation = authUser && (await readGeneration(authUser.id, params.id))
      if (!generation) return status(404, { error: 'task_not_found' })
      return {
        request_id: generation.id,
        status: generation.status,
        submitted_at: generation.createdAt,
        ...(generation.startedAt != null ? { started_at: generation.startedAt } : {}),
        ...(generation.completedAt != null ? { completed_at: generation.completedAt } : {}),
        ...(generation.status === 'completed'
          ? {
              result: {
                images: generation.outputs.map((image) => ({
                  index: image.index,
                  mime: image.contentType,
                })),
                actual_params: generation.actualParameters,
              },
            }
          : {}),
      } satisfies StatusResponse
    }

    const base: StatusResponse = {
      request_id: task.id,
      status: task.status,
      ...(task.status === 'queued' || task.status === 'in_progress' || task.status === 'reconciling'
        ? { phase: taskProgressPhase(task) }
        : {}),
      submitted_at: task.submitted_at,
      ...(task.started_at != null ? { started_at: task.started_at } : {}),
      ...(task.completed_at != null ? { completed_at: task.completed_at } : {}),
    }

    if (task.status === 'failed' && task.error_message) {
      base.error = {
        message: publicTaskErrorMessage(task.error_message),
        type: (task.error_type ?? 'unknown') as TaskErrorType,
      }
    }

    if (task.status === 'completed') {
      const provider = asQueueProvider(task.provider)
      if (provider) {
        const meta = extractMeta(provider, task.result_payload)
        // 只签发当前用户已归档的输出。队列载荷里的对象名、上游 URL 均不能用作签名输入。
        if (
          authUser &&
          query.direct === '1' &&
          meta.images.some((image) => image.mime.startsWith('image/'))
        ) {
          set.headers['cache-control'] = 'private, no-store'
          try {
            const outputs = await readDirectGenerationOutputs(task.id, authUser.id)
            for (const output of outputs) {
              const image = meta.images[output.position]
              if (!output.key || image?.index !== output.position || image.mime !== output.mime)
                continue
              image.direct = {
                url: durableMediaStore().sign(output.key, 'GET'),
                bytes: output.bytes,
              }
              if (output.previewKey && output.previewBytes && output.previewBytes < output.bytes) {
                image.preview = {
                  url: durableMediaStore().sign(output.previewKey, 'GET'),
                  bytes: output.previewBytes,
                }
              }
            }
          } catch {
            // 直下不可用时仍要交付终态。不要把包含签名或存储配置的异常写进日志。
            log.warn(
              { event: 'queue.direct_download_unavailable', taskId: task.id },
              'Serving result via queue',
            )
          }
        }
        const degrade = task.request_payload.image26_degrade?.kind
        const degradeNotice = (IMAGE26_DEGRADE_KINDS as readonly string[]).includes(degrade ?? '')
          ? (degrade as Image26DegradeKind)
          : undefined
        base.result = {
          images: meta.images,
          ...(meta.actual_params ? { actual_params: meta.actual_params } : {}),
          ...(meta.raw_image_urls ? { raw_image_urls: meta.raw_image_urls } : {}),
          ...partialFailureField(task.result_payload),
          ...(degradeNotice ? { degrade_notice: degradeNotice } : {}),
        }
      }
    }

    return base
  },
  { params: t.Object({ id: t.String() }) },
)

export { taskProgressPhase }

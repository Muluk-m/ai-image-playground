import {
  IMAGE26_DEGRADE_KINDS,
  type Image26DegradeKind,
  type ResultResponse,
  type TaskErrorType,
} from '@image-playground/shared'
import { Elysia, t } from 'elysia'
import { attachDirectGenerationOutputs } from '../lib/directGenerationOutputs'
import { durableMediaStore } from '../lib/durableMediaStore'
import { extractMeta, resolveImageBytesRef } from '../lib/extractImages'
import {
  readCompletedGenerationOutputImage,
  readDirectGenerationOutputs,
  readGeneration,
} from '../lib/generations'
import { jsonResponse } from '../lib/gzipResponse'
import { isStoredImageRef } from '../lib/imageArchive'
import { objectStore } from '../lib/objectStore'
import { publicTaskErrorMessage } from '../lib/public-task-error'
import { asQueueProvider } from '../lib/queueProvider'
import { parseByteRange, rangeStreamResponse } from '../lib/rangeResponse'
import { partialFailureField } from '../lib/upstream/partial'
import { requireUserOrService } from '../lib/user-auth'
import {
  findAccessibleTaskInput,
  findAccessibleTaskOutput,
  findAccessibleTaskResult,
} from '../modules/execution'

const outputRouteOptions = {
  params: t.Object({
    id: t.String(),
    index: t.String(),
  }),
}

export const resultRoutes = new Elysia()
  .use(requireUserOrService)
  // 1) 元信息端点：返回图片列表 + actual_params + raw_image_urls；不含像素字节
  .get(
    '/v1/queue/requests/:id',
    async ({ params, status, request, authUser, serviceIdentity, query }) => {
      const task = await findAccessibleTaskResult(params.id, authUser?.id ?? null, serviceIdentity)
      const completed = async (body: ResultResponse) => {
        if (authUser && query.direct === '1' && body.images) {
          await attachDirectGenerationOutputs(params.id, authUser.id, body.images)
          return jsonResponse(body, request, { headers: { 'cache-control': 'private, no-store' } })
        }
        return jsonResponse(body, request)
      }

      if (!task) {
        const generation = authUser && (await readGeneration(authUser.id, params.id))
        if (generation?.status === 'completed' && generation.outputs.length)
          return completed({
            request_id: generation.id,
            status: 'completed',
            actual_params: generation.actualParameters,
            images: generation.outputs.map((image) => ({
              index: image.index,
              mime: image.contentType,
            })),
          })
        return status(404, { error: 'task_not_found' })
      }

      if (task.status === 'completed') {
        const provider = asQueueProvider(task.provider)
        if (!provider) return status(500, { error: `unknown_provider:${task.provider}` })
        const meta = extractMeta(provider, task.result_payload)
        const degrade = task.request_payload.image26_degrade?.kind
        const degradeNotice = (IMAGE26_DEGRADE_KINDS as readonly string[]).includes(degrade ?? '')
          ? (degrade as Image26DegradeKind)
          : undefined
        const body: ResultResponse = {
          request_id: task.id,
          status: 'completed',
          images: meta.images,
          ...(meta.actual_params ? { actual_params: meta.actual_params } : {}),
          ...(meta.raw_image_urls ? { raw_image_urls: meta.raw_image_urls } : {}),
          ...partialFailureField(task.result_payload),
          ...(degradeNotice ? { degrade_notice: degradeNotice } : {}),
        }
        return completed(body)
      }
      if (task.status === 'failed') {
        const body: ResultResponse = {
          request_id: task.id,
          status: 'failed',
          error: {
            message: publicTaskErrorMessage(task.error_message ?? 'unknown'),
            type: (task.error_type ?? 'unknown') as TaskErrorType,
          },
        }
        return jsonResponse(body, request)
      }
      if (task.status === 'cancelled') {
        return jsonResponse({ request_id: task.id, status: 'cancelled' } as ResultResponse, request)
      }
      return status(425, { error: 'task_not_ready' })
    },
    { params: t.Object({ id: t.String() }) },
  )
  // 2) 二进制端点：按 index 返回原始字节，跳过 base64 + JSON 双重开销。
  //    /image/ 是 /output/ 的历史别名，两条路径同一个处理器。
  .get(
    '/v1/queue/requests/:id/output/:index',
    ({ params, request, authUser, serviceIdentity }) =>
      serveOutput(params, request, authUser?.id ?? null, serviceIdentity),
    outputRouteOptions,
  )
  .get(
    '/v1/queue/requests/:id/image/:index',
    ({ params, request, authUser, serviceIdentity }) =>
      serveOutput(params, request, authUser?.id ?? null, serviceIdentity),
    outputRouteOptions,
  )
  // 直连不可达时只代理已归档的小图，绝不退回整份原件或重新处理图片。
  .get(
    '/v1/queue/requests/:id/preview/:index',
    async ({ params, authUser, status }) => {
      const index = Number(params.index)
      if (!Number.isSafeInteger(index) || index < 0) return status(400, { error: 'bad_index' })
      if (!authUser) return missingOutputImage()
      const outputs = await readDirectGenerationOutputs(params.id, authUser.id)
      const output = outputs.find((row) => row.position === index)
      if (!output?.previewKey || !output.previewBytes) return missingOutputImage()
      try {
        const preview = await durableMediaStore().readUpTo(
          output.previewKey,
          output.previewBytes + 1,
        )
        if (preview.length !== output.previewBytes) return missingOutputImage()
        return mediaResponse(preview, 'image/webp', 'private, no-store', null)
      } catch (error) {
        if (isMissingStoredImage('image/webp', error)) return missingOutputImage()
        return status(502, { error: 'object_storage_error' })
      }
    },
    outputRouteOptions,
  )
  .get(
    '/v1/queue/requests/:id/input-image/:index',
    async ({ params, status, authUser, serviceIdentity }) => {
      const task = await findAccessibleTaskInput(params.id, authUser?.id ?? null, serviceIdentity)
      if (!task) return status(404, { error: 'task_not_found' })

      const idx = Number(params.index)
      if (!Number.isInteger(idx) || idx < 0) return status(400, { error: 'bad_index' })
      const input = resolveInputImage(task.provider, task.request_payload, idx)
      if (!input) return status(404, { error: 'image_not_found' })

      const headers = {
        'content-type': input.mime,
        'cache-control': `${task.user_id === null ? 'public' : 'private'}, max-age=31536000, immutable`,
      } as const
      if (input.kind === 'b64') {
        return new Response(Buffer.from(input.data, 'base64'), { headers })
      }
      try {
        return new Response(
          await (input.store === 'durable' ? durableMediaStore() : objectStore()).read(input.data),
          { headers },
        )
      } catch (error) {
        if (isMissingStoredImage(input.mime, error))
          return status(404, { error: 'image_not_found' })
        return status(502, { error: 'object_storage_error' })
      }
    },
    {
      params: t.Object({
        id: t.String(),
        index: t.String(),
      }),
    },
  )

async function serveOutput(
  params: { id: string; index: string },
  request: Request,
  userId: string | null,
  serviceIdentity: boolean | undefined,
): Promise<Response> {
  const task = await findAccessibleTaskOutput(params.id, userId, serviceIdentity)
  if (userId) {
    const index = Number(params.index)
    if (!Number.isInteger(index) || index < 0)
      return Response.json({ error: 'bad_index' }, { status: 400 })
    const image = await readCompletedGenerationOutputImage(params.id, userId, index)
    if (image?.key) {
      try {
        // 图片整份读回。按对象大小做 Range 时，SVG 的 stat 会报成 1 字节，下载只剩一个 `<`，
        // sandbox 响应头也加不上。视频才需要 Range。
        if (!isSeekable(image.mime)) {
          return mediaResponse(
            await durableMediaStore().read(image.key),
            image.mime,
            'private, no-store',
            null,
          )
        }
        return rangeStreamResponse(
          await durableMediaStore().open(image.key),
          image.mime,
          'private, no-store',
          request.headers.get('range'),
        )
      } catch (error) {
        if (!isMissingStoredImage(image.mime, error)) {
          return Response.json({ error: 'object_storage_error' }, { status: 502 })
        }
        // A completed queue record can still have another copy of the image.
        if (!task || task.status !== 'completed') return missingOutputImage()
      }
    }
  }
  if (!task || task.status !== 'completed')
    return Response.json({ error: 'not_ready' }, { status: 404 })
  const provider = asQueueProvider(task.provider)
  if (!provider)
    return Response.json({ error: `unknown_provider:${task.provider}` }, { status: 500 })
  const idx = Number(params.index)
  if (!Number.isInteger(idx) || idx < 0)
    return Response.json({ error: 'bad_index' }, { status: 400 })

  const ref = resolveImageBytesRef(provider, task.result_payload, idx)
  if (!ref) return missingOutputImage()

  // Ownership is immutable. Owned bytes must not enter shared caches.
  const cacheControl = `${task.user_id === null ? 'public' : 'private'}, max-age=31536000, immutable`
  const range = request.headers.get('range')

  if (ref.kind === 'b64') {
    return mediaResponse(Buffer.from(ref.data, 'base64'), ref.mime, cacheControl, range)
  }
  if (ref.kind === 'object') {
    try {
      // 图片整份读省一次元信息往返；视频只按 Range 取那一段，内存与片长无关。
      if (!isSeekable(ref.mime)) {
        return mediaResponse(
          await (ref.store === 'durable' ? durableMediaStore() : objectStore()).read(ref.data),
          ref.mime,
          cacheControl,
          range,
        )
      }
      return rangeStreamResponse(
        await (ref.store === 'durable' ? durableMediaStore() : objectStore()).open(ref.data),
        ref.mime,
        cacheControl,
        range,
      )
    } catch (error) {
      if (isMissingStoredImage(ref.mime, error)) return missingOutputImage()
      return Response.json({ error: 'object_storage_error' }, { status: 502 })
    }
  }
  // kind === 'url'：上游返回了 http 地址，BFF 现拉回来透传给客户端。
  // Range 原样转给上游，它回哪一段就透哪一段；BFF 只转发流，不把整份视频拉进内存。
  const upstream = await fetch(ref.data, range === null ? undefined : { headers: { range } })
  if (!upstream.ok && upstream.status !== 416) {
    return Response.json({ error: `upstream_image_${upstream.status}` }, { status: 502 })
  }
  const mime = upstream.headers.get('content-type') ?? ref.mime
  const headers: Record<string, string> = {
    'content-type': mime,
    'cache-control': cacheControl,
    ...svgResponseHeaders(mime),
  }
  if (isSeekable(mime)) headers['accept-ranges'] = 'bytes'
  // 定位头必须跟着 body 一起透传，否则客户端会把一段字节当成整份。
  for (const name of ['content-range', 'content-length']) {
    const value = upstream.headers.get(name)
    if (value !== null) headers[name] = value
  }
  if (upstream.status === 416) return new Response(null, { status: 416, headers })
  if (!upstream.body) {
    return Response.json({ error: `upstream_image_${upstream.status}` }, { status: 502 })
  }
  return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers })
}

function missingOutputImage(): Response {
  return Response.json({ error: 'image_not_found' }, { status: 404 })
}

/** Only a definitive key miss from the storage SDK; never infer from a generic 404 or read failure. */
function isMissingStoredImage(mime: string, error: unknown): boolean {
  return (
    mime.startsWith('image/') &&
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'NoSuchKey'
  )
}

/** `<video>` 拖进度条要靠 Range；图片全量返回即可，不必声明可寻址。 */
function isSeekable(mime: string): boolean {
  return mime.startsWith('video/')
}

/** SVG 即使消毒过，也不能在我们的域名下当文档执行。img 预览仍用 inline。 */
function svgResponseHeaders(mime: string): Record<string, string> {
  if (!mime.startsWith('image/svg')) return {}
  return {
    'content-type': 'image/svg+xml; charset=utf-8',
    'content-security-policy': "sandbox; default-src 'none'",
    'x-content-type-options': 'nosniff',
    'content-disposition': 'inline; filename="image.svg"',
  }
}

function mediaResponse(
  bytes: Uint8Array<ArrayBuffer>,
  mime: string,
  cacheControl: string,
  range: string | null,
): Response {
  const headers: Record<string, string> = {
    'content-type': mime,
    'cache-control': cacheControl,
    ...svgResponseHeaders(mime),
  }
  if (!isSeekable(mime)) return new Response(bytes, { headers })

  headers['accept-ranges'] = 'bytes'
  const span = range === null ? null : parseByteRange(range, bytes.length)
  if (span === null) return new Response(bytes, { headers })
  if (span === 'unsatisfiable') {
    headers['content-range'] = `bytes */${bytes.length}`
    return new Response(null, { status: 416, headers })
  }
  headers['content-range'] = `bytes ${span.start}-${span.end}/${bytes.length}`
  return new Response(bytes.slice(span.start, span.end + 1), { status: 206, headers })
}

type InputImage =
  | { kind: 'b64'; data: string; mime: string }
  | { kind: 'object'; data: string; mime: string; store?: 'durable' }

function resolveInputImage(provider: string, payload: unknown, index: number): InputImage | null {
  if (!payload || typeof payload !== 'object') return null
  const request = payload as Record<string, unknown>
  const archived: unknown[] = Array.isArray(request.input_images) ? [...request.input_images] : []
  if (request.mask !== undefined) archived.push(request.mask)
  if (archived.length > 0) {
    const value = archived[index]
    if (isStoredImageRef(value)) {
      return { kind: 'object', data: value.object, mime: value.mime, store: value.store }
    }
    return typeof value === 'string' ? parseDataUrl(value) : null
  }
  if (provider !== 'gemini' || !Array.isArray(request.contents)) return null
  const inlineImages: InputImage[] = []
  for (const content of request.contents) {
    if (!content || typeof content !== 'object' || !('parts' in content)) continue
    const parts = content.parts
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue
      const inline =
        'inlineData' in part ? part.inlineData : 'inline_data' in part ? part.inline_data : null
      if (!inline || typeof inline !== 'object') continue
      const encoded = 'data' in inline ? inline.data : undefined
      const mime =
        'mimeType' in inline
          ? inline.mimeType
          : 'mime_type' in inline
            ? inline.mime_type
            : undefined
      if (typeof encoded === 'string' && typeof mime === 'string') {
        inlineImages.push({ kind: 'b64', data: encoded, mime })
      }
    }
  }
  return inlineImages[index] ?? null
}

function parseDataUrl(dataUrl: string | undefined): InputImage | null {
  if (!dataUrl) return null
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUrl)
  if (!match) return null
  return {
    kind: 'b64',
    data: match[2]!,
    mime: match[1]!,
  }
}

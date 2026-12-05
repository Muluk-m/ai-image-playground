import { USER_EVENTS_PATH, type UserEvent } from '@image-playground/shared'
import { Elysia } from 'elysia'
import { requireUser } from '../lib/user-auth'
import { userEventsHub } from '../lib/user-events'

const HEARTBEAT_MS = 25_000
const encoder = new TextEncoder()

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
} as const

function encodeEvent(event: UserEvent): Uint8Array {
  return encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
}

/**
 * 通用用户事件流（SSE）：登录态长连接，服务端通过 PG LISTEN/NOTIFY 实时推送
 * 账单/会员变更等轻信号，客户端收到后再拉权威状态。
 */
export const userEventsRoutes = new Elysia()
  .use(requireUser)
  .get(USER_EVENTS_PATH, async ({ authUser, request, set }) => {
    const userId = authUser?.id
    if (!userId) {
      set.status = 401
      return { error: 'unauthorized' }
    }

    let unsubscribe: (() => void) | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let closed = false
    let cleanupRef: (() => void) | undefined

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const cleanup = () => {
          if (closed) return
          closed = true
          if (heartbeat) {
            clearInterval(heartbeat)
            heartbeat = undefined
          }
          unsubscribe?.()
          unsubscribe = undefined
          request.signal.removeEventListener('abort', onAbort)
        }
        cleanupRef = cleanup
        const safeClose = (reason: 'normal' | 'evicted' = 'normal') => {
          if (!closed && reason === 'evicted') {
            try {
              controller.enqueue(encoder.encode('event: replaced\ndata: {}\n\n'))
            } catch {
              // 流已关闭时忽略
            }
          }
          cleanup()
          try {
            controller.close()
          } catch {
            // 流已关闭时忽略
          }
        }
        const onAbort = () => safeClose()
        request.signal.addEventListener('abort', onAbort, { once: true })

        if (request.signal.aborted) {
          safeClose()
          return
        }

        let subscribedUnsub: (() => void) | undefined
        try {
          subscribedUnsub = await userEventsHub.subscribe(userId, {
            send(event) {
              if (closed) return
              try {
                controller.enqueue(encodeEvent(event))
              } catch {
                safeClose()
              }
            },
            close(reason) {
              safeClose(reason)
            },
          })
        } catch {
          safeClose()
          return
        }

        if (closed || request.signal.aborted) {
          subscribedUnsub()
          safeClose()
          return
        }
        unsubscribe = subscribedUnsub

        // 立即写注释帧触发响应头刷出，避免代理缓冲。
        controller.enqueue(encoder.encode(': connected\n\n'))
        heartbeat = setInterval(() => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(': ping\n\n'))
          } catch {
            safeClose()
          }
        }, HEARTBEAT_MS)
        heartbeat.unref?.()
      },
      cancel() {
        cleanupRef?.()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: SSE_HEADERS,
    })
  })
  .onStop(() => userEventsHub.close())

import { describe, expect, it } from 'bun:test'
import { REQUEST_ID_HEADER, requestLogFields, withRequestContext } from '../../lib/request-context'

function handlerRecordingLogFields(seen: unknown[]) {
  return withRequestContext(async () => {
    await Bun.sleep(1)
    seen.push(requestLogFields())
    return new Response('ok')
  })
}

describe('request context', () => {
  it('gives each request an id, puts it on every log line inside it and returns it', async () => {
    const seen: unknown[] = []
    const handle = handlerRecordingLogFields(seen)
    const [a, b] = await Promise.all([
      handle(new Request('http://localhost/api/a')),
      handle(new Request('http://localhost/api/b')),
    ])
    const ids = [a.headers.get(REQUEST_ID_HEADER), b.headers.get(REQUEST_ID_HEADER)]
    expect(ids[0]).toBeTruthy()
    expect(ids[0]).not.toBe(ids[1])
    expect(seen).toEqual(expect.arrayContaining(ids.map((requestId) => ({ requestId }))))
  })

  it('keeps a well-formed id from the caller and replaces anything else', async () => {
    const seen: unknown[] = []
    const handle = handlerRecordingLogFields(seen)
    const kept = await handle(
      new Request('http://localhost/api/a', { headers: { [REQUEST_ID_HEADER]: 'edge-7f3a9c21' } }),
    )
    expect(kept.headers.get(REQUEST_ID_HEADER)).toBe('edge-7f3a9c21')

    for (const bad of ['short', 'has spaces in it', 'x'.repeat(200), '<script>alert(1)</script>']) {
      const replaced = await handle(
        new Request('http://localhost/api/a', { headers: { [REQUEST_ID_HEADER]: bad } }),
      )
      expect(replaced.headers.get(REQUEST_ID_HEADER)).not.toBe(bad)
    }
  })

  it('uses a UUIDv4 query id for queue reads only, giving valid headers precedence', async () => {
    const seen: unknown[] = []
    const handle = handlerRecordingLogFields(seen)
    const pollId = crypto.randomUUID()
    const task = '/v1/queue/requests/task-123'
    const request = async (path: string, id: string, init?: RequestInit) => {
      const url = new URL(path, 'http://localhost')
      url.searchParams.set('pollRequestId', id)
      const response = await handle(new Request(url, init))
      const requestId = response.headers.get(REQUEST_ID_HEADER)
      expect(seen.at(-1)).toEqual({ requestId })
      return requestId
    }

    expect(await request(task, pollId)).toBe(pollId)
    expect(await request(`${task}/status`, pollId)).toBe(pollId)
    expect(await request(task, pollId, { headers: { [REQUEST_ID_HEADER]: 'bad' } })).toBe(pollId)
    const headers = { [REQUEST_ID_HEADER]: 'edge-7f3a9c21' }
    expect(await request(`${task}/status`, pollId, { headers })).toBe('edge-7f3a9c21')

    expect(await request(task, pollId, { method: 'POST' })).not.toBe(pollId)
    for (const path of ['/api/channels', `${task}/image/0`, `${task}/status/extra`]) {
      expect(await request(path, pollId)).not.toBe(pollId)
    }
    const invalidIds = [
      'arbitrary-value',
      `${pollId} trailing`,
      '00000000-0000-0000-0000-000000000000',
    ]
    for (const bad of invalidIds) {
      expect(await request(`${task}/status`, bad)).not.toBe(bad)
    }
  })

  it('preserves the empty response after a WebSocket upgrade', async () => {
    const handle = withRequestContext(() => undefined)
    expect(await handle(new Request('http://localhost/ws'))).toBeUndefined()
  })

  it('logs nothing extra outside a request', () => {
    expect(requestLogFields()).toEqual({})
  })
})

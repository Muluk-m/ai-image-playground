import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { CAPABILITIES } from '@image-playground/shared'
import { Elysia } from 'elysia'

const bffRoot = resolve(import.meta.dir, '../../..')
process.env.PORT = '0'
process.env.CORS_ALLOWED_ORIGINS = 'https://app.example.com'
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? ''
process.env.OPERATOR_CONFIG_FILE = resolve(bffRoot, 'operator-config.example.json')
process.env.INTERNAL_API_TOKEN = 'fixture-service-credential-alpha'

const { app } = await import('../../app')
const { capabilityUnavailable } = await import('../../lib/capabilities')

describe('GET /api/capabilities', () => {
  it('is public and returns only explicitly client-exposed capabilities', async () => {
    const response = await app.handle(new Request('http://localhost/api/capabilities'))
    const body = (await response.json()) as Record<string, boolean>
    const exposedKeys = Object.entries(CAPABILITIES)
      .filter(([, definition]) => definition.clientExposed)
      .map(([key]) => key)
      .sort()

    expect(response.status).toBe(200)
    expect(Object.keys(body).sort()).toEqual(
      [
        ...exposedKeys,
        'projectDocumentIdentity',
        'canvasPendingMedia',
        'directSubmitExactMedia',
        'analytics',
      ].sort(),
    )
    // 未配置 PostHog 项目 key（或 analytics:product 关闭）时不下发分析配置。
    expect(body.analytics).toBeNull()
    // 节点画布常开后（752adb55c）退役的四个旧字段不再下发。
    for (const retired of [
      'canvas:nodes',
      'canvas:blank-generate',
      'canvas:node-run',
      'canvas:script',
    ])
      expect(body).not.toHaveProperty(retired)
    expect(body.projectDocumentIdentity).toBe(true)
    // 读取端（#1452）上线满一天后打开：客户端可写上传中节点，不再等图片上云才同步。
    expect(body.canvasPendingMedia).toBe(true)
    expect(body.directSubmitExactMedia).toBe(true)
    expect(body['accounts:login']).toBe(true)
    expect(body['accounts:self-register']).toBe(false)
    expect(body['accounts:sync']).toBe(false)
    expect(body).not.toHaveProperty('operator:console')
  })

  it('keeps the operator capability behind service authentication', async () => {
    const unauthenticated = await app.handle(
      new Request('http://localhost/internal/admin/capabilities'),
    )
    expect(unauthenticated.status).toBe(401)

    const response = await app.handle(
      new Request('http://localhost/internal/admin/capabilities', {
        headers: { authorization: 'Bearer fixture-service-credential-alpha' },
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      accounts_login: true,
      operator_console: false,
    })
  })

  it('standardizes unavailable capability responses', async () => {
    const helperApp = new Elysia().get('/missing', () => capabilityUnavailable('billing:credits'))
    const response = await helperApp.handle(new Request('http://localhost/missing'))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: 'capability_unavailable',
      capability: 'billing:credits',
    })
  })
})

import { databasePoolFromEnv } from '@image-playground/db'
import type { ClientCapabilityManifest } from '@image-playground/shared'

const env = (key: string, fallback?: string): string => {
  const v = process.env[key]
  if (v && v.trim()) return v.trim()
  if (fallback !== undefined) return fallback
  throw new Error(`Missing env: ${key}`)
}

const cookieSecret = env('ADMIN_COOKIE_SECRET')
if (cookieSecret.length < 32) {
  throw new Error('ADMIN_COOKIE_SECRET must be at least 32 chars')
}

const googleClientId = env('ADMIN_GOOGLE_CLIENT_ID', '')
const googleClientSecret = env('ADMIN_GOOGLE_CLIENT_SECRET', '')
const googleAllowedEmails = Object.freeze(
  env('ADMIN_GOOGLE_ALLOWED_EMAILS', '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean),
)
// An allowlist-less client id would let any Google account in, so all three are required.
const googleLoginEnabled = Boolean(
  googleClientId && googleClientSecret && googleAllowedEmails.length > 0,
)

export const config = {
  port: Number(env('PORT', '37378')),
  // Google login replaces the shared password rather than sitting beside it.
  adminPassword: googleLoginEnabled ? '' : env('ADMIN_PASSWORD'),
  google: {
    enabled: googleLoginEnabled,
    clientId: googleClientId,
    clientSecret: googleClientSecret,
    allowedEmails: googleAllowedEmails,
  },
  // Origin the Google redirect URI is built from; empty falls back to the request's own origin.
  publicOrigin: env('ADMIN_PUBLIC_ORIGIN', '').replace(/\/+$/, ''),
  // Origin the browser lives on. OAuth completion redirects here after the API sets its cookie.
  frontendOrigin: env('ADMIN_FRONTEND_ORIGIN', '').replace(/\/+$/, ''),
  cookieSecret,
  bffInternalUrl: env('BFF_INTERNAL_URL', 'http://127.0.0.1:37377').replace(/\/+$/, ''),
  auth: {
    get internalApiToken(): string {
      return env('INTERNAL_API_TOKEN', '')
    },
  },
  assertValid(): void {
    if (resolvedAdminCapabilities.accountsLogin && !config.auth.internalApiToken) {
      throw new Error('Missing env: INTERNAL_API_TOKEN')
    }
  },
  databaseUrl: env('DATABASE_URL'),
  /** Pool size and idle release from env, shown as aip-admin in pg_stat_activity. */
  databasePool: databasePoolFromEnv('aip-admin'),
  corsOrigins: env(
    'ADMIN_CORS_ALLOWED_ORIGINS',
    env('ADMIN_FRONTEND_ORIGIN', '').replace(/\/+$/, ''),
  ),
  // admin 前端 dist 目录；为空时 server 不挂静态托管（dev 模式由 vite 跑前端）
  staticDir: env('ADMIN_DIST_DIR', ''),
  /** 运维看板读部署记录的文件；compose 把宿主机上的部署日志只读挂到这里。 */
  opsDeploymentsLog: env('OPS_DEPLOYMENTS_LOG', ''),
  /** 这套部署在部署日志里的名字：paid（生产）或 test。 */
  opsDeploymentName: env('OPS_DEPLOYMENT_NAME', ''),
  /** PostHog 项目控制台根地址（如 https://us.posthog.com/project/797563），未配置时前端错误页不显示跳转入口。 */
  get posthogProjectUrl(): string {
    const raw = env('POSTHOG_PROJECT_URL', '').replace(/\/+$/, '')
    if (!raw) return ''
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
      return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
    } catch {
      return ''
    }
  },
}
export interface ResolvedAdminCapabilities {
  readonly accountsLogin: boolean
  readonly accountsSync: boolean
  readonly billingCredits?: boolean
}

let resolvedAdminCapabilities: ResolvedAdminCapabilities = Object.freeze({
  accountsLogin: false,
  accountsSync: false,
})

export function getAdminCapabilities(): ResolvedAdminCapabilities {
  return resolvedAdminCapabilities
}

export function setAdminCapabilitiesForTesting(capabilities: ResolvedAdminCapabilities): void {
  resolvedAdminCapabilities = Object.freeze({ ...capabilities })
}

export async function loadAdminCapabilities(
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
): Promise<void> {
  const response = await fetchImpl(`${config.bffInternalUrl}/api/capabilities`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) {
    throw new Error(`Cannot resolve Admin capabilities: HTTP ${response.status}`)
  }
  const body = (await response.json()) as Partial<ClientCapabilityManifest>
  if (typeof body['accounts:login'] !== 'boolean') {
    throw new Error('Cannot resolve Admin capabilities: invalid manifest')
  }
  resolvedAdminCapabilities = Object.freeze({
    accountsLogin: body['accounts:login'],
    accountsSync: body['accounts:sync'] === true,
    ...(body['billing:credits'] === true ? { billingCredits: true } : {}),
  })
}

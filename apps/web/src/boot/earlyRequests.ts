import { EARLY_REQUESTS_KEY } from './constants'

/**
 * 启动要等三个往返：运行时配置，然后能力清单和登录状态。它们原本等主脚本下载执行完才发出，
 * 慢网络上白等一两秒。earlyRequestsPlugin 的内联脚本在 HTML 到达时就发请求，应用起来后各取一次。
 *
 * 只提前，不改规则：取不到、地址对不上或请求失败，调用方都按原路重新请求。
 * 探测登录的条件与 authClient 的 `shouldProbeSession` 相同，由 earlyRequests.test.ts 逐例比对。
 */
export interface EarlyRuntimeConfig {
  ok: boolean
  status: number
  body: string
}

export interface EarlyCapabilities {
  response: Promise<Response>
  /** 启动已有结果或已放弃时调用，不让挂起的请求继续占着连接。 */
  cancel: () => void
}

export interface EarlyUser {
  response: Promise<Response>
  /** 发出时刻与当时记住的用户，供 authClient 判断结果是否还可信。 */
  at: number
  mark: string | null
}

interface EarlyRequests {
  config?: Promise<EarlyRuntimeConfig>
  base?: string
  capabilities?: EarlyCapabilities
  user?: EarlyUser
}

function store(): EarlyRequests | undefined {
  return (globalThis as { [EARLY_REQUESTS_KEY]?: EarlyRequests })[EARLY_REQUESTS_KEY]
}

/** 每个结果只给一次；重试必须重新请求。 */
function take<K extends keyof EarlyRequests>(key: K): EarlyRequests[K] {
  const early = store()
  const value = early?.[key]
  if (early) delete early[key]
  return value
}

export function takeEarlyRuntimeConfig(): Promise<EarlyRuntimeConfig> | undefined {
  return take('config')
}

export function takeEarlyCapabilities(base: string): EarlyCapabilities | undefined {
  const early = take('capabilities')
  return store()?.base === base ? early : undefined
}

export function takeEarlyUser(base: string): EarlyUser | undefined {
  const user = take('user')
  return store()?.base === base ? user : undefined
}

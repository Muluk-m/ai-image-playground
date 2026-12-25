// 必须是第一个导入：旧内核缺的运行时 API 要在任何业务模块执行前补上。
import './boot/polyfills'
import { type ReactNode, StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { signalBootReady, signalBootStage } from './boot/ready'
import { bootstrapLocale, i18next } from './i18n'
import './index.css'
import {
  configureErrorReporting,
  installErrorReporting,
  reportClientError,
} from './lib/errorReporting'
import { initPostHog } from './lib/posthog'
import { installPwaPromptCapture } from './lib/pwaInstall'
import { loadRuntimeConfig } from './lib/runtimeConfig'
import { installMobileViewportGuards } from './lib/viewport'
import { initTheme } from './theme'

installErrorReporting()
installMobileViewportGuards()
installPwaPromptCapture()

/**
 * 启动链原本是串的：JS → 运行时配置 → 分片 → 能力/频道 → 首帧。每一环都是一个往返，
 * 冷启动整屏黑 3.8s。这里把不依赖配置的两件事（首帧分片、语料）在第一行就发出去，
 * 与配置请求并行。闪屏由 index.html 画芽，一直盖到工作台或故障页，再淡出。
 */
const localeReady = bootstrapLocale()

/** Dev-only screens have no App or ProblemScreen to dismiss the splash. */
function BootReady({ children }: { children: ReactNode }) {
  useEffect(() => {
    signalBootReady()
  }, [])
  return children
}

// 不用顶层 await：旧内核（国产浏览器常见的 Chromium 80 多版本）解析不了，整页会停在启动失败。
async function start(): Promise<void> {
  if (
    import.meta.env.DEV &&
    new URLSearchParams(location.search).get('prototype') === 'creation-review'
  ) {
    initTheme()
    await localeReady
    const { default: CreationReview } = await import('./features/creation-review/CreationReview')
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <BootReady>
          <CreationReview />
        </BootReady>
      </StrictMode>,
    )
    return
  }
  const gateModules = Promise.all([
    import('./auth/AuthGate'),
    import('./lib/channels/bootstrapChannels'),
    import('./lib/clientCapabilities'),
    import('./lib/authClient'),
  ])

  // Capabilities and channel discovery share one startup round trip. The channel request can return
  // 401 before login; AuthGate retries it after establishing an authenticated session.
  signalBootStage('runtime-config')
  let runtime: Awaited<ReturnType<typeof loadRuntimeConfig>>
  try {
    runtime = await loadRuntimeConfig()
  } catch {
    initTheme()
    const [auth] = await gateModules
    await localeReady
    createRoot(document.getElementById('root')!).render(
      <auth.ProblemScreen
        title={i18next.t('status.unavailableTitle', { ns: 'auth' })}
        description={i18next.t('status.unavailableDescription', { ns: 'auth' })}
        retry={() => window.location.reload()}
      />,
    )
    return
  }
  configureErrorReporting(runtime.bff.enabled ? runtime.bff.baseUrl : null)
  // 首帧的明暗已由 index.html 里的内联脚本定好；这里接手后续变化。
  initTheme()
  signalBootStage('modules')
  const [
    auth,
    { preloadChannels, refreshChannelsWhenVisible },
    { bootstrapClientCapabilities, getClientPostHogConfig },
    { preloadCurrentUser, shouldProbeSession, discardStartupUser },
  ] = await gateModules
  if (runtime.bff.enabled && shouldProbeSession()) preloadCurrentUser()
  // 频道清单只决定模型下拉里有什么，首帧不等它；能力决定登录页还是工作台，必须等。
  preloadChannels(runtime.bff.enabled, runtime.bff.baseUrl)
  // 页面开着时运营可能停用或恢复模型：回到前台时再问一次，别一直按打开那一刻的清单走。
  refreshChannelsWhenVisible()
  const root = createRoot(document.getElementById('root')!, {
    // 没有错误边界接住的渲染异常会卸掉整棵树；带上组件栈报上去，再保留 React 默认的控制台输出。
    onUncaughtError: (error, info) => {
      reportClientError('react', error, { componentStack: info.componentStack?.slice(0, 2000) })
      console.error(error)
    },
  })
  const render = (node: ReactNode) => root.render(<StrictMode>{node}</StrictMode>)
  async function mountAfterCapabilities(): Promise<void> {
    try {
      // 英文语料是按需 chunk，首帧之前就得落地，否则登录页会先闪一遍中文。
      signalBootStage('capabilities')
      await Promise.all([
        localeReady,
        bootstrapClientCapabilities(runtime.bff.enabled, runtime.bff.baseUrl, true),
      ])
      initPostHog(getClientPostHogConfig())
      render(<auth.AuthGate />)
    } catch (error) {
      // 用户可能过很久才点重试，期间别的标签页会换账号：丢掉预取的身份，重试时重新问。
      discardStartupUser()
      reportClientError('error', error, { stage: 'capabilities' })
      render(
        <auth.ProblemScreen
          title={i18next.t('status.unavailableTitle', { ns: 'auth' })}
          description={i18next.t('status.unavailableDescription', { ns: 'auth' })}
          retry={() => {
            render(<auth.LoadingScreen />)
            void mountAfterCapabilities()
          }}
        />,
      )
    }
  }
  void mountAfterCapabilities()
}

void start()

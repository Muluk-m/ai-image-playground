import { useEffect, useRef, useState } from 'react'
import androidRelease from '../../../web/public/downloads/android.json'
import { Button } from '../../../web/src/components/ui/button'
import { Icon } from '../../../web/src/components/ui/icon'
import { siteAssetUrl } from '../../../web/src/features/guide/content/siteAssets'
import type { Locale } from '../catalog'

const IN_APP_BROWSER_RE =
  /MicroMessenger|DingTalk|Lark|Feishu|Weibo|QQ\/|FBAN|FBAV|Instagram|Line\//i

const DEFAULT_ORIGIN = 'https://muvloom.online'

const DOWNLOAD_COPY = {
  'zh-CN': {
    title: '下载幕芽 App',
    lead: '全屏独立运行，图片与视频创作触手可及。国内直连下载，无需额外应用商店。',
    inAppNotice:
      '当前在内置浏览器中打开，可能无法直接下载安装包。请点击右上角菜单，选择「在浏览器中打开」。',
    otherOriginNotice:
      '当前 Android 安装包指向 muvloom.online；若你使用企业专属域名登录，请直接通过浏览器或「添加到主屏幕」访问当前地址。',
    androidBadge: 'Android 7.0+',
    androidDirectTag: '国内直连',
    androidTitle: 'Android 客户端',
    androidSubtitle: 'TWA 轻量化打包，网页发版即同步更新，支持离线图标与独立全屏窗口。',
    androidDownload: '下载 Android 安装包（APK）',
    androidNotes: [
      '同源高速直连下载，国内网络无需代理即可获取。',
      '首次安装若系统提示「未知来源应用」，允许浏览器安装即可继续。',
      '装有 Chrome / Edge 的手机以无地址栏全屏模式运行，其余国产机型自动兼容打开。',
    ],
    shaLabel: 'SHA-256 校验',
    copySha: '复制校验值',
    copied: '已复制',
    copyFailed: '复制失败',
    iosBadge: 'iPhone / iPad',
    iosTitle: 'iOS 主屏幕应用',
    iosSubtitle: '通过 Safari 添加到主屏幕，无需下载大体积安装包即可全屏启动。',
    iosStep1Prefix: '在 iPhone / iPad 上用 Safari 打开',
    iosStep2Prefix: '点击底部工具栏的',
    iosStep2Badge: '分享',
    iosStep3Prefix: '选择',
    iosStep3Badge: '添加到主屏幕',
    iosOpenWeb: '打开网页工作台',
    qrTitle: '手机扫码直达本页',
    qrBody: '使用手机相机或浏览器扫码，直接在手机上下载安装。',
    qrAlt: '幕芽下载页二维码',
    copyLink: '复制下载页链接',
  },
  en: {
    title: 'Download Muvloom',
    lead: 'Run Muvloom as a full-screen standalone app with direct APK download and instant updates.',
    inAppNotice:
      'In-app browsers may block APK downloads. Open the top-right menu and choose "Open in browser".',
    otherOriginNotice:
      'This Android APK connects to muvloom.online. If you sign in on an enterprise domain, open the current URL directly in your browser or use Add to Home Screen.',
    androidBadge: 'Android 7.0+',
    androidDirectTag: 'Direct APK',
    androidTitle: 'Android App',
    androidSubtitle:
      'Lightweight Trusted Web Activity package that stays up to date with every web release.',
    androidDownload: 'Download Android APK',
    androidNotes: [
      'Direct first-party HTTPS download with no Play Store required.',
      'Allow installing unknown apps from your browser when prompted for the first time.',
      'Runs full-screen without an address bar via Chrome / Edge, with automatic Custom Tabs / browser fallback on other devices.',
    ],
    shaLabel: 'SHA-256',
    copySha: 'Copy checksum',
    copied: 'Copied',
    copyFailed: 'Copy failed',
    iosBadge: 'iPhone / iPad',
    iosTitle: 'iOS Home Screen App',
    iosSubtitle: 'Add Muvloom via Safari to launch full screen from your Home Screen.',
    iosStep1Prefix: 'Open in Safari on iPhone or iPad:',
    iosStep2Prefix: 'Tap the bottom toolbar',
    iosStep2Badge: 'Share',
    iosStep3Prefix: 'Choose',
    iosStep3Badge: 'Add to Home Screen',
    iosOpenWeb: 'Open web workspace',
    qrTitle: 'Scan on your phone',
    qrBody: 'Scan with your phone camera or browser to open this download page directly.',
    qrAlt: 'QR code for Muvloom download page',
    copyLink: 'Copy page link',
  },
} as const

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function configuredOrigin(): string {
  const raw = (import.meta.env.VITE_PUBLIC_ORIGIN as string | undefined)?.trim()
  return raw ? raw.replace(/\/+$/, '') : DEFAULT_ORIGIN
}

export function DownloadPage({ locale }: { locale: Locale }) {
  const text = DOWNLOAD_COPY[locale]
  const [inAppBrowser, setInAppBrowser] = useState(false)
  const [origin, setOrigin] = useState(configuredOrigin)
  const [shaStatus, setShaStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [linkStatus, setLinkStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [liveAnnouncement, setLiveAnnouncement] = useState('')
  const shaTimerRef = useRef<number | null>(null)
  const linkTimerRef = useRef<number | null>(null)

  useEffect(() => {
    const ua = navigator.userAgent ?? ''
    setInAppBrowser(IN_APP_BROWSER_RE.test(ua))
    if (window.location.origin && /^https?:\/\//i.test(window.location.origin)) {
      setOrigin(window.location.origin.replace(/\/+$/, ''))
    }
    return () => {
      if (shaTimerRef.current !== null) window.clearTimeout(shaTimerRef.current)
      if (linkTimerRef.current !== null) window.clearTimeout(linkTimerRef.current)
    }
  }, [])

  const copyText = async (
    value: string,
    setStatus: (s: 'idle' | 'copied' | 'failed') => void,
    timerRef: { current: number | null },
  ) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    try {
      await navigator.clipboard.writeText(value)
      setStatus('copied')
      setLiveAnnouncement(text.copied)
    } catch {
      setStatus('failed')
      setLiveAnnouncement(text.copyFailed)
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setStatus('idle')
    }, 2000)
  }

  const sizeLabel = formatBytes(androidRelease.sizeBytes)
  const shortSha = `${androidRelease.sha256.slice(0, 12)}…${androidRelease.sha256.slice(-8)}`
  const path = locale === 'en' ? '/en/download/' : '/download/'
  const shareUrl = `${origin}${path}`
  const hostDisplay = origin.replace(/^https?:\/\//, '')
  const isAlternateOrigin = origin !== DEFAULT_ORIGIN
  const qrSrc = locale === 'en' ? '/downloads/download-qr-en.svg' : '/downloads/download-qr.svg'

  const iosSteps = [
    { prefix: text.iosStep1Prefix, badge: `${hostDisplay}/image`, icon: null },
    { prefix: text.iosStep2Prefix, badge: text.iosStep2Badge, icon: 'share' as const },
    { prefix: text.iosStep3Prefix, badge: text.iosStep3Badge, icon: 'add' as const },
  ]

  return (
    <main className="dl-page">
      <span role="status" aria-live="polite" className="sr-only">
        {liveAnnouncement}
      </span>

      <header className="dl-hero">
        <img
          src={siteAssetUrl('/brand/muvloom-icon.svg')}
          width={64}
          height={64}
          alt=""
          className="dl-icon"
        />
        <h1>{text.title}</h1>
        <p className="dl-lead">{text.lead}</p>
      </header>

      {inAppBrowser ? (
        <div role="status" className="dl-inapp-banner">
          <Icon name="info" size="sm" />
          <span>{text.inAppNotice}</span>
        </div>
      ) : null}

      <section className="dl-grid" aria-label={text.title}>
        {/* Android TWA Card */}
        <article className="dl-card dl-card--primary">
          <div className="dl-card-tags">
            <span className="dl-tag dl-tag--accent">{text.androidDirectTag}</span>
            <span className="dl-tag">{text.androidBadge}</span>
          </div>
          <h2>{text.androidTitle}</h2>
          <p className="dl-card-sub">{text.androidSubtitle}</p>

          <div className="dl-meta">
            <span>v{androidRelease.version}</span>
            <span aria-hidden="true">·</span>
            <span>{sizeLabel}</span>
            <span aria-hidden="true">·</span>
            <span>{androidRelease.packageId}</span>
          </div>

          <a
            href={androidRelease.url}
            download={androidRelease.filename}
            className="dl-primary-btn motion-press"
          >
            <Icon name="download" size="sm" />
            <span>{text.androidDownload}</span>
          </a>

          {isAlternateOrigin ? <p className="dl-origin-note">{text.otherOriginNotice}</p> : null}

          <ul className="dl-notes">
            {text.androidNotes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>

          <div className="dl-checksum">
            <span className="dl-checksum-label">{text.shaLabel}</span>
            <code title={androidRelease.sha256}>{shortSha}</code>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => void copyText(androidRelease.sha256, setShaStatus, shaTimerRef)}
            >
              <Icon name={shaStatus === 'copied' ? 'check' : 'copy'} size="xs" />
              <span>
                {shaStatus === 'copied'
                  ? text.copied
                  : shaStatus === 'failed'
                    ? text.copyFailed
                    : text.copySha}
              </span>
            </Button>
          </div>
        </article>

        {/* iOS Home Screen Card */}
        <article className="dl-card">
          <div className="dl-card-tags">
            <span className="dl-tag">{text.iosBadge}</span>
          </div>
          <h2>{text.iosTitle}</h2>
          <p className="dl-card-sub">{text.iosSubtitle}</p>

          <ol className="dl-steps">
            {iosSteps.map((step, index) => (
              <li key={step.badge}>
                <span aria-hidden="true" className="dl-step-num">
                  {index + 1}
                </span>
                <div className="dl-step-body">
                  <span>{step.prefix}</span>
                  <span className="dl-step-pill">
                    {step.icon ? <Icon name={step.icon} size="xs" /> : null}
                    <span>{step.badge}</span>
                  </span>
                </div>
              </li>
            ))}
          </ol>

          <a href="/image" className="dl-secondary-btn motion-press">
            <span>{text.iosOpenWeb}</span>
            <Icon name="arrowRight" size="xs" />
          </a>
        </article>
      </section>

      {/* Desktop scan QR strip */}
      <section className="dl-qr-card" aria-label={text.qrTitle}>
        <div className="dl-qr-frame">
          <img src={qrSrc} width={132} height={132} alt={text.qrAlt} />
        </div>
        <div className="dl-qr-copy">
          <h2>{text.qrTitle}</h2>
          <p>{text.qrBody}</p>
          <div className="dl-qr-actions">
            <code>{`${hostDisplay}${path}`}</code>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void copyText(shareUrl, setLinkStatus, linkTimerRef)}
            >
              <Icon name={linkStatus === 'copied' ? 'check' : 'copy'} size="xs" />
              <span>
                {linkStatus === 'copied'
                  ? text.copied
                  : linkStatus === 'failed'
                    ? text.copyFailed
                    : text.copyLink}
              </span>
            </Button>
          </div>
        </div>
      </section>
    </main>
  )
}

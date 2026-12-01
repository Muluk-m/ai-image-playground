import { useId } from 'react'
import { usePwaInstall } from '../hooks/usePwaInstall'
import { useTranslation } from '../i18n'
import { canvasOwnsMainPane } from '../lib/appPaths'
import { usePathname } from '../lib/pathname'
import type { PwaInstallPlatform } from '../lib/pwaInstall'
import { useStore } from '../store'
import Overlay from './patterns/Overlay'
import { Button } from './ui/button'
import { Icon, type IconName } from './ui/icon'

interface GuideStep {
  prefix: string
  badge: string
  badgeIcon?: IconName
  suffix?: string
}

/**
 * 移动端专属 PWA 安装引导：浮在底部导航上方，不挤压首屏输入框。
 * Android 捕获到 `beforeinstallprompt` 时直接唤起系统安装弹框；
 * iOS（及未触发原生弹框的国产浏览器）点击后打开对应平台的步骤浮层。
 */
export default function PwaInstallPrompt() {
  const { t } = useTranslation('shell')
  const { t: tCommon } = useTranslation('common')
  const appMode = useStore((s) => s.appMode)
  const pathname = usePathname()
  const hiddenByCanvas = canvasOwnsMainPane(appMode, pathname)
  const { visible, platform, guideOpen, prompting, install, closeGuide, dismiss } =
    usePwaInstall(hiddenByCanvas)
  const titleId = useId()

  if (!visible) return null

  const guide = resolveGuideContent(platform, t)

  return (
    <>
      <aside
        aria-label={t('pwa.bannerAria')}
        className="studio-pwa-install-bar animate-sheet-up-in fixed inset-x-3 z-30 md:hidden"
        style={{ bottom: 'calc(var(--mobile-nav-height, 56px) + 8px)' }}
      >
        <div className="flex items-center gap-3 rounded-2xl border border-border bg-card/95 px-3 py-2.5 shadow-popover ring-1 ring-hairline backdrop-blur-xl">
          <img src="/brand/muvloom-icon.svg" alt="" className="size-9 shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-body-sm font-semibold text-foreground">
              {t('pwa.title')}
            </div>
            <div className="truncate text-label-sm text-muted-foreground">{t('pwa.subtitle')}</div>
          </div>
          <Button
            type="button"
            size="sm"
            disabled={prompting}
            className="shrink-0"
            onClick={() => void install()}
          >
            {t('pwa.install')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('pwa.dismiss')}
            autoTooltip={false}
            className="relative shrink-0 text-muted-foreground after:absolute after:-inset-1.5 after:content-['']"
            onClick={dismiss}
          >
            <Icon name="close" />
          </Button>
        </div>
      </aside>

      {guideOpen && guide ? (
        <Overlay
          onClose={closeGuide}
          layout="fill"
          role="none"
          className="flex flex-col justify-end p-3"
          style={{ paddingBottom: 'calc(var(--safe-area-bottom) + 1.5rem)' }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            className="animate-sheet-up-in mx-auto flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden rounded-3xl bg-card shadow-dialog ring-1 ring-hairline"
          >
            <div className="flex shrink-0 items-center gap-3 border-b border-border px-5 py-4">
              <img src="/brand/muvloom-icon.svg" alt="" className="size-9 shrink-0 rounded-lg" />
              <div className="min-w-0 flex-1">
                <h2 id={titleId} className="truncate text-base font-semibold text-foreground">
                  {guide.title}
                </h2>
                <p className="truncate text-xs text-muted-foreground">{guide.subtitle}</p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={tCommon('action.close')}
                autoTooltip={false}
                className="relative shrink-0 text-muted-foreground after:absolute after:-inset-1.5 after:content-['']"
                onClick={closeGuide}
              >
                <Icon name="close" />
              </Button>
            </div>

            <ol className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-5 py-4">
              {guide.steps.map((step, index) => (
                <li key={step.badge} className="flex items-start gap-3">
                  <span
                    aria-hidden="true"
                    className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-label-sm font-semibold text-primary"
                  >
                    {index + 1}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5 text-body-sm text-foreground">
                    <span>{step.prefix}</span>
                    <span className="inline-flex items-center gap-1 rounded-md border border-border bg-secondary px-2 py-0.5 text-xs font-medium text-foreground">
                      {step.badgeIcon ? <Icon name={step.badgeIcon} size="xs" /> : null}
                      <span>{step.badge}</span>
                    </span>
                    {step.suffix ? <span>{step.suffix}</span> : null}
                  </div>
                </li>
              ))}
            </ol>

            <div className="shrink-0 px-5 pb-4 pt-1">
              <Button type="button" variant="outline" className="w-full" onClick={closeGuide}>
                {t('pwa.guide.done')}
              </Button>
            </div>
          </div>

          {guide.showBottomPointer ? (
            <div
              aria-hidden="true"
              className="pointer-events-none mt-2 flex shrink-0 justify-center text-primary"
            >
              <Icon
                name="chevronDown"
                size="md"
                className="animate-bounce motion-reduce:animate-none"
              />
            </div>
          ) : null}
        </Overlay>
      ) : null}
    </>
  )
}

function resolveGuideContent(
  platform: PwaInstallPlatform,
  t: ReturnType<typeof useTranslation<'shell'>>['t'],
): {
  title: string
  subtitle: string
  steps: GuideStep[]
  showBottomPointer: boolean
} | null {
  if (platform === 'ios-safari') {
    return {
      title: t('pwa.guide.iosSafari.title'),
      subtitle: t('pwa.guide.iosSafari.subtitle'),
      showBottomPointer: true,
      steps: [
        {
          prefix: t('pwa.guide.iosSafari.step1Prefix'),
          badge: t('pwa.guide.iosSafari.step1Badge'),
          badgeIcon: 'share',
          suffix: t('pwa.guide.iosSafari.step1Suffix'),
        },
        {
          prefix: t('pwa.guide.iosSafari.step2Prefix'),
          badge: t('pwa.guide.iosSafari.step2Badge'),
          badgeIcon: 'add',
        },
        {
          prefix: t('pwa.guide.iosSafari.step3Prefix'),
          badge: t('pwa.guide.iosSafari.step3Badge'),
          suffix: t('pwa.guide.iosSafari.step3Suffix'),
        },
      ],
    }
  }
  if (platform === 'ios-browser') {
    return {
      title: t('pwa.guide.iosBrowser.title'),
      subtitle: t('pwa.guide.iosBrowser.subtitle'),
      showBottomPointer: false,
      steps: [
        {
          prefix: t('pwa.guide.iosBrowser.step1Prefix'),
          badge: t('pwa.guide.iosBrowser.step1Badge'),
          badgeIcon: 'share',
          suffix: t('pwa.guide.iosBrowser.step1Suffix'),
        },
        {
          prefix: t('pwa.guide.iosBrowser.step2Prefix'),
          badge: t('pwa.guide.iosBrowser.step2Badge'),
          badgeIcon: 'add',
        },
        {
          prefix: t('pwa.guide.iosBrowser.step3Prefix'),
          badge: t('pwa.guide.iosBrowser.step3Badge'),
          suffix: t('pwa.guide.iosBrowser.step3Suffix'),
        },
      ],
    }
  }
  if (platform === 'ios-inapp') {
    return {
      title: t('pwa.guide.iosInApp.title'),
      subtitle: t('pwa.guide.iosInApp.subtitle'),
      showBottomPointer: false,
      steps: [
        {
          prefix: t('pwa.guide.iosInApp.step1Prefix'),
          badge: t('pwa.guide.iosInApp.step1Badge'),
          badgeIcon: 'more',
        },
        {
          prefix: t('pwa.guide.iosInApp.step2Prefix'),
          badge: t('pwa.guide.iosInApp.step2Badge'),
          badgeIcon: 'add',
        },
      ],
    }
  }
  if (platform === 'android-inapp') {
    return {
      title: t('pwa.guide.androidInApp.title'),
      subtitle: t('pwa.guide.androidInApp.subtitle'),
      showBottomPointer: false,
      steps: [
        {
          prefix: t('pwa.guide.androidInApp.step1Prefix'),
          badge: t('pwa.guide.androidInApp.step1Badge'),
          badgeIcon: 'more',
        },
        {
          prefix: t('pwa.guide.androidInApp.step2Prefix'),
          badge: t('pwa.guide.androidInApp.step2Badge'),
          badgeIcon: 'add',
        },
      ],
    }
  }
  if (platform === 'android') {
    return {
      title: t('pwa.guide.androidManual.title'),
      subtitle: t('pwa.guide.androidManual.subtitle'),
      showBottomPointer: false,
      steps: [
        {
          prefix: t('pwa.guide.androidManual.step1Prefix'),
          badge: t('pwa.guide.androidManual.step1Badge'),
          badgeIcon: 'more',
        },
        {
          prefix: t('pwa.guide.androidManual.step2Prefix'),
          badge: t('pwa.guide.androidManual.step2Badge'),
          badgeIcon: 'add',
        },
      ],
    }
  }
  return null
}

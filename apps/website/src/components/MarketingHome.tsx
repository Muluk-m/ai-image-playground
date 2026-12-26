import { useEffect, useRef, useState } from 'react'
import { Button } from '../../../web/src/components/ui/button'
import { Icon } from '../../../web/src/components/ui/icon'
import { guideClipUrl } from '../../../web/src/features/guide/content/media'
import { siteAssetUrl } from '../../../web/src/features/guide/content/siteAssets'
import { initTheme, setThemeChoice } from '../../../web/src/theme'
import { editions, type Locale } from '../catalog'
import { rememberSiteLocale } from '../localeSelection'
import { caseRows, HOME_IMAGES, MARK, marketingCopy } from '../marketing'
import { ContactModal } from './ContactModal'

const CONTACT_HASH = '#contact'
const CONTACT_HISTORY_KEY = 'muvloomContact'

function contactHistoryState(open: boolean): Record<string, unknown> {
  const current = window.history.state
  const base = current && typeof current === 'object' ? current : {}
  return { ...base, [CONTACT_HISTORY_KEY]: open }
}

function contactEntryOpen(): boolean {
  return window.history.state?.[CONTACT_HISTORY_KEY] === true
}

function pageUrl(hash: string): string {
  return window.location.pathname + window.location.search + hash
}

// 和工作台同一份主题设置（aip.theme）。官网只给亮、暗两档，跟随系统仍可在工作台里选。
function toggleTheme() {
  setThemeChoice(document.documentElement.classList.contains('dark') ? 'light' : 'dark')
}

function Film({ label, caption }: { label: string; caption: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const video = ref.current
    if (!video || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    video.muted = true
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!video) return
        if (entry?.isIntersecting) {
          video.preload = 'auto'
          video.play().catch(() => {
            video.controls = true
          })
        } else video.pause()
      },
      { threshold: 0.4 },
    )
    observer.observe(video)
    return () => observer.disconnect()
  }, [])
  return (
    <section className="mkt-promo">
      <div className="mkt-wrap">
        <video
          ref={ref}
          controls
          muted
          playsInline
          preload="none"
          poster={siteAssetUrl('/guide-assets/zh/clips/promo-site-zh-poster.webp')}
          width={1280}
          height={720}
          aria-label={label}
        >
          <source src={guideClipUrl('promo-site-zh.webm')} type="video/webm" />
          <source src={guideClipUrl('promo-site-zh.mp4')} type="video/mp4" />
        </video>
        <p>{caption}</p>
      </div>
    </section>
  )
}

export function MarketingHome({
  locale,
  start,
}: {
  locale: Locale
  start: (placement: 'navigation' | 'hero') => void
}) {
  const text = marketingCopy[locale]
  const [contactOpen, setContactOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const home = locale === 'en' ? '/en/' : '/'
  const download = locale === 'en' ? '/en/download/' : '/download/'
  const guide = editions[locale].root
  // 选了「跟随系统」的人，系统切换明暗时页面也跟着换。
  useEffect(() => initTheme(), [])
  useEffect(() => {
    if (!menuOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [menuOpen])
  const openContact = (event: { preventDefault(): void }) => {
    event.preventDefault()
    if (contactEntryOpen()) {
      setContactOpen(true)
      return
    }
    // 压一条历史，浏览器后退先关掉弹窗，而不是离开首页。
    window.history.pushState(contactHistoryState(true), '', pageUrl(CONTACT_HASH))
    setContactOpen(true)
  }
  const closeContact = () => {
    if (contactEntryOpen()) {
      window.history.back()
      return
    }
    setContactOpen(false)
  }

  // 带 #contact 打开就弹出联系方式。落地时先把当前记录改成「关着」，再压一条「开着」，
  // 这样后退先关弹窗。页内跳到 #contact 时，浏览器已经压过记录，只补上标记。
  // 关闭按钮走 history.back()，不额外留一条记录。
  useEffect(() => {
    if (window.location.hash === CONTACT_HASH && !contactEntryOpen()) {
      window.history.replaceState(contactHistoryState(false), '', pageUrl(''))
      window.history.pushState(contactHistoryState(true), '', pageUrl(CONTACT_HASH))
    }
    const sync = () => {
      if (window.location.hash === CONTACT_HASH && !contactEntryOpen())
        window.history.replaceState(contactHistoryState(true), '', pageUrl(CONTACT_HASH))
      setContactOpen(contactEntryOpen())
    }
    sync()
    window.addEventListener('popstate', sync)
    window.addEventListener('hashchange', sync)
    return () => {
      window.removeEventListener('popstate', sync)
      window.removeEventListener('hashchange', sync)
    }
  }, [])

  return (
    <main className="mkt" data-locale={locale}>
      <div className="mkt-wrap">
        <nav className="mkt-nav" aria-label={text.brand}>
          <a className="mkt-brand" href={home}>
            <img src={MARK} width={24} height={24} alt="" />
            {text.brand}
          </a>
          <div className="mkt-links">
            <a href="#cases">{text.nav.cases}</a>
            <a href="#features">{text.nav.features}</a>
            <a href="/explore">{text.nav.inspiration}</a>
            <a href={guide}>{text.nav.guide}</a>
            <a href="/pricing">{text.nav.pricing}</a>
            <a href={download}>{text.nav.download}</a>
          </div>
          <div className="mkt-nav-end">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="mkt-theme"
              aria-label={text.nav.theme}
              onClick={toggleTheme}
            >
              <Icon name="light" className="sun" />
              <Icon name="dark" className="moon" />
            </Button>
            <a className="mkt-nav-pricing" href="/pricing">
              {text.nav.pricing}
            </a>
            <a
              href={locale === 'en' ? '/' : '/en/'}
              hrefLang={locale === 'en' ? 'zh-CN' : 'en'}
              aria-label={locale === 'en' ? 'Switch to Chinese' : '切换到英文'}
              onClick={() => rememberSiteLocale(locale === 'en' ? 'zh-CN' : 'en')}
            >
              {locale === 'en' ? '中文' : 'EN'}
            </a>
            <button type="button" className="mkt-signin" onClick={() => start('navigation')}>
              {text.nav.signIn}
            </button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="mkt-menu-btn"
              aria-expanded={menuOpen}
              aria-controls="mkt-mobile-menu"
              aria-label={
                menuOpen
                  ? locale === 'en'
                    ? 'Close navigation menu'
                    : '关闭导航菜单'
                  : locale === 'en'
                    ? 'Open navigation menu'
                    : '打开导航菜单'
              }
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              <Icon name={menuOpen ? 'close' : 'list'} />
            </Button>
          </div>
        </nav>
        {menuOpen ? (
          <div id="mkt-mobile-menu" className="mkt-mobile-menu">
            <a href="#cases" onClick={() => setMenuOpen(false)}>
              {text.nav.cases}
            </a>
            <a href="#features" onClick={() => setMenuOpen(false)}>
              {text.nav.features}
            </a>
            <a href="/explore" onClick={() => setMenuOpen(false)}>
              {text.nav.inspiration}
            </a>
            <a href={guide} onClick={() => setMenuOpen(false)}>
              {text.nav.guide}
            </a>
            <a href="/pricing" onClick={() => setMenuOpen(false)}>
              {text.nav.pricing}
            </a>
            <a href={download} onClick={() => setMenuOpen(false)}>
              {text.nav.download}
            </a>
          </div>
        ) : null}

        <header className="mkt-hero">
          <div>
            <h1 className="mkt-title">
              {text.hero.title[0]}
              <br />
              {text.hero.title[1]}
            </h1>
            <p className="mkt-lead">{text.hero.body}</p>
            <div className="mkt-cta">
              <button type="button" className="mkt-btn-primary" onClick={() => start('hero')}>
                {text.hero.start}
              </button>
              <a className="mkt-sec" href={guide}>
                {text.hero.guide}
              </a>
            </div>
          </div>
          <div className="mkt-shot">
            <img src={HOME_IMAGES.hero} width={1560} height={1200} alt={text.hero.shotAlt} />
          </div>
        </header>
        <Film label={text.film.label} caption={text.film.caption} />
      </div>

      <section className="mkt-band" id="cases">
        <div className="mkt-wrap">
          <div className="mkt-intro">
            <h2>{text.cases.title}</h2>
          </div>
          {caseRows(locale).map((row, index) => (
            <article key={row.id} className={`mkt-task${index % 2 === 1 ? ' flip' : ''}`}>
              <div className={`mkt-imgs ${row.figures.length === 4 ? 'four' : 'two'}`}>
                {row.figures.map((figure) => (
                  <figure key={figure.src}>
                    <img
                      src={figure.src}
                      alt={figure.alt}
                      loading="lazy"
                      decoding="async"
                      width={row.figures.length === 4 ? 420 : 640}
                      height={row.figures.length === 4 ? 420 : 853}
                    />
                    <figcaption>{figure.caption}</figcaption>
                  </figure>
                ))}
              </div>
              <div className="mkt-text">
                <h3>{row.title}</h3>
                <p className="mkt-said">
                  <span className="mkt-said-k">{text.cases.input}</span>
                  {row.prompt}
                  {row.tail ? <span className="mkt-nw">{row.tail}</span> : null}
                </p>
              </div>
            </article>
          ))}
        </div>
      </section>

      <div className="mkt-wrap">
        <section className="mkt-facts" id="features">
          <h2>{text.features.title}</h2>
          <dl>
            {text.features.rows.map(([term, detail]) => (
              <div key={term}>
                <dt>{term}</dt>
                <dd>{detail}</dd>
              </div>
            ))}
          </dl>
        </section>
        <div className="mkt-end">
          <p>{text.pricing.line}</p>
          <a href="/pricing">{text.pricing.link} →</a>
        </div>
      </div>

      <footer className="mkt-foot">
        <div className="mkt-wrap mkt-fgrid">
          <div>
            <a className="mkt-brand" href={home}>
              <img src={MARK} width={24} height={24} alt="" />
              {text.brand}
            </a>
            <p className="mkt-tag">{text.footer.tagline}</p>
            <p className="mkt-copy">{text.footer.copy}</p>
          </div>
          <div className="mkt-col">
            <h4>{text.footer.product}</h4>
            <a href="#cases">{text.nav.cases}</a>
            <a href="#features">{text.nav.features}</a>
            <a href="/explore">{text.nav.inspiration}</a>
            <a href="/pricing">{text.nav.pricing}</a>
            <a href={download}>{text.nav.download}</a>
          </div>
          <div className="mkt-col" id="contact">
            <h4>{text.footer.help}</h4>
            <a href={guide}>{text.nav.guide}</a>
            <a href="#contact" onClick={openContact}>
              {text.footer.contact}
            </a>
          </div>
          <div className="mkt-col">
            <h4>{text.footer.legal}</h4>
            <a href="/terms">{text.footer.terms}</a>
            <a href="/privacy">{text.footer.privacy}</a>
          </div>
        </div>
      </footer>
      <ContactModal open={contactOpen} locale={locale} onClose={closeContact} />
    </main>
  )
}

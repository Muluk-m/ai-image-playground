import { guideEn } from '../../web/src/features/guide/content/en'
import { guideZhCN } from '../../web/src/features/guide/content/zh-CN'
import { type GuideContent, guideEntries } from '../../web/src/features/guide/model'

export type Locale = 'zh-CN' | 'en'
export const editions = { 'zh-CN': guideZhCN, en: guideEn }
export const copy = {
  'zh-CN': {
    brand: '幕芽 Muvloom',
    start: '开始创作',
    explore: '探索创作',
    guide: '使用指南',
    pricing: '定价',
    download: '下载 App',
    downloadTitle: '下载幕芽 App — Android 直连安装包与 iOS 主屏幕指南',
    downloadDescription:
      '国内直连下载幕芽 Muvloom Android 安装包（TWA 轻量客户端），或通过 iOS Safari 添加到主屏幕全屏使用。',
    title: '幕芽：图片和视频的在线创作工具',
    kicker: '给想象，一个世界。',
    scroll: '向下，展开想象',
    world: '你的角色。你的世界。',
    idea: '从一个念头开始',
    storyboard: '灵感，逐格展开。',
    beats: ['描绘', '出发', '遇见'],
    next: '下一幕，由你。',
    close: '关闭',
    back: '返回官网',
    character: '角色世界',
    boards: '故事分镜',
    view: '查看分镜',
    terms: '服务条款',
    privacy: '隐私政策',
    homeTitle: '幕芽 Muvloom：图片和视频的在线创作工具',
    description: '幕芽：图片和视频的在线创作工具。可以附上参考图，结果直接显示在对话里。',
    loginTitle: '登录幕芽 Muvloom',
    loginLead: '继续你的创作。',
    loading: '正在连接…',
    retry: '重试',
    unavailable: '暂时无法连接，请重试。',
    search: '搜索指南',
    empty: '没有找到相关内容',
    scenarios: '为你的下一次创作',
    image: '图片创作',
    video: '视频创作',
    canvas: '画布创作',
    imageBody: '描述画面，加入参考图，继续调整构图与细节。',
    videoBody: '从想法或已有图片出发，生成视频并继续整理创作素材。',
    canvasBody: '把参考、图片与视频放在同一张画布中，与智能体一起推进作品。',
    learn: '查看指南',
    notFound: '这一页还没有故事。',
    copyFailed: '复制失败，请选中文字后手动复制。',
    copied: '已复制',
    copy: '复制提示词',
  },
  en: {
    brand: 'Muvloom',
    start: 'Start creating',
    explore: 'Explore',
    guide: 'Guide',
    pricing: 'Pricing',
    download: 'Download',
    downloadTitle: 'Download Muvloom App — Android APK & iOS Home Screen',
    downloadDescription:
      'Direct Android APK download (lightweight TWA) or add Muvloom to your iOS Home Screen via Safari.',
    title: 'Muvloom: online creation tool for images and video',
    kicker: 'Give imagination a world.',
    scroll: 'Scroll to imagine',
    world: 'Your characters. Your world.',
    idea: 'It starts with an idea',
    storyboard: 'Imagine the next frame.',
    beats: ['Imagine', 'Explore', 'Become'],
    next: 'Make the next scene yours.',
    close: 'Close',
    back: 'Back to home',
    character: 'Character world',
    boards: 'Storyboards',
    view: 'View storyboard',
    terms: 'Terms',
    privacy: 'Privacy',
    homeTitle: 'Muvloom: online creation tool for images and video',
    description:
      'Muvloom: online creation tool for images and video. You can attach reference images. Results appear right in the chat.',
    loginTitle: 'Sign in to Muvloom',
    loginLead: 'Continue creating.',
    loading: 'Connecting…',
    retry: 'Try again',
    unavailable: 'Unable to connect. Please try again.',
    search: 'Search the guide',
    empty: 'No matching results',
    scenarios: 'For your next creation',
    image: 'Image creation',
    video: 'Video creation',
    canvas: 'Canvas creation',
    imageBody: 'Describe a scene, add reference images, and refine the composition and details.',
    videoBody:
      'Start with an idea or an image, generate a video, and keep developing your material.',
    canvasBody:
      'Bring references, images and videos together on one canvas and develop your work with an AI agent.',
    learn: 'Read the guide',
    notFound: 'This page has no story yet.',
    copyFailed: 'Copy failed. Select the text and copy it manually.',
    copied: 'Copied',
    copy: 'Copy prompt',
  },
} as const
export const scenarios = ['image', 'video', 'canvas'] as const
export type Scenario = (typeof scenarios)[number]
export interface SitePage {
  path: string
  locale: Locale
  kind: 'home' | 'guide' | 'moved' | 'login' | 'scenario' | 'download'
  /** 指南页面 `group/page`；指南首页没有。 */
  guideKey?: string
  /** 跳转页：旧地址（相对指南 root）与新地址。 */
  movedFrom?: string
  movedTo?: string
  scenario?: Scenario
}
/** 依次找第一个存在的指南页面（`group/page`）；这一语言都没有时回到指南首页。 */
export function guidePath(guide: GuideContent, ...keys: string[]) {
  const entries = guideEntries(guide)
  for (const key of keys) {
    const entry = entries.find((item) => item.key === key)
    if (entry) return entry.path
  }
  return guide.root
}
export const pageList: SitePage[] = (['zh-CN', 'en'] as const).flatMap((locale) => {
  const prefix = locale === 'en' ? '/en' : ''
  const guide = editions[locale]
  return [
    { path: `${prefix}/`, locale, kind: 'home' },
    { path: `${prefix}/login/`, locale, kind: 'login' },
    { path: `${prefix}/download/`, locale, kind: 'download' },
    ...scenarios.map((scenario) => ({
      path: `${prefix}/create/${scenario}/`,
      locale,
      kind: 'scenario' as const,
      scenario,
    })),
    { path: guide.root, locale, kind: 'guide' },
    ...guideEntries(guide).map((entry) => ({
      path: entry.path,
      locale,
      kind: 'guide' as const,
      guideKey: entry.key,
    })),
    ...Object.entries(guide.moved)
      .filter(([from]) => from)
      .map(([from, moved]) => ({
        path: `${guide.root}${from}`,
        locale,
        kind: 'moved' as const,
        movedFrom: from,
        movedTo: `${guide.root}${moved.to}`,
      })),
  ]
})
export function findPage(path: string): SitePage | undefined {
  const normalized = `${path.replace(/\/+$/, '')}/`
  return pageList.find((page) => page.path === normalized)
}
/** 未知地址的语言。英文站在 `/en` 与 `/guide/en`，其余按中文。 */
export function localeFromPath(path: string): Locale {
  const normalized = path.replace(/\/+$/, '') || '/'
  if (
    normalized === '/en' ||
    normalized.startsWith('/en/') ||
    normalized === '/guide/en' ||
    normalized.startsWith('/guide/en/')
  )
    return 'en'
  return 'zh-CN'
}
/** 另一语言里内容对应的页面；没有对应页时返回 undefined（不写 hreflang）。 */
export function counterpartPage(page: SitePage): SitePage | undefined {
  return pageList.find(
    (other) =>
      other.locale !== page.locale &&
      other.kind === page.kind &&
      other.guideKey === page.guideKey &&
      other.movedFrom === page.movedFrom &&
      other.scenario === page.scenario,
  )
}
/** 语言切换链接的目标：有对应页去对应页，否则去另一语言的指南首页。 */
export function alternatePage(page: SitePage): SitePage {
  return (
    counterpartPage(page) ??
    pageList.find(
      (other) => other.locale !== page.locale && other.path === editions[other.locale].root,
    )!
  )
}
export function pageMeta(page: SitePage) {
  const text = copy[page.locale]
  if (page.kind === 'guide' || page.kind === 'moved') {
    const guide = editions[page.locale]
    if (page.kind === 'moved')
      return {
        title: `${guide.chrome.movedTitle} — ${text.brand}`,
        description: guide.chrome.movedBody,
      }
    return page.guideKey
      ? guideEntries(guide).find((entry) => entry.key === page.guideKey)!.page.meta
      : guide.meta
  }
  if (page.kind === 'login') return { title: text.loginTitle, description: text.loginLead }
  if (page.kind === 'download')
    return { title: text.downloadTitle, description: text.downloadDescription }
  if (page.kind === 'scenario' && page.scenario)
    return {
      title: `${text[page.scenario]} — ${text.brand}`,
      description: text[`${page.scenario}Body`],
    }
  return { title: text.homeTitle, description: text.description }
}

// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ImageContextMenu from '../../components/ImageContextMenu'
import Lightbox, { ImagePreview } from '../../components/Lightbox'
import { useStore } from '../../store'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const IMAGE_SRC = 'data:image/png;base64,iVBORw0KGgo='
const THUMBNAIL_SRC = 'data:image/webp;base64,dGh1bWI='

const { downloadBlob, ensureImageCached, ensureImageThumbnailCached } = vi.hoisted(() => ({
  downloadBlob: vi.fn(),
  ensureImageCached: vi.fn(),
  ensureImageThumbnailCached: vi.fn(),
}))

vi.mock('../../store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store')>()
  return {
    ...actual,
    ensureImageCached,
    ensureImageThumbnailCached,
  }
})

vi.mock('../../lib/imageCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/imageCache')>()
  return {
    ...actual,
    ensureImageCached,
    ensureImageThumbnailCached,
  }
})

vi.mock('../../lib/imageSource', async (original) => ({
  ...(await original<typeof import('../../lib/imageSource')>()),
  loadLocalOriginal: ensureImageCached,
}))

vi.mock('../../lib/downloadImages', () => ({ downloadBlob }))

let host: HTMLDivElement
let root: Root

function stubPointer(kind: 'coarse' | 'fine') {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes(kind),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
}

beforeEach(() => {
  downloadBlob.mockClear()
  ensureImageCached.mockReset()
  ensureImageCached.mockResolvedValue(IMAGE_SRC)
  ensureImageThumbnailCached.mockReset()
  ensureImageThumbnailCached.mockResolvedValue(undefined)
  stubPointer('fine')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ blob: async () => new Blob(['x'], { type: 'image/png' }) })),
  )
  useStore.setState({
    lightboxImageId: 'img-1',
    lightboxImageList: ['img-1'],
    tasks: [],
    maskDraft: null,
    showToast: vi.fn(),
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

/** 取图一律是异步的（本机图走 IndexedDB，平台图走签名 URL），先等它落下来。 */
async function renderLightbox() {
  await act(async () => root.render(<Lightbox />))
}

function lightboxRoot(): HTMLDivElement {
  const el = document.body.querySelector<HTMLDivElement>('[data-lightbox-root]')
  if (!el) throw new Error('lightbox not rendered')
  return el
}

function lightboxImage(): HTMLImageElement {
  const img = lightboxRoot().querySelector<HTMLImageElement>('img[data-image-id]')
  if (!img) throw new Error('lightbox image not rendered')
  return img
}

/** 派发一次触控事件，返回它是否被 preventDefault */
function fireTouch(
  target: Element,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  points: Array<{ x: number; y: number }>,
): boolean {
  const touches = points.map((p) => ({ clientX: p.x, clientY: p.y, target }) as unknown as Touch)
  const event = new TouchEvent(type, {
    bubbles: true,
    cancelable: true,
    touches,
    targetTouches: touches,
    changedTouches: touches,
  })
  act(() => {
    target.dispatchEvent(event)
  })
  return event.defaultPrevented
}

/** 双击放大到 300%，触发旧代码里拦截 touchstart 的那条分支 */
function zoomInByDoubleTap(image: HTMLImageElement) {
  fireTouch(image, 'touchstart', [{ x: 100, y: 100 }])
  fireTouch(image, 'touchend', [])
  fireTouch(image, 'touchstart', [{ x: 100, y: 100 }])
  fireTouch(image, 'touchend', [])
  expect(image.parentElement?.style.transform).toContain('scale(3)')
}

describe('Lightbox 触控手势', () => {
  it('放大后单指静止触摸不被取消，长按保存菜单仍能弹出', async () => {
    await renderLightbox()
    const image = lightboxImage()
    zoomInByDoubleTap(image)

    expect(fireTouch(image, 'touchstart', [{ x: 100, y: 100 }])).toBe(false)
  })

  it('双指捏合仍被取消', async () => {
    await renderLightbox()
    const image = lightboxImage()

    expect(
      fireTouch(image, 'touchstart', [
        { x: 80, y: 100 },
        { x: 180, y: 100 },
      ]),
    ).toBe(true)
  })

  it('单指移动超过阈值后才拦截并开始拖动', async () => {
    await renderLightbox()
    const image = lightboxImage()
    zoomInByDoubleTap(image)

    fireTouch(image, 'touchstart', [{ x: 100, y: 100 }])
    // 长按时手指的轻微抖动不算拖动
    expect(fireTouch(image, 'touchmove', [{ x: 102, y: 101 }])).toBe(false)
    const before = image.parentElement?.style.transform

    expect(fireTouch(image, 'touchmove', [{ x: 160, y: 100 }])).toBe(true)
    expect(image.parentElement?.style.transform).not.toBe(before)
  })

  it('系统长按菜单打断触摸（touchcancel）后不残留拖动状态', async () => {
    await renderLightbox()
    const image = lightboxImage()
    zoomInByDoubleTap(image)

    fireTouch(image, 'touchstart', [{ x: 100, y: 100 }])
    fireTouch(image, 'touchcancel', [])
    const before = image.parentElement?.style.transform

    expect(fireTouch(image, 'touchmove', [{ x: 200, y: 100 }])).toBe(false)
    expect(image.parentElement?.style.transform).toBe(before)
  })

  it('未缩放时纵向拖拽超过阈值触发关闭，短拖松手自动回弹', async () => {
    await renderLightbox()
    const image = lightboxImage()
    const shell = lightboxRoot().querySelector<HTMLDivElement>('[data-lightbox-media-shell]')!

    // 用可控时钟代替 mockReturnValueOnce 队列：React / jsdom 等其他调用方也会读
    // performance.now()，队列里的值会被它们吃掉，慢机器上就串位。
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      // Short drag springs back and stays open.
      now = 0
      fireTouch(image, 'touchstart', [{ x: 150, y: 200 }])
      now = 400
      expect(fireTouch(image, 'touchmove', [{ x: 152, y: 245 }])).toBe(true)
      expect(shell.style.transform).toContain('translate3d(')
      now = 420
      fireTouch(image, 'touchend', [])
      expect(useStore.getState().lightboxImageId).toBe('img-1')
      expect(shell.style.transform).toBe('')

      // Fast short drag followed by a pause > 100ms expires stale velocity and springs back.
      now = 1000
      fireTouch(image, 'touchstart', [{ x: 150, y: 200 }])
      now = 1010
      expect(fireTouch(image, 'touchmove', [{ x: 151, y: 250 }])).toBe(true)
      now = 1200
      fireTouch(image, 'touchend', [])
      expect(useStore.getState().lightboxImageId).toBe('img-1')
      expect(shell.style.transform).toBe('')

      // Drag past dismiss distance closes Lightbox.
      now = 2000
      fireTouch(image, 'touchstart', [{ x: 150, y: 200 }])
      now = 2400
      fireTouch(image, 'touchmove', [{ x: 152, y: 340 }])
      now = 2420
      fireTouch(image, 'touchend', [])
      expect(useStore.getState().lightboxImageId).toBeNull()
    } finally {
      clock.mockRestore()
    }
  })
})

describe('Lightbox 保存按钮', () => {
  function saveButton(): HTMLButtonElement | null {
    return lightboxRoot().querySelector<HTMLButtonElement>('button[data-save-image]')
  }

  it('鼠标与触屏设备都能下载原图和导出', async () => {
    await renderLightbox()
    expect(saveButton()?.textContent).toContain('下载原图')
    expect(lightboxRoot().textContent).toContain('导出')

    act(() => root.unmount())
    stubPointer('coarse')
    root = createRoot(host)
    await renderLightbox()
    expect(saveButton()?.textContent).toContain('下载原图')
  })

  it('点击后走下载路径', async () => {
    stubPointer('coarse')
    await renderLightbox()

    await act(async () => {
      saveButton()?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(downloadBlob).toHaveBeenCalledTimes(1)
    expect(useStore.getState().lightboxImageId).toBe('img-1')
  })
})

describe('Lightbox 原图加载', () => {
  /** 原图卡在读的那一段：缩略图在，原图没到。 */
  function holdOriginal(): (url: string) => void {
    let release: (url: string) => void = () => {}
    ensureImageCached.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          release = resolve
        }),
    )
    ensureImageThumbnailCached.mockResolvedValue({
      dataUrl: THUMBNAIL_SRC,
      width: 4000,
      height: 3000,
    })
    return (url: string) => release(url)
  }

  it('原图还在读时先铺缩略图并说明，读到再换上原图', async () => {
    const release = holdOriginal()
    await renderLightbox()

    expect(lightboxImage().src).toBe(THUMBNAIL_SRC)
    expect(lightboxRoot().textContent).toContain('原图加载中')

    await act(async () => {
      release(IMAGE_SRC)
    })

    expect(lightboxImage().src).toBe(IMAGE_SRC)
    expect(lightboxRoot().textContent).not.toContain('原图加载中')
  })

  it('原图没到位时不把缩略图当原图存下去', async () => {
    holdOriginal()
    stubPointer('coarse')
    await renderLightbox()

    await act(async () => {
      lightboxRoot()
        .querySelector('button[data-save-image]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(downloadBlob).not.toHaveBeenCalled()
  })
})

it('waits for original pixels before allowing download or export from ImagePreview', async () => {
  await act(async () =>
    root.render(<ImagePreview src={THUMBNAIL_SRC} originalPending onClose={vi.fn()} />),
  )
  const download = () => document.querySelector<HTMLButtonElement>('[data-save-image]')!
  const exportButton = () =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (one) => one.textContent === '导出',
    )!
  expect(download().disabled).toBe(true)
  expect(exportButton().disabled).toBe(true)
  expect(lightboxImage().src).toBe(THUMBNAIL_SRC)
  await act(async () => root.render(<ImagePreview src={IMAGE_SRC} onClose={vi.fn()} />))
  expect(download().disabled).toBe(false)
  expect(exportButton().disabled).toBe(false)
  expect(lightboxImage().src).toBe(IMAGE_SRC)
})

it('shows original failure with a retry instead of a permanent loading indicator', async () => {
  const retry = vi.fn()
  await act(async () =>
    root.render(
      <ImagePreview src={THUMBNAIL_SRC} originalFailed onRetryOriginal={retry} onClose={vi.fn()} />,
    ),
  )
  expect(lightboxRoot().textContent).toContain('原图加载失败')
  expect(lightboxRoot().textContent).not.toContain('原图加载中')
  expect(lightboxRoot().querySelector('.animate-spin')).toBeNull()
  expect(document.querySelector<HTMLButtonElement>('[data-save-image]')?.disabled).toBe(true)
  const button = [...lightboxRoot().querySelectorAll('button')].find(
    (one) => one.textContent === '重试',
  )!
  act(() => button.click())
  expect(retry).toHaveBeenCalledTimes(1)
})

it.each([
  'pending',
  'failed',
] as const)('blocks preview-only context-menu actions: %s', async (state) => {
  const render = (ready: boolean) =>
    root.render(
      <>
        <ImageContextMenu />
        <ImagePreview
          src={ready ? IMAGE_SRC : THUMBNAIL_SRC}
          originalPending={!ready && state === 'pending'}
          originalFailed={!ready && state === 'failed'}
          onClose={vi.fn()}
        />
      </>,
    )
  await act(async () => render(false))
  const blocked = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  act(() => lightboxImage().dispatchEvent(blocked))
  expect(blocked.defaultPrevented).toBe(true)
  expect(document.querySelector('[role="menu"]')).toBeNull()
  expect(lightboxImage().className).not.toContain('saveable-image')
  await act(async () => render(true))
  act(() =>
    lightboxImage().dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
    ),
  )
  expect(document.querySelector('[role="menu"]')).not.toBeNull()
})

describe('Lightbox explicit close control', () => {
  it('closes a loaded preview without triggering media actions', async () => {
    await renderLightbox()
    const close = document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')
    expect(close).not.toBeNull()
    act(() => close!.click())
    expect(useStore.getState().lightboxImageId).toBeNull()
    expect(downloadBlob).not.toHaveBeenCalled()
  })

  it('allows closing while the original and thumbnail are still loading', async () => {
    ensureImageCached.mockReturnValue(new Promise(() => {}))
    ensureImageThumbnailCached.mockReturnValue(new Promise(() => {}))
    await renderLightbox()
    const close = document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')
    expect(close).not.toBeNull()
    act(() => close!.click())
    expect(useStore.getState().lightboxImageId).toBeNull()
  })

  it('cancels a pending close animation when switching images or unmounting so onClose is not invoked late', async () => {
    const originalAnimate = Element.prototype.animate
    const originalMatchMedia = window.matchMedia
    const animations: Array<{
      onfinish: (() => void) | null
      oncancel: (() => void) | null
      cancel: ReturnType<typeof vi.fn>
    }> = []

    window.matchMedia = vi.fn(() => ({
      matches: false,
      media: '',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia

    Element.prototype.animate = vi.fn(() => {
      const anim = {
        onfinish: null as (() => void) | null,
        oncancel: null as (() => void) | null,
        cancel: vi.fn(),
      }
      animations.push(anim)
      return anim as unknown as Animation
    })

    try {
      const onClose = vi.fn()
      await act(async () => root.render(<ImagePreview src={IMAGE_SRC} onClose={onClose} />))
      const shell = document.querySelector<HTMLElement>('[data-lightbox-media-shell]')!
      vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({
        left: 100,
        top: 100,
        right: 500,
        bottom: 400,
        width: 400,
        height: 300,
        x: 100,
        y: 100,
        toJSON: () => {},
      } as DOMRect)

      const close = document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!
      act(() => close.click())
      expect(animations.length).toBeGreaterThan(0)
      const shellAnim = animations[0]!
      expect(onClose).not.toHaveBeenCalled()

      // Switch to another image mid-close: close animation must cancel and not call onClose.
      await act(async () => root.render(<ImagePreview src={THUMBNAIL_SRC} onClose={onClose} />))
      expect(shellAnim.cancel).toHaveBeenCalled()
      expect(shellAnim.onfinish).toBeNull()
      expect(onClose).not.toHaveBeenCalled()

      // Trigger close again, then unmount before animation finishes: must cancel without calling onClose.
      animations.length = 0
      act(() => document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
      const secondAnim = animations[0]!
      await act(async () => root.render(<></>))
      expect(secondAnim.cancel).toHaveBeenCalled()
      expect(secondAnim.onfinish).toBeNull()
      expect(onClose).not.toHaveBeenCalled()
    } finally {
      if (originalAnimate === undefined) {
        // @ts-expect-error restore jsdom default
        delete Element.prototype.animate
      } else {
        Element.prototype.animate = originalAnimate
      }
      window.matchMedia = originalMatchMedia
    }
  })
})

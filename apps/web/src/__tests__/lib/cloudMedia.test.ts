// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resolveMediaBlob, resolveMediaSource } from '../../lib/cloudMedia'

/**
 * 回源限流：预览六路、原图两路。作品页一进来就在铺预览，用户这时点复用 / 编辑 / 看原图，
 * 那几张不能排在整页预览后面——2026-09-22 生产实测，刚加载完就点复用要等 21s。
 */
const id = (n: number) => `aip-media:${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`

let release: Array<() => void>
let holding: boolean
let accessed: string[]
let pending: Promise<unknown>[]

it('shares original pixels between viewers without encoding until a string consumer requests them', async () => {
  holding = false
  const reader = vi.spyOn(FileReader.prototype, 'readAsDataURL')
  try {
    const ref = id(91873)
    const [detail, lightbox] = await Promise.all([resolveMediaBlob(ref), resolveMediaBlob(ref)])
    expect(detail).toBe(lightbox)
    expect(reader).not.toHaveBeenCalled()
    const [first, second] = await Promise.all([resolveMediaSource(ref), resolveMediaSource(ref)])
    expect(first).toMatch(/^data:.*;base64,Ynl0ZXM=$/)
    expect(second).toBe(first)
    expect(reader).toHaveBeenCalledTimes(1)
    expect(accessed).toHaveLength(1)
  } finally {
    reader.mockRestore()
  }
})

it('stops waiting for shared Base64 conversion without interrupting the other reader', async () => {
  holding = false
  const ref = id(91874)
  await resolveMediaBlob(ref)
  const read = FileReader.prototype.readAsDataURL
  let finish!: () => void
  const reader = vi
    .spyOn(FileReader.prototype, 'readAsDataURL')
    .mockImplementationOnce(function (this: FileReader, blob: Blob) {
      finish = () => read.call(this, blob)
    })
  const gone = new AbortController()
  try {
    const first = resolveMediaSource(ref, 'original', true, gone.signal)
    const other = resolveMediaSource(ref)
    await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(1))
    gone.abort()
    await expect(first).rejects.toBe(gone.signal.reason)
    finish()
    await expect(other).resolves.toContain('data:')
    expect(reader).toHaveBeenCalledTimes(1)
  } finally {
    reader.mockRestore()
  }
})

beforeEach(() => {
  release = []
  holding = true
  accessed = []
  pending = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).endsWith('/access')) {
        accessed.push(String(url))
        // 取签名地址先挂住，制造「六路都占着、后面排队」的现场。
        if (holding) await new Promise<void>((resolve) => release.push(resolve))
        return Response.json({
          originalUrl: 'https://media.example/bytes',
          previewUrl: 'https://media.example/bytes',
          expiresAt: Date.now() + 60_000,
        })
      }
      return new Response('bytes', { headers: { 'content-type': 'image/png' } })
    }),
  )
})

afterEach(async () => {
  holding = false
  for (const resume of release) resume()
  // 即使取消断言失败，也先放完被拦住的请求，别让它们用到下一个用例的 fetch。
  await Promise.allSettled(pending)
  vi.unstubAllGlobals()
})

it('用户点出来的那张插在正在铺的预览之前', async () => {
  const background = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => resolveMediaSource(id(n), 'preview'))
  await vi.waitFor(() => expect(accessed).toHaveLength(6))

  const urgent = resolveMediaSource(id(9), 'original', true)
  // 预览六路都占着也不挡原图：它走自己的名额。

  await vi.waitFor(() => expect(accessed).toHaveLength(7))
  expect(accessed[6]).toContain('00000009')

  holding = false
  for (const resume of release) resume()
  await expect(urgent).resolves.toContain('data:')
  await Promise.all(background)
})

it('后台已在排队的同一张图，侧栏用 urgent 再要时把它提到队首，不跟着整页预览等', async () => {
  const background = [11, 12, 13, 14, 15, 16, 17, 18].map((n) =>
    resolveMediaSource(id(n), 'preview'),
  )
  await vi.waitFor(() => expect(accessed).toHaveLength(6))

  const sidebar = resolveMediaSource(id(18), 'display', true)
  release.shift()?.()

  await vi.waitFor(() => expect(accessed).toHaveLength(7))
  expect(accessed[6]).toContain('00000018')

  holding = false
  for (const resume of release) resume()
  await expect(sidebar).resolves.toContain('data:')
  await Promise.all(background)
})

it('后台那张还在查本机缓存、没进队列时侧栏就要了，入队时也排到背景预览前面', async () => {
  const background = [31, 32, 34, 35, 36, 37, 38].map((n) => resolveMediaSource(id(n), 'preview'))
  await vi.waitFor(() => expect(accessed).toHaveLength(6))
  await new Promise((resolve) => setTimeout(resolve, 20))

  // 同一拍里：后台先要 33，侧栏紧接着 urgent 再要——这时 33 还在 getCachedMedia 里。
  const late = resolveMediaSource(id(33), 'preview')
  const sidebar = resolveMediaSource(id(33), 'display', true)
  await new Promise((resolve) => setTimeout(resolve, 20))
  release.shift()?.()

  await vi.waitFor(() => expect(accessed).toHaveLength(7))
  expect(accessed[6]).toContain('00000033')

  holding = false
  for (const resume of release) resume()
  await expect(sidebar).resolves.toContain('data:')
  await Promise.all([...background, late])
})

it('滑走的预览不再占队：先取眼前的；滑回来能重新取，还有别处在等的不放弃', async () => {
  const running = [41, 42, 43, 44, 45, 46].map((n) => resolveMediaSource(id(n), 'preview'))
  await vi.waitFor(() => expect(accessed).toHaveLength(6))
  const gone = new AbortController()
  const abandoned = resolveMediaSource(id(47), 'preview', false, gone.signal)
  const shared = resolveMediaSource(id(48), 'preview', false, gone.signal)
  const sharedElsewhere = resolveMediaSource(id(48), 'preview')
  const visible = resolveMediaSource(id(49), 'preview')
  pending = [...running, abandoned, shared, sharedElsewhere, visible]
  await new Promise((resolve) => setTimeout(resolve, 20))
  gone.abort()
  // 不等空位；同一信号上的两处都应退出，另一处对 48 的订阅保留。
  await Promise.all([abandoned, shared].map((p) => expect(p).rejects.toBe(gone.signal.reason)))

  release.shift()?.()
  await vi.waitFor(() => expect(accessed).toHaveLength(7))
  expect(accessed[6]).toContain('00000048')

  const again = resolveMediaSource(id(47), 'preview')
  holding = false
  for (const resume of release) resume()
  await expect(again).resolves.toContain('data:')
  await Promise.all([...running, sharedElsewhere, visible])
  expect(accessed.filter((url) => url.includes('00000047'))).toHaveLength(1)
})

it('原图最多两路同时下载', async () => {
  const originals = [61, 62, 63].map((n) => resolveMediaSource(id(n), 'original', true))
  await vi.waitFor(() => expect(accessed).toHaveLength(2))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(accessed).toHaveLength(2)
  holding = false
  for (const resume of release) resume()
  await Promise.all(originals)
  expect(accessed).toHaveLength(3)
})

it('还在排队时滑走又滑回，原调用立即退出，新调用只回源一次', async () => {
  const running = [71, 72, 73, 74, 75, 76].map((n) => resolveMediaSource(id(n), 'preview'))
  await vi.waitFor(() => expect(accessed).toHaveLength(6))
  const gone = new AbortController()
  const first = resolveMediaSource(id(77), 'preview', false, gone.signal)
  await new Promise((resolve) => setTimeout(resolve, 20))
  gone.abort()
  const back = resolveMediaSource(id(77), 'preview')
  pending = [...running, first, back]
  await expect(first).rejects.toBe(gone.signal.reason)
  holding = false
  for (const resume of release) resume()
  await expect(back).resolves.toContain('data:')
  await Promise.all(running)
  expect(accessed.filter((url) => url.includes('00000077'))).toHaveLength(1)
})

it('取消排队中的紧急原图不会占用下一席，也不会让重试继承插队资格', async () => {
  const running = [81, 82].map((n) => resolveMediaBlob(id(n)))
  await vi.waitFor(() => expect(accessed).toHaveLength(2))
  const next = resolveMediaBlob(id(83))
  const gone = new AbortController()
  const queued = resolveMediaBlob(id(84), 'original', true, gone.signal)
  await new Promise((resolve) => setTimeout(resolve, 20))
  gone.abort()
  const retry = resolveMediaBlob(id(84))
  pending = [...running, next, queued, retry]
  await expect(queued).rejects.toBe(gone.signal.reason)
  release.shift()?.()
  await vi.waitFor(() => expect(accessed).toHaveLength(3))
  expect(accessed[2]).toContain('00000083')
  holding = false
  for (const resume of release) resume()
  await Promise.all([...running, next, retry])
  expect(accessed.filter((url) => url.includes('00000084'))).toHaveLength(1)
})

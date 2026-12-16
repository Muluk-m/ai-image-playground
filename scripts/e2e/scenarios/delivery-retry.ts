import assert from 'node:assert/strict'
import {
  generateButton,
  requestsFor,
  resultImages,
  type Scenario,
  typePrompt,
  uniquePrompt,
} from '../kit.ts'

interface QueueRequest {
  method(): string
  url(): string
}

interface QueueRoute {
  request(): QueueRequest
  fulfill(response: { status: number }): Promise<void>
  continue(): Promise<void>
}

/** 隔离云端作品的自动补图，验证下载失败后重试只读原单。 */
export const deliveryRetry: Scenario = {
  name: 'delivery-retry',
  async run({ mock, newSession }) {
    const { page } = await newSession('delivery')
    const prompt = uniquePrompt('delivery')
    const downloads: string[] = []
    let submits = 0
    page.on('request', (request: QueueRequest) => {
      if (request.method() === 'POST' && request.url().endsWith('/submit')) submits++
    })
    await page.route('**/api/generations**', (route: QueueRoute) => route.fulfill({ status: 503 }))
    await page.route('**/v1/queue/requests/*/image/0', (route: QueueRoute) => {
      downloads.push(route.request().url())
      return downloads.length === 1 ? route.fulfill({ status: 503 }) : route.continue()
    })
    await typePrompt(page, prompt)
    await generateButton(page).click()
    await page
      .getByRole('button', { name: '重试任务', exact: true })
      .last()
      .click({ timeout: 60_000 })
    await resultImages(page).first().waitFor({ state: 'visible', timeout: 30_000 })
    await mock.settle()
    assert.equal(downloads.length, 2)
    assert.equal(downloads[1], downloads[0])
    // 先断开作品接口确认本机已落盘，避免平台封面掩盖本机任务或图片丢失。
    await page.reload()
    await page.waitForFunction(
      () => document.querySelector<HTMLImageElement>('img[data-image-id]')?.naturalWidth,
      undefined,
      { timeout: 30_000 },
    )
    assert.equal(await resultImages(page).count(), 1)
    assert.equal(downloads.length, 2, 'reload reads the saved image without downloading again')

    await page.unroute('**/api/generations**')
    const generationsList = /\/api\/generations(\?|$)/
    const loading = page.getByRole('status').filter({ hasText: '正在加载…' })
    let releaseList = () => {}
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve
    })
    // 暂停真实列表请求，确保先看到加载态，再等页面处理并合并回来的记录。
    await page.route(
      generationsList,
      async (route: QueueRoute) => {
        await listGate
        await route.continue()
      },
      { times: 1 },
    )
    await page.reload({ waitUntil: 'domcontentloaded' })
    await loading.waitFor({ state: 'visible', timeout: 30_000 }).catch((error: unknown) => {
      releaseList()
      throw error
    })
    const listResponse = page.waitForResponse(
      (response: { url(): string }) => generationsList.test(response.url()),
      { timeout: 30_000 },
    )
    releaseList()
    const listed = await listResponse
    assert.ok(listed.ok(), 'the platform list should load successfully')
    const platformPage: unknown = await listed.json()
    assert.ok(
      platformPage &&
        typeof platformPage === 'object' &&
        'items' in platformPage &&
        Array.isArray(platformPage.items) &&
        platformPage.items.some(
          (item: unknown) =>
            item && typeof item === 'object' && 'prompt' in item && item.prompt === prompt,
        ),
      'the platform list contains this generated work',
    )
    await loading.waitFor({ state: 'hidden', timeout: 30_000 })
    await resultImages(page).first().waitFor({ state: 'visible', timeout: 30_000 })
    assert.equal(await resultImages(page).count(), 1)
    assert.equal(submits, 1)
    assert.equal(requestsFor(mock, prompt).length, 1)
  },
}

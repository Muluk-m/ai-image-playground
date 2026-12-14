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
    await page.unroute('**/api/generations**')
    await page.reload()
    await resultImages(page).first().waitFor({ state: 'visible', timeout: 30_000 })
    assert.equal(await resultImages(page).count(), 1)
    assert.equal(submits, 1)
    assert.equal(requestsFor(mock, prompt).length, 1)
  },
}

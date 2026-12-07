// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { markHistoryReady } from '../../../../lib/historyReady'

const retention = vi.hoisted(() => ({ days: undefined as number | undefined }))
vi.mock('../../../../hooks/useCloudGenerations', () => ({
  useCloudGenerations: () => ({
    loading: false,
    failed: false,
    hasMore: false,
    snapshot: null,
    loadMore: vi.fn(),
    reload: vi.fn(),
  }),
}))
vi.mock('../../../../auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }))
vi.mock('../../../../lib/clientCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/clientCapabilities')>()),
  isClientCapabilityEnabled: (key: string) => key === 'accounts:sync',
  getGenerationRetentionDays: () => retention.days,
}))

import WorksTab from '../../../../features/library/components/WorksTab'
import { useStore } from '../../../../store'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  markHistoryReady()
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  )
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  useStore.setState({ tasks: [], platformGenerations: [], selectedTaskIds: [] })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  retention.days = undefined
  vi.unstubAllGlobals()
})

it('服务端真正回收时，作品页告诉用户生成记录只留几天、存进素材的永久保存', async () => {
  retention.days = 30
  await act(async () => root.render(<WorksTab search="" />))
  expect(host.textContent).toContain('30')
  expect(host.textContent).toMatch(/kept for 30 days|保留 30 天/)
})

it('dry-run 或停用时不提示保留期', async () => {
  await act(async () => root.render(<WorksTab search="" />))
  expect(host.textContent).not.toMatch(/kept for|保留 \d+ 天/)
})

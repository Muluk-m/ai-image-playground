// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import TaskBulkActions from '../../components/TaskBulkActions'
import { useStore } from '../../store'
import type { TaskRecord } from '../../types'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

function task(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    prompt: 'p',
    params: useStore.getState().params,
    inputImageIds: [],
    outputImages: [],
    status: 'error',
    error: null,
    createdAt: 1,
    finishedAt: 2,
    elapsed: 1,
    ...overrides,
  }
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useStore.setState({ tasks: [], filterStatus: 'all', selectedTaskIds: [] })
})

it('「失败」筛选下全选只选网格里看得见的失败卡，不带上已取消的', () => {
  useStore.setState({
    tasks: [
      task('failed'),
      task('cancelled', { cancelled: true }),
      task('done', { status: 'done' }),
    ],
    platformGenerations: [],
    searchQuery: '',
    filterStatus: 'error',
    filterFavorite: false,
    selectedTaskIds: ['failed'],
  })
  act(() => root.render(<TaskBulkActions />))

  // 只选了一张失败卡就已经是「全选当前可见」。
  expect(host.querySelector('[aria-label="取消全选"]')).not.toBeNull()
  act(() => {
    host.querySelector<HTMLButtonElement>('[aria-label="取消全选"]')?.click()
  })
  expect(useStore.getState().selectedTaskIds).toEqual([])
  // 留下一张看不见的选中，和可见张数相同：仍不算全选。
  act(() => useStore.setState({ selectedTaskIds: ['cancelled'] }))
  expect(host.querySelector('[aria-label="取消全选"]')).toBeNull()
  act(() => {
    host.querySelector<HTMLButtonElement>('[aria-label="全选当前可见"]')?.click()
  })
  expect(useStore.getState().selectedTaskIds).toEqual(['failed'])
})

it('作品页签传入自己的可见列表：全选按它来，不看创作页的筛选', () => {
  useStore.setState({
    tasks: [task('a', { status: 'done' }), task('b', { status: 'done' }), task('c')],
    platformGenerations: [],
    searchQuery: '',
    filterStatus: 'error',
    filterFavorite: false,
    selectedTaskIds: ['a'],
  })
  act(() => root.render(<TaskBulkActions visibleTaskIds={['a', 'b']} placement="page" />))

  expect(host.querySelector('[aria-label="取消全选"]')).toBeNull()
  act(() => {
    host.querySelector<HTMLButtonElement>('[aria-label="全选当前可见"]')?.click()
  })
  expect(useStore.getState().selectedTaskIds.sort()).toEqual(['a', 'b'])
  expect(host.querySelector('[aria-label="取消全选"]')).not.toBeNull()
})

it('展示已选数量、Esc 退出选择，且批量收藏无需弹窗确认直接生效', () => {
  useStore.setState({
    tasks: [task('a', { status: 'done', isFavorite: false }), task('b', { status: 'done' })],
    platformGenerations: [],
    searchQuery: '',
    filterStatus: 'all',
    filterFavorite: false,
    selectedTaskIds: ['a', 'b'],
    confirmDialog: null,
  })
  act(() => root.render(<TaskBulkActions />))

  expect(host.textContent).toContain('已选 2')
  act(() => {
    host.querySelector<HTMLButtonElement>('[aria-label="收藏选中"]')?.click()
  })
  expect(useStore.getState().confirmDialog).toBeNull()
  expect(useStore.getState().selectedTaskIds).toEqual([])

  act(() => useStore.setState({ selectedTaskIds: ['a'] }))
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(useStore.getState().selectedTaskIds).toEqual([])
})

it('可见作品全在生成中时不出现「全选 0 条」', () => {
  useStore.setState({
    tasks: [task('a', { status: 'running' }), task('b', { status: 'running' })],
    platformGenerations: [],
    selectedTaskIds: [],
  })
  act(() => root.render(<TaskBulkActions visibleTaskIds={['a', 'b']} selecting toolbar={host} />))
  expect(host.textContent).not.toContain('全选 0 条')
  expect(host.querySelector('[aria-label="全选当前可见"]')).toBeNull()
})

it('全选不带生成中的作品', () => {
  useStore.setState({
    tasks: [task('a', { status: 'done' }), task('b', { status: 'running' }), task('c')],
    platformGenerations: [],
    selectedTaskIds: [],
  })
  act(() => root.render(<TaskBulkActions visibleTaskIds={['a', 'b', 'c']} selecting />))
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="全选当前可见"]')?.click())
  expect(useStore.getState().selectedTaskIds).toEqual(['a', 'c'])
  expect(host.querySelector('[aria-label="取消全选"]')).not.toBeNull()
})

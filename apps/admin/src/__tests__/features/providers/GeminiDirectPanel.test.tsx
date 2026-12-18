// @vitest-environment jsdom

import type { GeminiDirectAdminView } from '@image-playground/shared'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  invalidateQueries: vi.fn(async () => {}),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  reorder: vi.fn(),
  restore: vi.fn(),
}))

const view: GeminiDirectAdminView = {
  generated_at: 1,
  currency_note: 'estimated',
  days: 7,
  source: 'admin',
  revision: 2,
  fingerprint_mac_source: 'INTERNAL_API_TOKEN',
  writable: true,
  disabled_reason: null,
  keys: [
    {
      id: 'gkey-1',
      ordinal: 1,
      fingerprint: 'abcd1234',
      label: 'abcd1234…6789',
      enabled: true,
      source: 'admin',
      status: 'cooldown',
      disabled_reason: null,
      budget_usd: 200,
      budget_micro_usd: 200_000_000,
      spent_micro_usd: 15_000_000,
      requests: 42,
      succeeded: 40,
      images: 40,
      rate_limited: 2,
      cooldown_until: Date.now() + 30_000,
      last_error: 'HTTP 429',
      last_error_at: Date.now() - 5_000,
    },
  ],
  total_spent_micro_usd: 15_000_000,
  total_budget_micro_usd: 200_000_000,
  remaining_micro_usd: 185_000_000,
  window_requests: 42,
  window_succeeded: 40,
  window_images: 40,
  window_rate_limited: 2,
  window_cost_micro_usd: 15_000_000,
  daily: [
    {
      day: '2026-11-24',
      requests: 42,
      succeeded: 40,
      images: 40,
      rate_limited: 2,
      cost_micro_usd: 15_000_000,
    },
  ],
  by_model: [
    {
      model: 'gemini-nano-banana-2.1',
      requests: 42,
      succeeded: 40,
      images: 40,
      rate_limited: 2,
      cost_micro_usd: 15_000_000,
    },
  ],
}

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: state.invalidateQueries }),
}))
vi.mock('../../../lib/api-client', () => ({ ApiError: class ApiError extends Error {} }))
vi.mock('../../../lib/queries', () => ({
  createGeminiDirectKey: state.create,
  deleteGeminiDirectKey: state.remove,
  geminiDirectQueryKey: ['gemini-direct'],
  reorderGeminiDirectKeys: state.reorder,
  restoreGeminiDirectKey: state.restore,
  updateGeminiDirectKey: state.update,
}))

import { GeminiDirectPanel } from '../../../features/providers/GeminiDirectPanel'

describe('GeminiDirectPanel', () => {
  beforeEach(() => {
    state.invalidateQueries.mockClear()
    state.create.mockReset()
    state.create.mockResolvedValue(view)
    state.update.mockReset()
    state.update.mockResolvedValue(view)
    state.remove.mockReset()
    state.remove.mockResolvedValue(view)
    state.reorder.mockReset()
    state.restore.mockReset()
    state.restore.mockResolvedValue(view)
  })

  it('renders KPIs, daily/model stats, adds a key without leaking secret, and restores cooldown key', async () => {
    const secret = 'AIzaSy-secret-gemini-9999'
    render(<GeminiDirectPanel view={view} />)

    expect(screen.getByText('Nano Banana 2.1')).toBeInTheDocument()
    expect(screen.getAllByText('42 次').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('2 次').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByRole('columnheader', { name: '近 7 天调用 / 429' })).toHaveClass(
      'whitespace-nowrap',
    )
    const callsCell = screen.getByText('429: 2 · 图 40').closest('td')
    expect(callsCell).toHaveClass('whitespace-nowrap')
    expect(callsCell).toHaveClass('min-w-[148px]')

    // Add key
    fireEvent.change(screen.getByLabelText('新 Gemini 密钥'), { target: { value: secret } })
    fireEvent.change(screen.getByLabelText('Gemini 月预算'), { target: { value: '300' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    await waitFor(() =>
      expect(state.create).toHaveBeenCalledWith({ apiKey: secret, budgetUsd: 300 }),
    )
    expect(screen.queryByText(secret)).not.toBeInTheDocument()
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['gemini-direct'] })

    // Restore cooldown key
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))
    await waitFor(() => expect(state.restore).toHaveBeenCalledWith('abcd1234'))
  })

  it('saves a project on creation and clears an existing override without changing its note', async () => {
    const row = { ...view.keys[0]!, project_id: 'old-project', note: '备用' }
    render(<GeminiDirectPanel view={{ ...view, keys: [row] }} />)
    const project = screen.getByLabelText(`密钥 ${row.label} GCP 项目 ID`)
    expect(project).toHaveValue('old-project')
    fireEvent.change(project, { target: { value: '' } })
    fireEvent.keyDown(project, { key: 'Enter' })
    await waitFor(() => expect(state.update).toHaveBeenCalledWith('gkey-1', { projectId: '' }))
    fireEvent.change(screen.getByLabelText('新 Gemini 密钥'), { target: { value: 'test-key' } })
    const input = screen.getByLabelText('新 Gemini 密钥 GCP 项目 ID')
    fireEvent.change(input, { target: { value: ' other-project ' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => expect(input).toHaveValue(''))
    expect(state.create).toHaveBeenCalledWith({
      apiKey: 'test-key',
      budgetUsd: 200,
      projectId: 'other-project',
    })
  })

  it('requires confirmation dialog before deleting an admin key', async () => {
    render(<GeminiDirectPanel view={view} />)
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    expect(screen.getByRole('dialog', { name: '删除 Gemini 直连密钥' })).toBeInTheDocument()
    expect(state.remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(state.remove).toHaveBeenCalledWith('gkey-1'))
  })

  it('displays key_preview and supports creating and updating key note', async () => {
    const viewWithNote: GeminiDirectAdminView = {
      ...view,
      keys: [
        {
          ...view.keys[0]!,
          key_preview: 'AIzaSyAbCdEf…6789',
          note: 'Vertex 主号',
        },
      ],
    }
    state.create.mockResolvedValue(viewWithNote)
    state.update.mockResolvedValue(viewWithNote)
    render(<GeminiDirectPanel view={viewWithNote} />)

    expect(screen.getByText('AIzaSyAbCdEf…6789')).toBeInTheDocument()
    const noteInput = screen.getByLabelText('密钥 AIzaSyAbCdEf…6789 备注')
    expect(noteInput).toHaveValue('Vertex 主号')
    fireEvent.change(noteInput, { target: { value: 'Vertex 备用' } })
    fireEvent.keyDown(noteInput, { key: 'Enter' })
    await waitFor(() =>
      expect(state.update).toHaveBeenCalledWith('gkey-1', { note: 'Vertex 备用' }),
    )

    fireEvent.change(screen.getByLabelText('新 Gemini 密钥'), {
      target: { value: 'AIzaSy-new-key-0000' },
    })
    fireEvent.change(screen.getByLabelText('新 Gemini 密钥备注'), {
      target: { value: 'Vertex 新号' },
    })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() =>
      expect(state.create).toHaveBeenCalledWith({
        apiKey: 'AIzaSy-new-key-0000',
        budgetUsd: 200,
        note: 'Vertex 新号',
      }),
    )
  })
})

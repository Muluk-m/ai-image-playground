// @vitest-environment jsdom

import type { ReachabilityOverview } from '@image-playground/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

const saveMutate = vi.fn()
const runMutate = vi.fn()

vi.mock('@/lib/network-reachability', async () => {
  const actual = await vi.importActual<typeof import('@/lib/network-reachability')>(
    '@/lib/network-reachability',
  )
  return {
    ...actual,
    useReachabilityActions: () => ({
      save: { mutate: saveMutate, isPending: false, isError: false, error: null },
      run: { mutate: runMutate, isPending: false, isError: false, error: null },
    }),
  }
})

const { NetworkReachabilityBoard } = await import('@/features/network/NetworkReachabilityBoard')

const NOW = Date.parse('2026-12-03T02:05:00Z')

const overview: ReachabilityOverview = {
  settings: {
    enabled: true,
    ipv6_addresses: ['2606:4700:3030::6815:1001'],
    ipv6_host: 'api.muvloom.online',
    updated_at: NOW - 3600_000,
    operator_id: 'nain',
  },
  running: false,
  next_scheduled_at: NOW + 86_400_000,
  latest: {
    id: 'check-1',
    trigger: 'schedule',
    status: 'completed',
    started_at: NOW - 30_000,
    finished_at: NOW,
    operator_id: null,
    error: null,
    alert_delivery: 'sent',
    alerts: [
      {
        rule: 'reachability',
        kind: 'firing',
        text: '国内访问异常（每日网络可达性检查）\n· 移动 · api.muvloom.online：0/4 个节点可达',
      },
    ],
    results: [
      {
        target: {
          kind: 'site',
          id: 'api.muvloom.online',
          host: 'api.muvloom.online',
          path: '/health',
        },
        carriers: [
          { carrier: 'telecom', reachable: 4, total: 4, verdict: 'ok', error: null, probes: [] },
          { carrier: 'unicom', reachable: 4, total: 4, verdict: 'ok', error: null, probes: [] },
          {
            carrier: 'mobile',
            reachable: 0,
            total: 4,
            verdict: 'down',
            error: null,
            probes: [
              {
                city: 'Chengdu',
                asn: 9808,
                network: 'China Mobile',
                reachable: false,
                status_code: null,
                address: '2606:4700:3030::6815:1001',
                total_ms: 200,
                error: 'read ECONNRESET',
              },
            ],
          },
        ],
      },
      {
        target: {
          kind: 'ipv6',
          id: '2606:4700:3030::6815:1001',
          host: 'api.muvloom.online',
          path: '/health',
        },
        carriers: [
          { carrier: 'telecom', reachable: 4, total: 4, verdict: 'ok', error: null, probes: [] },
          { carrier: 'unicom', reachable: 4, total: 4, verdict: 'ok', error: null, probes: [] },
          { carrier: 'mobile', reachable: 0, total: 4, verdict: 'down', error: null, probes: [] },
        ],
      },
    ],
  },
  history: [
    {
      id: 'check-1',
      trigger: 'schedule',
      status: 'completed',
      started_at: NOW - 30_000,
      finished_at: NOW,
      operator_id: null,
      error: null,
      alert_delivery: 'sent',
      alerts: [{ rule: 'reachability', kind: 'firing', text: '国内访问异常' }],
      results: [
        {
          target: {
            kind: 'site',
            id: 'api.muvloom.online',
            host: 'api.muvloom.online',
            path: '/health',
          },
          carriers: [
            { carrier: 'telecom', reachable: 4, total: 4, verdict: 'ok', error: null, probes: [] },
            { carrier: 'unicom', reachable: 4, total: 4, verdict: 'ok', error: null, probes: [] },
            { carrier: 'mobile', reachable: 0, total: 4, verdict: 'down', error: null, probes: [] },
          ],
        },
      ],
    },
  ],
}

function renderBoard(data: ReachabilityOverview) {
  const client = new QueryClient()
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <NetworkReachabilityBoard overview={data} />
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

describe('NetworkReachabilityBoard', () => {
  beforeEach(() => {
    saveMutate.mockReset()
    runMutate.mockReset()
  })

  it('renders latest carrier matrix, failed probes, alerts, and submits parsed settings', () => {
    renderBoard(overview)

    expect(screen.getByText('最新结果')).toBeTruthy()
    expect(screen.getAllByText('api.muvloom.online').length).toBeGreaterThan(0)
    expect(screen.getAllByText('2606:4700:3030::6815:1001').length).toBeGreaterThan(0)
    expect(screen.getByText('未通过的节点')).toBeTruthy()
    expect(screen.getByText('read ECONNRESET')).toBeTruthy()
    expect(screen.getByText('这次发出的告警')).toBeTruthy()
    expect(screen.getByText('历史')).toBeTruthy()

    const textarea = screen.getByLabelText('观察的 IPv6 地址')
    fireEvent.change(textarea, {
      target: { value: '2606:4700:3030::6815:1001\n2606:4700:3030::6815:2001' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    expect(saveMutate).toHaveBeenCalledWith({
      enabled: true,
      ipv6_addresses: ['2606:4700:3030::6815:1001', '2606:4700:3030::6815:2001'],
      ipv6_host: 'api.muvloom.online',
    })
  })

  it('shows empty state when no checks exist yet', () => {
    renderBoard({ ...overview, latest: null, history: [] })
    expect(screen.getByText('还没有检查记录')).toBeTruthy()
  })

  it('labels a completed history check with empty results as 未测到 rather than 全部可达', () => {
    renderBoard({
      ...overview,
      history: [
        {
          id: 'empty-check',
          trigger: 'manual',
          status: 'completed',
          started_at: NOW,
          finished_at: NOW,
          operator_id: 'nain',
          error: null,
          alert_delivery: 'none',
          alerts: [],
          results: [],
        },
      ],
    })
    expect(screen.getByText('未测到')).toBeTruthy()
    expect(screen.queryByText('全部可达')).toBeNull()
  })
})

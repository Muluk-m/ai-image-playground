import type { AccountSnapshot, UserSummaryResponse } from '@image-playground/shared'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SummaryValue } from '../../../components/UserTable'
import { AccountFacts } from '../../../features/billing/account-facts'
import { buildUserSummary } from '../../../features/billing/summaries'

type SummaryRow = UserSummaryResponse['summaries'][number]

function baseRow(overrides: Partial<SummaryRow> = {}): SummaryRow {
  return {
    user_id: 'user-1',
    subscription_balance: 0,
    recharge_balance: 0,
    subscription_expires_at: null,
    subscription: null,
    registration_source: 'direct_or_unknown',
    inviter: null,
    ...overrides,
  }
}

describe('buildUserSummary', () => {
  const now = Date.UTC(2026, 11, 3)

  it('renders enabled unmetered accounts without zero-credit warning or tier badge', () => {
    const summary = buildUserSummary(
      baseRow({ unmetered: true, access_state: null }),
      ['basic', 'standard'],
      now,
    )
    expect(summary).toMatchObject({
      primary: '免计费',
      secondary: '',
      tone: 'default',
      registrationSource: 'direct_or_unknown',
      inviter: null,
    })
    expect(summary.badge).toBeUndefined()
    expect(summary.accent).toBeUndefined()
  })

  it('flags revoked enterprise unmetered accounts with a warning', () => {
    const summary = buildUserSummary(
      baseRow({ unmetered: false, access_state: 'access_denied' }),
      ['basic', 'standard'],
      now,
    )
    expect(summary).toMatchObject({
      primary: '免计费已停用',
      secondary: '',
      tone: 'warning',
    })
    expect(summary.badge).toBeUndefined()
  })

  it('keeps metered zero-credit users in warning state with plan label', () => {
    const summary = buildUserSummary(
      baseRow({ unmetered: false, access_state: null }),
      ['basic', 'standard'],
      now,
    )
    expect(summary).toMatchObject({
      primary: '0 积分',
      secondary: '无生效套餐',
      tone: 'warning',
    })
    expect(summary.badge).toBeDefined()
  })

  it('formats active paid subscribers normally', () => {
    const summary = buildUserSummary(
      baseRow({
        subscription_balance: 1000,
        recharge_balance: 2000,
        subscription: {
          plan_id: 'standard',
          plan_name: '标准',
          ends_at: now + 30 * 86_400_000,
          status: 'active',
        },
        unmetered: false,
        access_state: null,
      }),
      ['basic', 'standard'],
      now,
    )
    expect(summary.primary).toBe('3,000 积分')
    expect(summary.secondary).toContain('标准 · 至')
    expect(summary.tone).toBe('default')
    expect(summary.badge).toBeDefined()
  })
})

describe('AccountFacts', () => {
  const baseSnapshot: AccountSnapshot = {
    account: null,
    subscription: null,
    ledger: [],
    model_prices: [],
    access_state: null,
    unmetered: null,
  }

  it('renders unmetered billing facts instead of unprovisioned plan placeholders', () => {
    const html = renderToStaticMarkup(
      <AccountFacts
        data={{
          ...baseSnapshot,
          unmetered: {
            user_id: 'u-feishu',
            daily_quota: 20,
            guaranteed_concurrency: 2,
            idle_concurrency: 0,
            enabled: true,
            updated_at: 1,
          },
        }}
        plans={[]}
      />,
    )
    expect(html).toContain('计费方式')
    expect(html).toContain('免计费')
    expect(html).toContain('保证并发')
    expect(html).not.toContain('未开通（未计费）')
    expect(html).not.toContain('无生效套餐')
  })

  it('renders disabled unmetered status with warning styling', () => {
    const html = renderToStaticMarkup(
      <AccountFacts
        data={{
          ...baseSnapshot,
          access_state: 'access_denied',
        }}
        plans={[]}
      />,
    )
    expect(html).toContain('免计费已停用')
    expect(html).toContain('text-warning')
    expect(html).not.toContain('未开通（未计费）')
  })

  it('keeps the fallback facts when an account is neither provisioned nor unmetered', () => {
    const html = renderToStaticMarkup(<AccountFacts data={baseSnapshot} plans={[]} />)
    expect(html).toContain('未开通（未计费）')
    expect(html).toContain('无生效套餐')
  })
})

describe('SummaryValue', () => {
  it('shows loading placeholders while summary is pending', () => {
    const html = renderToStaticMarkup(<SummaryValue summary={undefined} />)
    expect(html).toContain('…')
    expect(html).toContain('读取中')
  })

  it('omits the secondary row for unmetered accounts with an empty secondary label', () => {
    const html = renderToStaticMarkup(
      <SummaryValue summary={{ primary: '免计费', secondary: '', tone: 'default' }} />,
    )
    expect(html).toContain('免计费')
    expect(html).not.toContain('读取中')
    expect(html).not.toContain('text-warning')
    expect(html).not.toContain('mt-0.5')
  })

  it('renders warning tone for disabled unmetered accounts without a secondary row', () => {
    const html = renderToStaticMarkup(
      <SummaryValue summary={{ primary: '免计费已停用', secondary: '', tone: 'warning' }} />,
    )
    expect(html).toContain('免计费已停用')
    expect(html).toContain('text-warning')
    expect(html).not.toContain('mt-0.5')
  })
})

import { afterEach, expect, it } from 'bun:test'
import type { PurchaseOrder } from '@image-playground/shared'

process.env.PORT = '0'
process.env.DATABASE_URL = 'postgres://unused/unused'
process.env.UPSTREAM_BASE_URL = 'http://gateway.test'
process.env.UPSTREAM_API_KEY = 'fixture-key'
process.env.OPERATOR_CONFIG_FILE = ''
process.env.LOG_LEVEL = 'silent'

const analytics = await import('../../../lib/analytics')
const { captureOrderCreated, captureOrderPaid, captureOrderPaymentClaimed } = await import(
  '../../../modules/billing/order-analytics'
)
const { config } = await import('../../../config')
const operator = config.operator

const ENV = {
  POSTHOG_PROJECT_API_KEY: 'phc_testProjectKey0123456789abcdefABCDEF',
  POSTHOG_ENVIRONMENT: 'prod',
}

function order(overrides: Partial<PurchaseOrder> = {}): PurchaseOrder {
  return {
    kind: 'subscription',
    id: 'order-1',
    code: 'C1',
    user_id: 'user-1',
    plan_id: 'pro',
    plan_name: 'Pro',
    period_months: 1,
    amount_cents: 2900,
    status: 'pending',
    created_at: 1_700_000_000_000,
    expires_at: 1_700_000_900_000,
    claimed_at: null,
    completed_at: null,
    ends_at: null,
    review_note: '',
    payment_code: { id: 'p', channel: 'wechat', account: 'acct', url: 'https://pay.example/qr' },
    payment_history: [],
    payment_available: true,
    contact_qr_url: '',
    contact_wechat: '',
    notification_status: 'none',
    ...overrides,
  }
}

function enable() {
  analytics._resetAnalyticsForTesting({ env: ENV, fetch: async () => new Response('{}') })
  config.operator = {
    ...operator,
    capabilities: { ...operator.capabilities, 'analytics:product': true },
  }
}

afterEach(() => {
  config.operator = operator
  analytics._resetAnalyticsForTesting()
})

it('reports the payment funnel only when the order really advanced, without payment details', () => {
  enable()
  captureOrderCreated(order())
  captureOrderPaymentClaimed(order({ status: 'pending' }))
  captureOrderPaymentClaimed(order({ status: 'review', claimed_at: 1_700_000_100_000 }))
  captureOrderPaid(order({ status: 'rejected' }))
  captureOrderPaid(order({ status: 'completed', completed_at: 1_700_000_200_000 }))

  const events = analytics._pendingAnalyticsEventsForTesting()
  expect(events.map((event) => event.event)).toEqual([
    'order_created',
    'order_payment_claimed',
    'order_paid',
  ])
  const paid = events[2]!
  expect(paid.properties.amount_cents).toBe(2900)
  expect(paid.properties.$set).toEqual({
    is_paying: true,
    last_paid_at: new Date(1_700_000_200_000).toISOString(),
  })
  expect(JSON.stringify(events)).not.toContain('pay.example')
  expect(JSON.stringify(events)).not.toContain('acct')
})

it('never throws into the order route, even on malformed order data', () => {
  enable()
  expect(() =>
    captureOrderPaid(order({ status: 'completed', completed_at: Number.NaN })),
  ).not.toThrow()
  expect(() => captureOrderCreated(null as unknown as PurchaseOrder)).not.toThrow()
})

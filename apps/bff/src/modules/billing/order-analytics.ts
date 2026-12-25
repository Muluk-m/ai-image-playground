import type { PurchaseOrder } from '@image-playground/shared'
import { captureServerEvent } from '../../lib/analytics'
import { log } from '../../lib/logger'

/** 订单状态已经提交，上报的任何异常都不能让接口返回 500 进而诱发重复申报或核款。 */
function safely(event: string, run: () => void): void {
  try {
    run()
  } catch (error) {
    log.warn({ err: error, event }, 'order analytics capture failed')
  }
}

/**
 * 订单的产品分析事件（付费漏斗）。只报订单种类、套餐、金额和订单 id，不报收款账户、
 * 流水号或付款备注。只在订单状态真的推进之后调用，不改任何结算逻辑。
 */
function orderProperties(order: PurchaseOrder) {
  return {
    order_id: order.id,
    order_kind: order.kind ?? 'subscription',
    plan_id: order.plan_id,
    period_months: order.period_months,
    amount_cents: order.amount_cents,
    recharge_credits: order.recharge_credits ?? null,
  }
}

export function captureOrderCreated(order: PurchaseOrder): void {
  safely('order_created', () => {
    captureServerEvent({
      event: 'order_created',
      distinctId: order.user_id,
      timestamp: order.created_at,
      dedupeKey: order.id,
      properties: orderProperties(order),
    })
  })
}

export function captureOrderPaymentClaimed(order: PurchaseOrder): void {
  safely('order_payment_claimed', () => {
    if (order.status !== 'review' || !order.claimed_at) return
    captureServerEvent({
      event: 'order_payment_claimed',
      distinctId: order.user_id,
      timestamp: order.claimed_at,
      dedupeKey: order.id,
      properties: orderProperties(order),
    })
  })
}

export function captureOrderPaid(order: PurchaseOrder): void {
  safely('order_paid', () => {
    if (order.status !== 'completed') return
    const paidAt = order.completed_at ?? Date.now()
    captureServerEvent({
      event: 'order_paid',
      distinctId: order.user_id,
      timestamp: paidAt,
      dedupeKey: order.id,
      properties: {
        ...orderProperties(order),
        subscription_action: order.subscription_action ?? null,
      },
      // Multiple workers may send payments out of order. Use max(order_paid.timestamp) for recency.
      set: { is_paying: true },
      setOnce: { first_paid_at: new Date(paidAt).toISOString() },
    })
  })
}

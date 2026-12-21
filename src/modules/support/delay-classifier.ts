import type { OrderEventRecord, OrderRecord } from '../orders/types.js';

export type DelayReason =
  | 'PAYMENT_DELAY'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_ACCEPT_TIMEOUT'
  | 'SLOW_DELIVERY'
  | 'ON_TIME';

export interface DelayClassification {
  order_id: string;
  reason: DelayReason;
  evidence: Record<string, unknown>;
}

const MINUTE_MS = 60_000;

export const DELAY_THRESHOLDS = {
  paymentDelayMs: 3 * MINUTE_MS,
  restaurantPrepDelayMs: 15 * MINUTE_MS,
  noRiderAvailableMs: 5 * MINUTE_MS,
  slowDeliveryMs: 25 * MINUTE_MS,
} as const;

/**
 * Deterministic rule-based delay classifier derived strictly from order_events & timestamps.
 * The LLM is NEVER allowed to pick or override this label.
 */
export function classifyDelay(
  order: Pick<
    OrderRecord,
    | 'id'
    | 'status'
    | 'payment_status'
    | 'rider_id'
    | 'created_at'
    | 'accepted_at'
    | 'ready_at'
    | 'picked_up_at'
    | 'delivered_at'
  >,
  events: readonly Pick<OrderEventRecord, 'type' | 'at' | 'metadata'>[],
  now: Date = new Date(),
): DelayClassification {
  const nowMs = now.getTime();

  // 1. Payment delay: stuck unpaid > 3m OR paid > 3m after creation.
  const paymentSucceededEvent = events.find((e) => e.type === 'PAYMENT_SUCCEEDED');
  if (order.payment_status !== 'PAID' && order.status === 'PLACED') {
    const waitMs = nowMs - order.created_at.getTime();
    if (waitMs > DELAY_THRESHOLDS.paymentDelayMs) {
      return {
        order_id: order.id,
        reason: 'PAYMENT_DELAY',
        evidence: { unpaid_minutes: Math.round((waitMs / MINUTE_MS) * 10) / 10 },
      };
    }
  } else if (paymentSucceededEvent) {
    const payLatencyMs = paymentSucceededEvent.at.getTime() - order.created_at.getTime();
    if (payLatencyMs > DELAY_THRESHOLDS.paymentDelayMs) {
      return {
        order_id: order.id,
        reason: 'PAYMENT_DELAY',
        evidence: { payment_latency_minutes: Math.round((payLatencyMs / MINUTE_MS) * 10) / 10 },
      };
    }
  }

  // 2. Rider accept timeout: any OFFER_EXPIRED event in timeline.
  const expiredOffers = events.filter((e) => e.type === 'OFFER_EXPIRED');
  if (expiredOffers.length > 0) {
    return {
      order_id: order.id,
      reason: 'RIDER_ACCEPT_TIMEOUT',
      evidence: { expired_offer_count: expiredOffers.length },
    };
  }

  // 3. No rider available: READY with no rider assigned for > 5m.
  if (order.status === 'READY' && order.rider_id === null && order.ready_at) {
    const waitMs = nowMs - order.ready_at.getTime();
    if (waitMs > DELAY_THRESHOLDS.noRiderAvailableMs) {
      return {
        order_id: order.id,
        reason: 'NO_RIDER_AVAILABLE',
        evidence: { unassigned_minutes: Math.round((waitMs / MINUTE_MS) * 10) / 10 },
      };
    }
  }

  // 4. Restaurant prep delay: ACCEPTED -> READY > 15m (or stuck ACCEPTED > 15m).
  if (order.accepted_at) {
    const prepEndMs = order.ready_at ? order.ready_at.getTime() : order.status === 'ACCEPTED' ? nowMs : null;
    if (prepEndMs !== null) {
      const prepMs = prepEndMs - order.accepted_at.getTime();
      if (prepMs > DELAY_THRESHOLDS.restaurantPrepDelayMs) {
        return {
          order_id: order.id,
          reason: 'RESTAURANT_PREP_DELAY',
          evidence: { prep_minutes: Math.round((prepMs / MINUTE_MS) * 10) / 10 },
        };
      }
    }
  }

  // 5. Slow delivery: PICKED_UP -> DELIVERED > 25m (or stuck PICKED_UP > 25m).
  if (order.picked_up_at) {
    const deliveryEndMs = order.delivered_at
      ? order.delivered_at.getTime()
      : order.status === 'PICKED_UP'
        ? nowMs
        : null;
    if (deliveryEndMs !== null) {
      const deliveryMs = deliveryEndMs - order.picked_up_at.getTime();
      if (deliveryMs > DELAY_THRESHOLDS.slowDeliveryMs) {
        return {
          order_id: order.id,
          reason: 'SLOW_DELIVERY',
          evidence: { delivery_minutes: Math.round((deliveryMs / MINUTE_MS) * 10) / 10 },
        };
      }
    }
  }

  return {
    order_id: order.id,
    reason: 'ON_TIME',
    evidence: { status: order.status },
  };
}

import { parseMoney, withTransaction, type DbPool } from '../common/db.js';
import type { OrderStatus } from '../orders/types.js';
import type { PaymentWebhookEvent } from './schemas.js';

export type ProcessPaymentOutcome =
  | { kind: 'duplicate' }
  | { kind: 'order_not_found' }
  | { kind: 'amount_mismatch'; expected: number; received: number }
  | { kind: 'succeeded'; orderId: string; status: OrderStatus };

export interface PaymentsRepository {
  processPaymentSucceeded(event: PaymentWebhookEvent): Promise<ProcessPaymentOutcome>;
}

function amountsEqual(a: number, b: number): boolean {
  return Math.round(a * 100) === Math.round(b * 100);
}

export class PgPaymentsRepository implements PaymentsRepository {
  constructor(private readonly pool: DbPool) {}

  /**
   * Insert-first webhook deduplication:
   * 1. INSERT INTO processed_events ... ON CONFLICT (event_id) DO NOTHING.
   * 2. If 0 rows inserted, return duplicate immediately with zero side effects.
   * 3. Lock the target order row FOR UPDATE and validate exact numeric amount.
   * 4. On mismatch, record REJECTED_AMOUNT_MISMATCH + PAYMENT_REJECTED and COMMIT so it stays audited.
   * 5. On match, mark payment PAID and auto-transition PLACED -> ACCEPTED atomically.
   */
  async processPaymentSucceeded(event: PaymentWebhookEvent): Promise<ProcessPaymentOutcome> {
    return withTransaction(this.pool, async (client) => {
      const insertEventRes = await client.query<{ event_id: string }>(
        `INSERT INTO processed_events (event_id, event_type, status, order_id)
         VALUES ($1, $2, 'PROCESSED', $3)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [event.id, event.type, event.data.order_id],
      );

      if (insertEventRes.rows.length === 0) {
        return { kind: 'duplicate' };
      }

      const orderRes = await client.query<{
        id: string;
        status: OrderStatus;
        total: string | number;
      }>(
        `SELECT id, status, total
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [event.data.order_id],
      );

      const order = orderRes.rows[0];
      if (!order) {
        await client.query(
          `UPDATE processed_events
           SET status = 'IGNORED',
               order_id = NULL,
               details = $2::jsonb
           WHERE event_id = $1`,
          [event.id, JSON.stringify({ reason: 'order_not_found', requested_order_id: event.data.order_id })],
        );
        return { kind: 'order_not_found' };
      }

      const expectedTotal = parseMoney(order.total);
      const receivedAmount = parseMoney(event.data.amount);

      if (!amountsEqual(expectedTotal, receivedAmount)) {
        await client.query(
          `UPDATE processed_events
           SET status = 'REJECTED_AMOUNT_MISMATCH',
               details = $2::jsonb
           WHERE event_id = $1`,
          [
            event.id,
            JSON.stringify({ expected: expectedTotal, received: receivedAmount }),
          ],
        );

        await client.query(
          `INSERT INTO payments (order_id, amount, status, provider_event_id)
           VALUES ($1, $2, 'AMOUNT_MISMATCH', $3)
           ON CONFLICT (order_id) DO UPDATE
           SET status = 'AMOUNT_MISMATCH',
               provider_event_id = EXCLUDED.provider_event_id,
               updated_at = now()`,
          [order.id, receivedAmount.toFixed(2), event.id],
        );

        await client.query(
          `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, metadata)
           VALUES ($1, 'PAYMENT_REJECTED', $2, $2, 'webhook', 'system', $3::jsonb)`,
          [
            order.id,
            order.status,
            JSON.stringify({
              event_id: event.id,
              expected: expectedTotal,
              received: receivedAmount,
            }),
          ],
        );

        return {
          kind: 'amount_mismatch',
          expected: expectedTotal,
          received: receivedAmount,
        };
      }

      await client.query(
        `INSERT INTO payments (order_id, amount, status, provider_event_id, paid_at)
         VALUES ($1, $2, 'PAID', $3, now())
         ON CONFLICT (order_id) DO UPDATE
         SET amount = EXCLUDED.amount,
             status = 'PAID',
             provider_event_id = EXCLUDED.provider_event_id,
             paid_at = now(),
             updated_at = now()`,
        [order.id, receivedAmount.toFixed(2), event.id],
      );

      let nextStatus: OrderStatus = order.status;
      if (order.status === 'PLACED') {
        const updatedRes = await client.query<{ status: OrderStatus }>(
          `UPDATE orders
           SET payment_status = 'PAID',
               status = 'ACCEPTED',
               accepted_at = now(),
               updated_at = now()
           WHERE id = $1 AND status = 'PLACED'
           RETURNING status`,
          [order.id],
        );
        nextStatus = updatedRes.rows[0]?.status ?? order.status;
      } else {
        await client.query(
          `UPDATE orders
           SET payment_status = 'PAID',
               updated_at = now()
           WHERE id = $1`,
          [order.id],
        );
      }

      await client.query(
        `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, 'PAYMENT_SUCCEEDED', $2, $2, 'webhook', 'system', $3::jsonb)`,
        [order.id, order.status, JSON.stringify({ event_id: event.id, amount: receivedAmount })],
      );

      if (order.status === 'PLACED' && nextStatus === 'ACCEPTED') {
        await client.query(
          `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, metadata)
           VALUES ($1, 'STATUS_CHANGED', 'PLACED', 'ACCEPTED', 'webhook', 'system', $2::jsonb)`,
          [order.id, JSON.stringify({ event_id: event.id, reason: 'payment_succeeded' })],
        );
      }

      return { kind: 'succeeded', orderId: order.id, status: nextStatus };
    });
  }
}

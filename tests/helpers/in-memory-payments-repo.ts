import type {
  PaymentsRepository,
  ProcessPaymentOutcome,
} from '../../src/modules/payments/repository.js';
import type { PaymentWebhookEvent } from '../../src/modules/payments/schemas.js';
import type { InMemoryOrdersRepository } from './in-memory-orders-repo.js';

export interface ProcessedEventRecord {
  event_id: string;
  event_type: string;
  status: 'PROCESSED' | 'REJECTED_AMOUNT_MISMATCH' | 'IGNORED';
  order_id: string | null;
}

export class InMemoryPaymentsRepository implements PaymentsRepository {
  public readonly processedEvents = new Map<string, ProcessedEventRecord>();

  constructor(private readonly ordersRepo: InMemoryOrdersRepository) {}

  async processPaymentSucceeded(event: PaymentWebhookEvent): Promise<ProcessPaymentOutcome> {
    if (this.processedEvents.has(event.id)) {
      return { kind: 'duplicate' };
    }

    const order = this.ordersRepo.orders.get(event.data.order_id);
    if (!order) {
      this.processedEvents.set(event.id, {
        event_id: event.id,
        event_type: event.type,
        status: 'IGNORED',
        order_id: null,
      });
      return { kind: 'order_not_found' };
    }

    if (Math.round(order.total * 100) !== Math.round(event.data.amount * 100)) {
      this.processedEvents.set(event.id, {
        event_id: event.id,
        event_type: event.type,
        status: 'REJECTED_AMOUNT_MISMATCH',
        order_id: order.id,
      });
      this.ordersRepo.events.push({
        id: String(this.ordersRepo.events.length + 1),
        order_id: order.id,
        type: 'PAYMENT_REJECTED',
        from_status: order.status,
        to_status: order.status,
        actor_id: 'webhook',
        actor_role: 'system',
        metadata: {
          event_id: event.id,
          expected: order.total,
          received: event.data.amount,
        },
        at: new Date(),
      });
      return {
        kind: 'amount_mismatch',
        expected: order.total,
        received: event.data.amount,
      };
    }

    this.processedEvents.set(event.id, {
      event_id: event.id,
      event_type: event.type,
      status: 'PROCESSED',
      order_id: order.id,
    });

    const now = new Date();
    const prevStatus = order.status;
    order.payment_status = 'PAID';
    if (order.status === 'PLACED') {
      order.status = 'ACCEPTED';
      order.accepted_at = now;
    }
    order.updated_at = now;

    this.ordersRepo.events.push({
      id: String(this.ordersRepo.events.length + 1),
      order_id: order.id,
      type: 'PAYMENT_SUCCEEDED',
      from_status: prevStatus,
      to_status: prevStatus,
      actor_id: 'webhook',
      actor_role: 'system',
      metadata: { event_id: event.id, amount: event.data.amount },
      at: now,
    });

    if (prevStatus === 'PLACED' && order.status === 'ACCEPTED') {
      this.ordersRepo.events.push({
        id: String(this.ordersRepo.events.length + 1),
        order_id: order.id,
        type: 'STATUS_CHANGED',
        from_status: 'PLACED',
        to_status: 'ACCEPTED',
        actor_id: 'webhook',
        actor_role: 'system',
        metadata: { event_id: event.id, reason: 'payment_succeeded' },
        at: now,
      });
    }

    return { kind: 'succeeded', orderId: order.id, status: order.status };
  }
}

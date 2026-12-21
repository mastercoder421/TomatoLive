import crypto from 'node:crypto';
import type {
  ConditionalStatusUpdateInput,
  CreateOrderIdempotentInput,
  CreateOrderIdempotentResult,
  MenuItemRecord,
  OrdersRepository,
} from '../../src/modules/orders/repository.js';
import type { OrderEventRecord, OrderRecord } from '../../src/modules/orders/types.js';

export class InMemoryOrdersRepository implements OrdersRepository {
  public readonly restaurants = new Set<string>();
  public readonly menuItems = new Map<string, MenuItemRecord>();
  public readonly orders = new Map<string, OrderRecord>();
  public readonly idempotencyIndex = new Map<string, string>();
  public readonly events: OrderEventRecord[] = [];
  private nextEventId = 1;

  seedRestaurant(id: string): void {
    this.restaurants.add(id);
  }

  seedMenuItem(item: MenuItemRecord): void {
    this.menuItems.set(item.id, item);
  }

  assignRider(orderId: string, riderId: string): void {
    const order = this.orders.get(orderId);
    if (order) {
      order.rider_id = riderId;
    }
  }

  markPaid(orderId: string): void {
    const order = this.orders.get(orderId);
    if (order) {
      order.payment_status = 'PAID';
    }
  }

  async findMenuItemsByIds(restaurantId: string, ids: string[]): Promise<MenuItemRecord[]> {
    return ids
      .map((id) => this.menuItems.get(id))
      .filter((item): item is MenuItemRecord => Boolean(item && item.restaurant_id === restaurantId && item.active));
  }

  async restaurantExists(restaurantId: string): Promise<boolean> {
    return this.restaurants.has(restaurantId);
  }

  async createOrderIdempotent(
    input: CreateOrderIdempotentInput,
  ): Promise<CreateOrderIdempotentResult> {
    const key = `${input.customerId}::${input.idempotencyKey}`;
    const existingId = this.idempotencyIndex.get(key);
    if (existingId) {
      const existing = this.orders.get(existingId)!;
      return { order: structuredClone(existing), created: false };
    }

    // Yield once to simulate DB round-trip latency and expose check-then-insert races if any existed.
    const now = new Date();
    const id = crypto.randomUUID();
    const order: OrderRecord = {
      id,
      customer_id: input.customerId,
      restaurant_id: input.restaurantId,
      rider_id: null,
      status: 'PLACED',
      payment_status: 'PENDING',
      total: input.total,
      items: structuredClone(input.items),
      delivery_location: { ...input.deliveryLocation },
      idempotency_key: input.idempotencyKey,
      request_hash: input.requestHash,
      created_at: now,
      updated_at: now,
      accepted_at: null,
      ready_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
    };

    // Synchronous set after no await mirrors Postgres UNIQUE constraint atomicity.
    this.idempotencyIndex.set(key, id);
    this.orders.set(id, order);
    this.events.push({
      id: String(this.nextEventId++),
      order_id: id,
      type: 'ORDER_CREATED',
      from_status: null,
      to_status: 'PLACED',
      actor_id: input.customerId,
      actor_role: 'customer',
      metadata: { total: input.total },
      at: now,
    });
    return { order: structuredClone(order), created: true };
  }

  async findById(orderId: string): Promise<OrderRecord | null> {
    const order = this.orders.get(orderId);
    return order ? structuredClone(order) : null;
  }

  async transitionStatusConditional(
    input: ConditionalStatusUpdateInput,
  ): Promise<OrderRecord | null> {
    const order = this.orders.get(input.orderId);
    if (!order || order.status !== input.expectedStatus) {
      return null;
    }

    const now = new Date();
    order.status = input.nextStatus;
    order.updated_at = now;
    if (input.nextStatus === 'ACCEPTED') order.accepted_at = now;
    if (input.nextStatus === 'READY') order.ready_at = now;
    if (input.nextStatus === 'PICKED_UP') order.picked_up_at = now;
    if (input.nextStatus === 'DELIVERED') order.delivered_at = now;
    if (input.nextStatus === 'CANCELLED') order.cancelled_at = now;

    this.events.push({
      id: String(this.nextEventId++),
      order_id: order.id,
      type: 'STATUS_CHANGED',
      from_status: input.expectedStatus,
      to_status: input.nextStatus,
      actor_id: input.actorId,
      actor_role: input.actorRole,
      metadata: input.metadata ?? {},
      at: now,
    });

    return structuredClone(order);
  }
}

import { parseMoney, withTransaction, type DbPool, type Queryable } from '../common/db.js';
import { AppError } from '../common/errors.js';
import { getStatusTimestampColumn } from './transitions.js';
import type {
  LatLng,
  OrderActorRole,
  OrderItem,
  OrderRecord,
  OrderStatus,
  PaymentStatus,
} from './types.js';

export interface MenuItemRecord {
  id: string;
  restaurant_id: string;
  name: string;
  price: number;
  active: boolean;
}

export interface CreateOrderIdempotentInput {
  customerId: string;
  restaurantId: string;
  items: OrderItem[];
  total: number;
  deliveryLocation: LatLng;
  idempotencyKey: string;
  requestHash: string;
}

export interface CreateOrderIdempotentResult {
  order: OrderRecord;
  created: boolean;
}

export interface ConditionalStatusUpdateInput {
  orderId: string;
  expectedStatus: OrderStatus;
  nextStatus: OrderStatus;
  actorId: string;
  actorRole: OrderActorRole;
  metadata?: Record<string, unknown>;
}

export interface OrdersRepository {
  findMenuItemsByIds(restaurantId: string, ids: string[]): Promise<MenuItemRecord[]>;
  restaurantExists(restaurantId: string): Promise<boolean>;
  createOrderIdempotent(input: CreateOrderIdempotentInput): Promise<CreateOrderIdempotentResult>;
  findById(orderId: string): Promise<OrderRecord | null>;
  transitionStatusConditional(input: ConditionalStatusUpdateInput): Promise<OrderRecord | null>;
}

interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: string | number;
  items: OrderItem[];
  delivery_lat: number;
  delivery_lng: number;
  idempotency_key: string;
  request_hash: string;
  created_at: Date;
  updated_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
}

const ORDER_SELECT_COLUMNS = `
  id,
  customer_id,
  restaurant_id,
  rider_id,
  status,
  payment_status,
  total,
  items,
  ST_Y(delivery_location::geometry) AS delivery_lat,
  ST_X(delivery_location::geometry) AS delivery_lng,
  idempotency_key,
  request_hash,
  created_at,
  updated_at,
  accepted_at,
  ready_at,
  picked_up_at,
  delivered_at,
  cancelled_at
`;

function mapOrderRow(row: OrderRow): OrderRecord {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: parseMoney(row.total),
    items: row.items,
    delivery_location: {
      lat: Number(row.delivery_lat),
      lng: Number(row.delivery_lng),
    },
    idempotency_key: row.idempotency_key,
    request_hash: row.request_hash,
    created_at: row.created_at,
    updated_at: row.updated_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
  };
}

export class PgOrdersRepository implements OrdersRepository {
  constructor(private readonly pool: DbPool) {}

  async findMenuItemsByIds(restaurantId: string, ids: string[]): Promise<MenuItemRecord[]> {
    if (ids.length === 0) return [];
    const res = await this.pool.query<{
      id: string;
      restaurant_id: string;
      name: string;
      price: string | number;
      active: boolean;
    }>(
      `SELECT id, restaurant_id, name, price, active
       FROM menu_items
       WHERE restaurant_id = $1 AND id = ANY($2::uuid[]) AND active = true`,
      [restaurantId, ids],
    );
    return res.rows.map((r) => ({
      id: r.id,
      restaurant_id: r.restaurant_id,
      name: r.name,
      price: parseMoney(r.price),
      active: r.active,
    }));
  }

  async restaurantExists(restaurantId: string): Promise<boolean> {
    const res = await this.pool.query<{ id: string }>(
      'SELECT id FROM restaurants WHERE id = $1 LIMIT 1',
      [restaurantId],
    );
    return res.rows.length > 0;
  }

  /**
   * Race-free idempotent insert using UNIQUE(customer_id, idempotency_key).
   * Under READ COMMITTED, concurrent callers wait on the unique index, then the losers
   * hit DO NOTHING and immediately read the winner's committed row.
   */
  async createOrderIdempotent(
    input: CreateOrderIdempotentInput,
  ): Promise<CreateOrderIdempotentResult> {
    return withTransaction(this.pool, async (client) => {
      const insertRes = await client.query<OrderRow>(
        `INSERT INTO orders (
           customer_id, restaurant_id, status, payment_status, total, items,
           delivery_location, idempotency_key, request_hash
         )
         VALUES (
           $1, $2, 'PLACED', 'PENDING', $3, $4::jsonb,
           ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography, $7, $8
         )
         ON CONFLICT (customer_id, idempotency_key) DO NOTHING
         RETURNING ${ORDER_SELECT_COLUMNS}`,
        [
          input.customerId,
          input.restaurantId,
          input.total.toFixed(2),
          JSON.stringify(input.items),
          input.deliveryLocation.lng,
          input.deliveryLocation.lat,
          input.idempotencyKey,
          input.requestHash,
        ],
      );

      const inserted = insertRes.rows[0];
      if (inserted) {
        await client.query(
          `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, metadata)
           VALUES ($1, 'ORDER_CREATED', NULL, 'PLACED', $2, 'customer', $3::jsonb)`,
          [inserted.id, input.customerId, JSON.stringify({ total: parseMoney(inserted.total) })],
        );
        await client.query(
          `INSERT INTO payments (order_id, amount, status)
           VALUES ($1, $2, 'PENDING')`,
          [inserted.id, input.total.toFixed(2)],
        );
        return { order: mapOrderRow(inserted), created: true };
      }

      const existing = await this.selectByIdempotencyKey(
        client,
        input.customerId,
        input.idempotencyKey,
      );
      if (!existing) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Order conflict occurred but existing row not found');
      }
      return { order: existing, created: false };
    });
  }

  private async selectByIdempotencyKey(
    db: Queryable,
    customerId: string,
    idempotencyKey: string,
  ): Promise<OrderRecord | null> {
    const res = await db.query<OrderRow>(
      `SELECT ${ORDER_SELECT_COLUMNS}
       FROM orders
       WHERE customer_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [customerId, idempotencyKey],
    );
    const row = res.rows[0];
    return row ? mapOrderRow(row) : null;
  }

  async findById(orderId: string): Promise<OrderRecord | null> {
    const res = await this.pool.query<OrderRow>(
      `SELECT ${ORDER_SELECT_COLUMNS}
       FROM orders
       WHERE id = $1
       LIMIT 1`,
      [orderId],
    );
    const row = res.rows[0];
    return row ? mapOrderRow(row) : null;
  }

  /**
   * Conditional UPDATE ... WHERE id = $1 AND status = $expected prevents concurrent
   * transitions from silently overwriting state.
   */
  async transitionStatusConditional(
    input: ConditionalStatusUpdateInput,
  ): Promise<OrderRecord | null> {
    return withTransaction(this.pool, async (client) => {
      const tsColumn = getStatusTimestampColumn(input.nextStatus);
      const tsAssignment = tsColumn ? `, ${tsColumn} = now()` : '';

      const res = await client.query<OrderRow>(
        `UPDATE orders
         SET status = $2, updated_at = now()${tsAssignment}
         WHERE id = $1 AND status = $3
         RETURNING ${ORDER_SELECT_COLUMNS}`,
        [input.orderId, input.nextStatus, input.expectedStatus],
      );

      const updated = res.rows[0];
      if (!updated) {
        return null;
      }

      await client.query(
        `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, 'STATUS_CHANGED', $2, $3, $4, $5, $6::jsonb)`,
        [
          input.orderId,
          input.expectedStatus,
          input.nextStatus,
          input.actorId,
          input.actorRole,
          JSON.stringify(input.metadata ?? {}),
        ],
      );

      return mapOrderRow(updated);
    });
  }
}

import { parseMoney, type DbPool } from '../common/db.js';
import type { LatLng, OrderEventRecord, OrderRecord, OrderStatus, PaymentStatus } from '../orders/types.js';
import { calculateEta } from '../tracking/eta.js';

export interface SupportOrderDetails {
  order_id: string;
  customer_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  rider_id: string | null;
  created_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
}

export interface SupportRiderEtaDetails {
  order_id: string;
  rider_id: string | null;
  rider_location: LatLng | null;
  eta_seconds: number | null;
  distance_meters: number | null;
  next_stop: 'restaurant' | 'customer' | null;
  missing_reason?: string;
}

export interface SupportTimelineItem {
  type: string;
  from_status: string | null;
  to_status: string | null;
  actor_role: string;
  at: string;
}

export interface SupportRepository {
  getOrderById(orderId: string): Promise<OrderRecord | null>;
  getLatestActiveOrderForCustomer(customerId: string): Promise<OrderRecord | null>;
  getRiderLocationAndStops(orderId: string): Promise<{
    rider_id: string | null;
    status: OrderStatus;
    rider_location: LatLng | null;
    rest_location: LatLng;
    dest_location: LatLng;
  } | null>;
  getOrderEvents(orderId: string): Promise<OrderEventRecord[]>;
  listRecentOrdersWithEvents(limit?: number): Promise<Array<{ order: OrderRecord; events: OrderEventRecord[] }>>;
}

interface SupportOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: string | number;
  items: OrderRecord['items'];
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

function mapOrder(row: SupportOrderRow): OrderRecord {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: parseMoney(row.total),
    items: row.items,
    delivery_location: { lat: Number(row.delivery_lat), lng: Number(row.delivery_lng) },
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

const ORDER_COLS = `
  id, customer_id, restaurant_id, rider_id, status, payment_status, total, items,
  ST_Y(delivery_location::geometry) AS delivery_lat,
  ST_X(delivery_location::geometry) AS delivery_lng,
  idempotency_key, request_hash,
  created_at, updated_at, accepted_at, ready_at, picked_up_at, delivered_at, cancelled_at
`;

export class PgSupportRepository implements SupportRepository {
  constructor(private readonly pool: DbPool) {}

  async getOrderById(orderId: string): Promise<OrderRecord | null> {
    const res = await this.pool.query<SupportOrderRow>(
      `SELECT ${ORDER_COLS} FROM orders WHERE id = $1 LIMIT 1`,
      [orderId],
    );
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async getLatestActiveOrderForCustomer(customerId: string): Promise<OrderRecord | null> {
    const res = await this.pool.query<SupportOrderRow>(
      `SELECT ${ORDER_COLS}
       FROM orders
       WHERE customer_id = $1
         AND status NOT IN ('DELIVERED', 'CANCELLED')
       ORDER BY created_at DESC
       LIMIT 1`,
      [customerId],
    );
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async getRiderLocationAndStops(orderId: string) {
    const res = await this.pool.query<{
      rider_id: string | null;
      status: OrderStatus;
      rider_lat: number | null;
      rider_lng: number | null;
      rest_lat: number;
      rest_lng: number;
      dest_lat: number;
      dest_lng: number;
    }>(
      `SELECT
         o.rider_id,
         o.status,
         CASE WHEN ri.location IS NOT NULL THEN ST_Y(ri.location::geometry) ELSE NULL END AS rider_lat,
         CASE WHEN ri.location IS NOT NULL THEN ST_X(ri.location::geometry) ELSE NULL END AS rider_lng,
         ST_Y(re.location::geometry) AS rest_lat,
         ST_X(re.location::geometry) AS rest_lng,
         ST_Y(o.delivery_location::geometry) AS dest_lat,
         ST_X(o.delivery_location::geometry) AS dest_lng
       FROM orders o
       JOIN restaurants re ON re.id = o.restaurant_id
       LEFT JOIN riders ri ON ri.id = o.rider_id
       WHERE o.id = $1
       LIMIT 1`,
      [orderId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      rider_id: row.rider_id,
      status: row.status,
      rider_location:
        row.rider_lat !== null && row.rider_lng !== null
          ? { lat: Number(row.rider_lat), lng: Number(row.rider_lng) }
          : null,
      rest_location: { lat: Number(row.rest_lat), lng: Number(row.rest_lng) },
      dest_location: { lat: Number(row.dest_lat), lng: Number(row.dest_lng) },
    };
  }

  async getOrderEvents(orderId: string): Promise<OrderEventRecord[]> {
    const res = await this.pool.query<OrderEventRecord>(
      `SELECT id::text, order_id, type, from_status, to_status, actor_id, actor_role, metadata, at
       FROM order_events
       WHERE order_id = $1
       ORDER BY at ASC`,
      [orderId],
    );
    return res.rows;
  }

  async listRecentOrdersWithEvents(
    limit: number = 50,
  ): Promise<Array<{ order: OrderRecord; events: OrderEventRecord[] }>> {
    const ordersRes = await this.pool.query<SupportOrderRow>(
      `SELECT ${ORDER_COLS}
       FROM orders
       ORDER BY created_at DESC
       LIMIT $1`,
      [limit],
    );
    if (ordersRes.rows.length === 0) return [];

    const orderIds = ordersRes.rows.map((r) => r.id);
    // Single batched query for all events (avoids N+1).
    const eventsRes = await this.pool.query<OrderEventRecord>(
      `SELECT id::text, order_id, type, from_status, to_status, actor_id, actor_role, metadata, at
       FROM order_events
       WHERE order_id = ANY($1::uuid[])
       ORDER BY at ASC`,
      [orderIds],
    );

    const eventsByOrder = new Map<string, OrderEventRecord[]>();
    for (const evt of eventsRes.rows) {
      const list = eventsByOrder.get(evt.order_id) ?? [];
      list.push(evt);
      eventsByOrder.set(evt.order_id, list);
    }

    return ordersRes.rows.map((row) => ({
      order: mapOrder(row),
      events: eventsByOrder.get(row.id) ?? [],
    }));
  }
}

export async function runGetOrderTool(
  repo: SupportRepository,
  orderId: string,
): Promise<SupportOrderDetails | null> {
  const order = await repo.getOrderById(orderId);
  if (!order) return null;
  return {
    order_id: order.id,
    customer_id: order.customer_id,
    status: order.status,
    payment_status: order.payment_status,
    total: order.total,
    rider_id: order.rider_id,
    created_at: order.created_at.toISOString(),
    accepted_at: order.accepted_at ? order.accepted_at.toISOString() : null,
    ready_at: order.ready_at ? order.ready_at.toISOString() : null,
    picked_up_at: order.picked_up_at ? order.picked_up_at.toISOString() : null,
    delivered_at: order.delivered_at ? order.delivered_at.toISOString() : null,
  };
}

export async function runGetRiderLocationAndEtaTool(
  repo: SupportRepository,
  orderId: string,
): Promise<SupportRiderEtaDetails | null> {
  const data = await repo.getRiderLocationAndStops(orderId);
  if (!data) return null;

  if (!data.rider_id) {
    return {
      order_id: orderId,
      rider_id: null,
      rider_location: null,
      eta_seconds: null,
      distance_meters: null,
      next_stop: null,
      missing_reason: 'No rider is assigned to this order yet.',
    };
  }

  if (!data.rider_location) {
    return {
      order_id: orderId,
      rider_id: data.rider_id,
      rider_location: null,
      eta_seconds: null,
      distance_meters: null,
      next_stop: null,
      missing_reason: 'Rider location is not available yet.',
    };
  }

  if (data.status !== 'READY' && data.status !== 'PICKED_UP') {
    return {
      order_id: orderId,
      rider_id: data.rider_id,
      rider_location: data.rider_location,
      eta_seconds: null,
      distance_meters: null,
      next_stop: null,
      missing_reason: `ETA is not active while order status is ${data.status}.`,
    };
  }

  const nextStop = data.status === 'PICKED_UP' ? 'customer' : 'restaurant';
  const stopCoords = nextStop === 'customer' ? data.dest_location : data.rest_location;
  const eta = calculateEta(data.rider_location, stopCoords);

  return {
    order_id: orderId,
    rider_id: data.rider_id,
    rider_location: data.rider_location,
    eta_seconds: eta.etaSeconds,
    distance_meters: eta.distanceMeters,
    next_stop: nextStop,
  };
}

export async function runGetOrderTimelineTool(
  repo: SupportRepository,
  orderId: string,
): Promise<SupportTimelineItem[]> {
  const events = await repo.getOrderEvents(orderId);
  return events.map((e) => ({
    type: e.type,
    from_status: e.from_status,
    to_status: e.to_status,
    actor_role: e.actor_role,
    at: e.at.toISOString(),
  }));
}

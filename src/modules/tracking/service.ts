import type { Clock } from '../common/clock.js';
import type { DbPool } from '../common/db.js';
import { AppError } from '../common/errors.js';
import { assertCustomerOrderOwner } from '../auth/middleware.js';
import type { AuthUser } from '../auth/types.js';
import type { LatLng, OrderStatus, PaymentStatus } from '../orders/types.js';
import type { RiderLocationPing } from '../riders/types.js';
import type { TrackingBus, TrackingSnapshotPayload } from './bus.js';
import { calculateEta, EtaThrottler } from './eta.js';

export interface ActiveRiderOrderTarget {
  order_id: string;
  rider_id: string;
  status: OrderStatus;
  rest_lat: number;
  rest_lng: number;
  dest_lat: number;
  dest_lng: number;
}

export interface TrackingOrderSnapshotRow {
  order_id: string;
  customer_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  rider_lat: number | null;
  rider_lng: number | null;
  rest_lat: number;
  rest_lng: number;
  dest_lat: number;
  dest_lng: number;
}

export interface TrackingRepository {
  getOrderSnapshotRow(orderId: string): Promise<TrackingOrderSnapshotRow | null>;
  getActiveOrdersForRiders(riderIds: string[]): Promise<ActiveRiderOrderTarget[]>;
}

export class PgTrackingRepository implements TrackingRepository {
  constructor(private readonly pool: DbPool) {}

  async getOrderSnapshotRow(orderId: string): Promise<TrackingOrderSnapshotRow | null> {
    const res = await this.pool.query<TrackingOrderSnapshotRow>(
      `SELECT
         o.id AS order_id,
         o.customer_id,
         o.status,
         o.payment_status,
         o.rider_id,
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
      ...row,
      rider_lat: row.rider_lat !== null ? Number(row.rider_lat) : null,
      rider_lng: row.rider_lng !== null ? Number(row.rider_lng) : null,
      rest_lat: Number(row.rest_lat),
      rest_lng: Number(row.rest_lng),
      dest_lat: Number(row.dest_lat),
      dest_lng: Number(row.dest_lng),
    };
  }

  /**
   * Single batched query for all active orders assigned to the riders in a flushed GPS batch.
   */
  async getActiveOrdersForRiders(riderIds: string[]): Promise<ActiveRiderOrderTarget[]> {
    if (riderIds.length === 0) return [];
    const res = await this.pool.query<ActiveRiderOrderTarget>(
      `SELECT
         o.id AS order_id,
         o.rider_id,
         o.status,
         ST_Y(re.location::geometry) AS rest_lat,
         ST_X(re.location::geometry) AS rest_lng,
         ST_Y(o.delivery_location::geometry) AS dest_lat,
         ST_X(o.delivery_location::geometry) AS dest_lng
       FROM orders o
       JOIN restaurants re ON re.id = o.restaurant_id
       WHERE o.rider_id = ANY($1::uuid[])
         AND o.status IN ('READY', 'PICKED_UP')`,
      [riderIds],
    );
    return res.rows.map((row) => ({
      ...row,
      rest_lat: Number(row.rest_lat),
      rest_lng: Number(row.rest_lng),
      dest_lat: Number(row.dest_lat),
      dest_lng: Number(row.dest_lng),
    }));
  }
}

export interface TrackingServiceOptions {
  clock: Clock;
  etaThrottleMs?: number;
}

export class TrackingService {
  private readonly throttler: EtaThrottler;

  constructor(
    private readonly repo: TrackingRepository,
    public readonly bus: TrackingBus,
    private readonly options: TrackingServiceOptions,
  ) {
    this.throttler = new EtaThrottler(options.clock, options.etaThrottleMs ?? 5_000);
  }

  async getAuthorizedSnapshot(actor: AuthUser, orderId: string): Promise<TrackingSnapshotPayload> {
    const row = await this.repo.getOrderSnapshotRow(orderId);
    if (!row) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found', { order_id: orderId });
    }
    assertCustomerOrderOwner(actor, row.customer_id);

    const riderLocation: LatLng | null =
      row.rider_lat !== null && row.rider_lng !== null
        ? { lat: row.rider_lat, lng: row.rider_lng }
        : null;

    let etaSeconds: number | null = null;
    if (riderLocation && (row.status === 'READY' || row.status === 'PICKED_UP')) {
      const nextStop: LatLng =
        row.status === 'PICKED_UP'
          ? { lat: row.dest_lat, lng: row.dest_lng }
          : { lat: row.rest_lat, lng: row.rest_lng };
      etaSeconds = calculateEta(riderLocation, nextStop).etaSeconds;
    }

    return {
      order_id: row.order_id,
      status: row.status,
      payment_status: row.payment_status,
      rider_id: row.rider_id,
      rider_location: riderLocation,
      eta_seconds: etaSeconds,
      timestamp: this.options.clock.now().toISOString(),
    };
  }

  emitStatusChanged(
    orderId: string,
    fromStatus: OrderStatus,
    toStatus: OrderStatus,
    actorRole: string,
  ): void {
    this.bus.publish(orderId, 'status_changed', {
      order_id: orderId,
      from_status: fromStatus,
      to_status: toStatus,
      actor_role: actorRole,
      timestamp: this.options.clock.now().toISOString(),
    });
    if (toStatus === 'DELIVERED' || toStatus === 'CANCELLED') {
      this.throttler.clear(orderId);
    }
  }

  /**
   * Emits rider_location and throttled eta_updated (<= 1 per 5s per order) for flushed pings.
   */
  async handleLocationsFlushed(pings: RiderLocationPing[]): Promise<void> {
    if (pings.length === 0) return;

    const pingByRider = new Map<string, RiderLocationPing>();
    for (const ping of pings) {
      pingByRider.set(ping.riderId, ping);
    }

    const activeOrders = await this.repo.getActiveOrdersForRiders(Array.from(pingByRider.keys()));
    if (activeOrders.length === 0) return;

    const nowIso = this.options.clock.now().toISOString();
    for (const order of activeOrders) {
      const ping = pingByRider.get(order.rider_id);
      if (!ping) continue;

      this.bus.publish(order.order_id, 'rider_location', {
        order_id: order.order_id,
        rider_id: order.rider_id,
        lat: ping.lat,
        lng: ping.lng,
        timestamp: ping.recordedAt.toISOString(),
      });

      if (this.throttler.shouldEmit(order.order_id)) {
        const nextStopKey = order.status === 'PICKED_UP' ? 'customer' : 'restaurant';
        const nextStop: LatLng =
          nextStopKey === 'customer'
            ? { lat: order.dest_lat, lng: order.dest_lng }
            : { lat: order.rest_lat, lng: order.rest_lng };
        const eta = calculateEta({ lat: ping.lat, lng: ping.lng }, nextStop);

        this.bus.publish(order.order_id, 'eta_updated', {
          order_id: order.order_id,
          eta_seconds: eta.etaSeconds,
          distance_meters: eta.distanceMeters,
          next_stop: nextStopKey,
          timestamp: nowIso,
        });
      }
    }
  }
}

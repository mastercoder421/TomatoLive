import type { Logger } from 'pino';
import type { Clock } from '../common/clock.js';
import { withTransaction, type DbPool } from '../common/db.js';
import { AppError } from '../common/errors.js';
import type {
  AcceptOfferResult,
  DispatchOrderPayload,
  DispatchOutcome,
  DispatchScheduler,
  OfferStatus,
  OfferTimeoutPayload,
  RiderOfferItem,
  TimeoutOutcome,
} from './types.js';

export interface DispatchServiceOptions {
  radiusKm: number;
  maxRadiusKm: number;
  offerTtlSeconds?: number;
  clock: Clock;
  logger: Logger;
  scheduler: DispatchScheduler;
}

interface PgError {
  code?: string;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as PgError).code === '23505';
}

export class DispatchService {
  private readonly offerTtlMs: number;

  constructor(
    private readonly pool: DbPool,
    private readonly options: DispatchServiceOptions,
  ) {
    this.offerTtlMs = (options.offerTtlSeconds ?? 30) * 1_000;
  }

  /**
   * Selects one ONLINE rider within radius (base radiusKm, then expanded maxRadiusKm),
   * locks ONLY that rider row with FOR UPDATE SKIP LOCKED, checks derived live load
   * (active orders + unexpired PENDING offers < capacity), creates ONE PENDING offer,
   * and schedules a delayed offer-timeout job.
   */
  async dispatchOrder(payload: DispatchOrderPayload): Promise<DispatchOutcome> {
    const now = this.options.clock.now();
    const nowIso = now.toISOString();
    const radiiMeters =
      this.options.maxRadiusKm > this.options.radiusKm
        ? [this.options.radiusKm * 1_000, this.options.maxRadiusKm * 1_000]
        : [this.options.radiusKm * 1_000];

    let outcome: DispatchOutcome;
    try {
      outcome = await withTransaction(this.pool, async (client) => {
        const orderRes = await client.query<{
          id: string;
          status: string;
          rider_id: string | null;
          rest_lat: number;
          rest_lng: number;
        }>(
          `SELECT
             o.id,
             o.status,
             o.rider_id,
             ST_Y(r.location::geometry) AS rest_lat,
             ST_X(r.location::geometry) AS rest_lng
           FROM orders o
           JOIN restaurants r ON r.id = o.restaurant_id
           WHERE o.id = $1`,
          [payload.orderId],
        );

        const order = orderRes.rows[0];
        if (!order) {
          return { kind: 'not_dispatchable', reason: 'order_not_found' } satisfies DispatchOutcome;
        }
        if (order.status !== 'READY' || order.rider_id !== null) {
          return {
            kind: 'not_dispatchable',
            reason: `status=${order.status},rider_id=${order.rider_id ?? 'null'}`,
          } satisfies DispatchOutcome;
        }

        // Clean up any stale PENDING offer whose expires_at already passed so it never
        // blocks the partial unique index (uq_offers_one_pending_per_order).
        await client.query(
          `UPDATE offers
           SET status = 'EXPIRED', responded_at = $2
           WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= $2`,
          [order.id, nowIso],
        );

        const activeOfferRes = await client.query<{ id: string }>(
          `SELECT id FROM offers
           WHERE order_id = $1 AND status = 'PENDING' AND expires_at > $2
           LIMIT 1`,
          [order.id, nowIso],
        );
        if (activeOfferRes.rows.length > 0) {
          return { kind: 'already_pending' } satisfies DispatchOutcome;
        }

        const excluded = payload.excludedRiderIds;

        for (const radiusMeters of radiiMeters) {
          // Single-query candidate selection that pre-filters likely-available riders
          // so we avoid wasted round-trips locking full riders under high load.
          const candidateRes = await client.query<{ id: string; distance_meters: number }>(
            `SELECT
               r.id,
               ST_Distance(
                 r.location,
                 ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
               ) AS distance_meters
             FROM riders r
             WHERE r.status = 'ONLINE'
               AND r.location IS NOT NULL
               AND ST_DWithin(
                 r.location,
                 ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
                 $3
               )
               AND NOT (r.id = ANY($4::uuid[]))
               AND NOT EXISTS (
                 SELECT 1 FROM offers o
                 WHERE o.order_id = $5
                   AND o.rider_id = r.id
                   AND o.status IN ('PENDING', 'EXPIRED', 'ACCEPTED')
               )
               AND (
                 (SELECT COUNT(*)::int FROM orders ord
                  WHERE ord.rider_id = r.id AND ord.status IN ('READY', 'PICKED_UP'))
                 + (SELECT COUNT(*)::int FROM offers off
                    WHERE off.rider_id = r.id AND off.status = 'PENDING' AND off.expires_at > $6)
               ) < r.capacity
             ORDER BY r.location <-> ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography ASC
             LIMIT 10`,
            [order.rest_lng, order.rest_lat, radiusMeters, excluded, order.id, nowIso],
          );

          for (const candidate of candidateRes.rows) {
            // Single round-trip: lock ONE rider row (SKIP LOCKED) and verify live load under the lock.
            const lockRes = await client.query<{
              id: string;
              capacity: number;
              live_load: number;
            }>(
              `SELECT
                 r.id,
                 r.capacity,
                 (
                   (SELECT COUNT(*)::int FROM orders
                    WHERE rider_id = r.id AND status IN ('READY', 'PICKED_UP'))
                   + (SELECT COUNT(*)::int FROM offers
                      WHERE rider_id = r.id AND status = 'PENDING' AND expires_at > $2)
                 ) AS live_load
               FROM riders r
               WHERE r.id = $1 AND r.status = 'ONLINE'
               FOR UPDATE OF r SKIP LOCKED`,
              [candidate.id, nowIso],
            );
            const lockedRider = lockRes.rows[0];
            if (!lockedRider || Number(lockedRider.live_load) >= lockedRider.capacity) {
              continue;
            }

            const expiresAt = new Date(now.getTime() + this.offerTtlMs);
            // Writable CTE inserts the offer and audit event in ONE database round-trip.
            const insertRes = await client.query<{ offer_id: string }>(
              `WITH inserted AS (
                 INSERT INTO offers (order_id, rider_id, status, distance_meters, expires_at)
                 VALUES ($1, $2, 'PENDING', $3, $4)
                 RETURNING id
               ),
               audit AS (
                 INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, metadata)
                 SELECT $1, 'OFFER_CREATED', 'READY', 'READY', 'worker', 'system',
                        jsonb_build_object(
                          'offer_id', inserted.id,
                          'rider_id', $2::text,
                          'distance_meters', $5::int,
                          'expires_at', $4::text
                        )
                 FROM inserted
               )
               SELECT id AS offer_id FROM inserted`,
              [
                order.id,
                lockedRider.id,
                Number(candidate.distance_meters),
                expiresAt.toISOString(),
                Math.round(Number(candidate.distance_meters)),
              ],
            );
            const offerId = insertRes.rows[0]!.offer_id;

            return {
              kind: 'offered',
              offerId,
              riderId: lockedRider.id,
              expiresAt,
              distanceMeters: Number(candidate.distance_meters),
            } satisfies DispatchOutcome;
          }
        }

        const retryDelaySeconds = Math.min(Math.pow(2, Math.min(payload.attempt, 4)), 30);
        return { kind: 'no_rider', retryDelaySeconds } satisfies DispatchOutcome;
      });
    } catch (err) {
      // Partial unique index backstop: another concurrent dispatch beat us to creating an offer.
      if (isUniqueViolation(err)) {
        return { kind: 'already_pending' };
      }
      throw err;
    }

    if (outcome.kind === 'offered') {
      await this.options.scheduler.scheduleOfferTimeout(
        {
          offerId: outcome.offerId,
          orderId: payload.orderId,
          riderId: outcome.riderId,
        },
        outcome.expiresAt,
      );
    } else if (outcome.kind === 'no_rider') {
      await this.options.scheduler.enqueueDispatchOrder(
        {
          orderId: payload.orderId,
          attempt: payload.attempt + 1,
          excludedRiderIds: payload.excludedRiderIds,
        },
        outcome.retryDelaySeconds,
      );
    }

    return outcome;
  }

  /**
   * Lists unexpired PENDING offers addressed to this rider.
   */
  async listOffersForRider(riderId: string): Promise<{ offers: RiderOfferItem[] }> {
    const nowIso = this.options.clock.now().toISOString();
    const res = await this.pool.query<{ offer_id: string; order_id: string }>(
      `SELECT id AS offer_id, order_id
       FROM offers
       WHERE rider_id = $1
         AND status = 'PENDING'
         AND expires_at > $2
       ORDER BY created_at ASC`,
      [riderId, nowIso],
    );
    return { offers: res.rows };
  }

  /**
   * Exact 4-step accept transaction:
   *  1. SELECT offer FOR UPDATE (must be PENDING and not past expires_at).
   *  2. SELECT rider FOR UPDATE (active assigned orders < capacity).
   *  3. Guarded UPDATE orders SET rider_id = $rider WHERE id = $order AND status = 'READY' AND rider_id IS NULL.
   *  4. Mark offer ACCEPTED and cancel all sibling offers for the order.
   */
  async acceptOffer(riderId: string, offerId: string): Promise<AcceptOfferResult> {
    const now = this.options.clock.now();
    const nowIso = now.toISOString();

    return withTransaction(this.pool, async (client) => {
      // Step 1: Lock the offer row.
      const offerRes = await client.query<{
        id: string;
        order_id: string;
        rider_id: string;
        status: OfferStatus;
        expires_at: Date;
      }>(
        `SELECT id, order_id, rider_id, status, expires_at
         FROM offers
         WHERE id = $1
         FOR UPDATE`,
        [offerId],
      );

      const offer = offerRes.rows[0];
      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found', { offer_id: offerId });
      }

      if (offer.status === 'ACCEPTED') {
        if (offer.rider_id === riderId) {
          return {
            offer_id: offer.id,
            order_id: offer.order_id,
            rider_id: riderId,
            status: 'ACCEPTED',
            order_status: 'READY',
            idempotent: true,
          };
        }
        throw new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          'This order has already been assigned to another rider',
          { order_id: offer.order_id, offer_id: offer.id },
        );
      }

      if (offer.status === 'CANCELLED') {
        throw new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          'This offer is no longer active because the order was already assigned',
          { order_id: offer.order_id, offer_id: offer.id },
        );
      }

      // Expired offer -> 409 OFFER_EXPIRED with ZERO mutations (timeout job owns reassignment).
      if (offer.status === 'EXPIRED' || offer.expires_at.getTime() <= now.getTime()) {
        throw new AppError(409, 'OFFER_EXPIRED', 'This offer has expired', {
          offer_id: offer.id,
          order_id: offer.order_id,
          expires_at: offer.expires_at.toISOString(),
        });
      }

      // A rider cannot hijack a PENDING offer addressed to another rider.
      if (offer.rider_id !== riderId) {
        const orderCheck = await client.query<{ rider_id: string | null }>(
          'SELECT rider_id FROM orders WHERE id = $1',
          [offer.order_id],
        );
        if (orderCheck.rows[0]?.rider_id !== null && orderCheck.rows[0]?.rider_id !== undefined) {
          throw new AppError(
            409,
            'ORDER_ALREADY_ASSIGNED',
            'This order has already been assigned to another rider',
            { order_id: offer.order_id, offer_id: offer.id },
          );
        }
        throw new AppError(403, 'FORBIDDEN', 'Offer belongs to a different rider', {
          offer_id: offer.id,
        });
      }

      // Step 2: Lock the rider row and check derived active order count < capacity.
      const riderRes = await client.query<{ id: string; capacity: number }>(
        `SELECT id, capacity
         FROM riders
         WHERE id = $1
         FOR UPDATE`,
        [riderId],
      );
      const rider = riderRes.rows[0];
      if (!rider) {
        throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found', { rider_id: riderId });
      }

      const activeRes = await client.query<{ active_orders: number }>(
        `SELECT COUNT(*)::int AS active_orders
         FROM orders
         WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
        [riderId],
      );
      const activeOrders = Number(activeRes.rows[0]?.active_orders ?? 0);
      if (activeOrders >= rider.capacity) {
        throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider is already at maximum order capacity', {
          rider_id: riderId,
          active_orders: activeOrders,
          capacity: rider.capacity,
        });
      }

      // Step 3: Guarded UPDATE on orders guarantees at most one rider ever gets assigned.
      const updateOrderRes = await client.query<{ id: string; status: string }>(
        `UPDATE orders
         SET rider_id = $1, updated_at = now()
         WHERE id = $2 AND status = 'READY' AND rider_id IS NULL
         RETURNING id, status`,
        [riderId, offer.order_id],
      );
      const updatedOrder = updateOrderRes.rows[0];
      if (!updatedOrder) {
        throw new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          'Order is no longer available for assignment',
          { order_id: offer.order_id, offer_id: offer.id },
        );
      }

      // Step 4: Mark this offer ACCEPTED and cancel any sibling offers for the order.
      await client.query(
        `UPDATE offers
         SET status = 'ACCEPTED', responded_at = $2
         WHERE id = $1`,
        [offer.id, nowIso],
      );
      await client.query(
        `UPDATE offers
         SET status = 'CANCELLED', responded_at = $3
         WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
        [offer.order_id, offer.id, nowIso],
      );

      await client.query(
        `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, 'OFFER_ACCEPTED', 'READY', 'READY', $2, 'rider', $3::jsonb)`,
        [offer.order_id, riderId, JSON.stringify({ offer_id: offer.id })],
      );

      return {
        offer_id: offer.id,
        order_id: offer.order_id,
        rider_id: riderId,
        status: 'ACCEPTED',
        order_status: updatedOrder.status,
        idempotent: false,
      };
    });
  }

  /**
   * Handles a delayed offer-timeout job. If the offer is still PENDING and past expires_at,
   * marks it EXPIRED and re-enqueues dispatch-order excluding that rider.
   */
  async handleOfferTimeout(payload: OfferTimeoutPayload): Promise<TimeoutOutcome> {
    const now = this.options.clock.now();
    const nowIso = now.toISOString();

    const outcome = await withTransaction(this.pool, async (client) => {
      const res = await client.query<{
        id: string;
        order_id: string;
        rider_id: string;
        status: OfferStatus;
        expires_at: Date;
      }>(
        `SELECT id, order_id, rider_id, status, expires_at
         FROM offers
         WHERE id = $1
         FOR UPDATE`,
        [payload.offerId],
      );

      const offer = res.rows[0];
      if (!offer || offer.status !== 'PENDING') {
        return { kind: 'noop' } satisfies TimeoutOutcome;
      }

      if (offer.expires_at.getTime() > now.getTime()) {
        return { kind: 'not_expired_yet' } satisfies TimeoutOutcome;
      }

      await client.query(
        `UPDATE offers
         SET status = 'EXPIRED', responded_at = $2
         WHERE id = $1`,
        [offer.id, nowIso],
      );

      await client.query(
        `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, 'OFFER_EXPIRED', 'READY', 'READY', 'worker', 'system', $2::jsonb)`,
        [offer.order_id, JSON.stringify({ offer_id: offer.id, rider_id: offer.rider_id })],
      );

      return {
        kind: 'expired',
        offerId: offer.id,
        orderId: offer.order_id,
        riderId: offer.rider_id,
      } satisfies TimeoutOutcome;
    });

    if (outcome.kind === 'expired') {
      await this.options.scheduler.enqueueDispatchOrder({
        orderId: outcome.orderId,
        attempt: 1,
        excludedRiderIds: [outcome.riderId],
      });
    }

    return outcome;
  }

  /**
   * Safety-net sweep: finds READY unassigned orders with no unexpired PENDING offer
   * and re-enqueues dispatch-order (recovers from a crash between commit and enqueue).
   */
  async reconcileReadyOrders(): Promise<number> {
    const nowIso = this.options.clock.now().toISOString();
    const res = await this.pool.query<{ id: string }>(
      `SELECT o.id
       FROM orders o
       WHERE o.status = 'READY'
         AND o.rider_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM offers f
           WHERE f.order_id = o.id
             AND f.status = 'PENDING'
             AND f.expires_at > $1
         )
       ORDER BY o.ready_at ASC NULLS LAST
       LIMIT 50`,
      [nowIso],
    );

    for (const row of res.rows) {
      await this.options.scheduler.enqueueDispatchOrder({
        orderId: row.id,
        attempt: 1,
        excludedRiderIds: [],
      });
    }

    if (res.rows.length > 0) {
      this.options.logger.info({ count: res.rows.length }, 'Reconciled stranded READY orders');
    }

    return res.rows.length;
  }
}

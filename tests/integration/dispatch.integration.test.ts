import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { FakeClock } from '../../src/modules/common/clock.js';
import { createDbPool, waitForDatabase, type DbPool } from '../../src/modules/common/db.js';
import { createLogger } from '../../src/modules/common/logger.js';
import { runPendingMigrations } from '../../src/modules/common/migrations.js';
import { resolveTestDatabaseUrl } from '../../src/modules/common/test-db-guard.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';
import { PgAuthRepository } from '../../src/modules/auth/repository.js';
import { AuthService } from '../../src/modules/auth/service.js';
import { DispatchService } from '../../src/modules/dispatch/service.js';
import type {
  DispatchOrderPayload,
  DispatchScheduler,
  OfferTimeoutPayload,
} from '../../src/modules/dispatch/types.js';

const JWT_SECRET = 'integration-dispatch-jwt-secret-123456';
const BASE_LAT = 12.9716;
const BASE_LNG = 77.5946;

class RecordingScheduler implements DispatchScheduler {
  public readonly dispatched: Array<{ payload: DispatchOrderPayload; delaySeconds?: number }> = [];
  public readonly timeouts: Array<{ payload: OfferTimeoutPayload; runAt: Date }> = [];

  async enqueueDispatchOrder(
    payload: DispatchOrderPayload,
    delaySeconds?: number,
  ): Promise<void> {
    this.dispatched.push({ payload, delaySeconds });
  }

  async scheduleOfferTimeout(payload: OfferTimeoutPayload, runAt: Date): Promise<void> {
    this.timeouts.push({ payload, runAt });
  }

  clear(): void {
    this.dispatched.length = 0;
    this.timeouts.length = 0;
  }
}

describe('dispatch integration & race tests (real Postgres + PostGIS)', () => {
  let pool: DbPool;
  const createdUserIds: string[] = [];
  const createdOrderIds: string[] = [];
  let customerId: string;
  let restaurantId: string;

  beforeAll(async () => {
    const logger = createLogger('silent');
    pool = createDbPool({ connectionString: resolveTestDatabaseUrl(), max: 10, logger });
    await waitForDatabase(pool, { maxRetries: 6, baseDelayMs: 500, logger });
    await runPendingMigrations(pool, logger);

    const cRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('customer', 'Dispatch Cust', $1) RETURNING id`,
      [`disp-cust-${crypto.randomUUID()}@test.local`],
    );
    customerId = cRes.rows[0]!.id;
    createdUserIds.push(customerId);

    const rRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('restaurant', 'Dispatch Rest', $1) RETURNING id`,
      [`disp-rest-${crypto.randomUUID()}@test.local`],
    );
    restaurantId = rRes.rows[0]!.id;
    createdUserIds.push(restaurantId);

    await pool.query(
      `INSERT INTO restaurants (id, name, location)
       VALUES ($1, 'Dispatch Bistro', ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography)`,
      [restaurantId, BASE_LNG, BASE_LAT],
    );
  });

  afterAll(async () => {
    if (pool) {
      if (createdOrderIds.length > 0) {
        await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [createdOrderIds]);
      }
      if (createdUserIds.length > 0) {
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
      }
      await pool.end();
    }
  });

  async function seedRider(
    lat: number,
    lng: number,
    capacity: number,
    lastSeen: Date,
  ): Promise<{ id: string; token: string }> {
    const userRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('rider', 'Race Rider', $1) RETURNING id`,
      [`disp-rider-${crypto.randomUUID()}@test.local`],
    );
    const id = userRes.rows[0]!.id;
    createdUserIds.push(id);

    await pool.query(
      `INSERT INTO riders (id, status, capacity, location, last_seen)
       VALUES ($1, 'ONLINE', $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5)`,
      [id, capacity, lng, lat, lastSeen.toISOString()],
    );

    return { id, token: signAccessToken({ id, role: 'rider' }, JWT_SECRET) };
  }

  async function seedReadyOrder(): Promise<string> {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, payment_status, total, items,
         delivery_location, idempotency_key, request_hash, ready_at
       )
       VALUES (
         $1, $2, 'READY', 'PAID', 20.00, '[{"name":"Pizza","price":20,"quantity":1}]'::jsonb,
         ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5, $6, now()
       )
       RETURNING id`,
      [
        customerId,
        restaurantId,
        BASE_LNG + 0.01,
        BASE_LAT + 0.01,
        `disp-${crypto.randomUUID()}`,
        crypto.randomUUID(),
      ],
    );
    const id = res.rows[0]!.id;
    createdOrderIds.push(id);
    return id;
  }

  function buildHarness(clock: FakeClock, scheduler: RecordingScheduler) {
    const logger = createLogger('silent');
    const dispatchService = new DispatchService(pool, {
      radiusKm: 5,
      maxRadiusKm: 10,
      offerTtlSeconds: 30,
      clock,
      logger,
      scheduler,
    });
    const app = createApp({
      logger,
      jwtSecret: JWT_SECRET,
      checkDb: async () => true,
      authService: new AuthService(new PgAuthRepository(pool), {
        jwtSecret: JWT_SECRET,
        jwtExpiresIn: '24h',
      }),
      dispatchService,
    });
    return { app, dispatchService };
  }

  it('Race 1: 50 parallel accepts of one offer from different riders -> exactly one winner (and same rider repeat is idempotent 200)', async () => {
    const clock = new FakeClock(new Date('2026-12-21T12:00:00.000Z'));
    const scheduler = new RecordingScheduler();
    const { app } = buildHarness(clock, scheduler);

    // Create 50 riders in a single fast SQL batch.
    const riderIds: string[] = [];
    const tokens: string[] = [];
    const emails = Array.from({ length: 50 }, () => `race50-${crypto.randomUUID()}@test.local`);
    const uRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email)
       SELECT 'rider', 'Race50 Rider', unnest($1::text[])
       RETURNING id`,
      [emails],
    );
    for (const row of uRes.rows) {
      riderIds.push(row.id);
      createdUserIds.push(row.id);
      tokens.push(signAccessToken({ id: row.id, role: 'rider' }, JWT_SECRET));
    }
    await pool.query(
      `INSERT INTO riders (id, status, capacity, location, last_seen)
       SELECT unnest($1::uuid[]), 'ONLINE', 2,
              ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, $4`,
      [riderIds, BASE_LNG + 0.001, BASE_LAT + 0.001, clock.now().toISOString()],
    );

    const orderId = await seedReadyOrder();
    const expiresAt = new Date(clock.now().getTime() + 30_000);
    const offerRes = await pool.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, status, distance_meters, expires_at)
       VALUES ($1, $2, 'PENDING', 150, $3)
       RETURNING id`,
      [orderId, riderIds[0], expiresAt.toISOString()],
    );
    const offerId = offerRes.rows[0]!.id;

    // Fire 50 simultaneous accepts across all 50 different riders against the SAME offer.
    const results = await Promise.all(
      riderIds.map((rid, idx) =>
        request(app)
          .post(`/api/riders/${rid}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${tokens[idx]}`),
      ),
    );

    const winners = results.filter((r) => r.status === 200);
    const serverErrors = results.filter((r) => r.status >= 500);
    expect(serverErrors).toHaveLength(0);
    expect(winners).toHaveLength(1);
    expect(winners[0]!.body.rider_id).toBe(riderIds[0]);

    const losers = results.filter((r) => r.status !== 200);
    expect(losers).toHaveLength(49);
    expect(losers.every((r) => r.status === 409 || r.status === 403)).toBe(true);

    const orderCheck = await pool.query<{ rider_id: string | null }>(
      'SELECT rider_id FROM orders WHERE id = $1',
      [orderId],
    );
    expect(orderCheck.rows[0]!.rider_id).toBe(riderIds[0]);

    // Same rider accepting twice returns idempotent 200.
    const repeat = await request(app)
      .post(`/api/riders/${riderIds[0]}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${tokens[0]}`);
    expect(repeat.status).toBe(200);
    expect(repeat.body.idempotent).toBe(true);
  });

  it('Race 2: 1 rider capacity 2 with 10 READY orders in parallel -> never more than 2 assigned, DELIVERED frees capacity', async () => {
    const clock = new FakeClock(new Date('2026-12-21T12:10:00.000Z'));
    const scheduler = new RecordingScheduler();
    const { dispatchService } = buildHarness(clock, scheduler);

    // Isolate this test with a brand-new restaurant far from other test riders (50km away).
    const isoRestRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('restaurant', 'Iso Rest', $1) RETURNING id`,
      [`iso-rest-${crypto.randomUUID()}@test.local`],
    );
    const isoRestId = isoRestRes.rows[0]!.id;
    createdUserIds.push(isoRestId);
    const isoLat = 13.45;
    const isoLng = 78.1;
    await pool.query(
      `INSERT INTO restaurants (id, name, location)
       VALUES ($1, 'Iso Bistro', ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography)`,
      [isoRestId, isoLng, isoLat],
    );

    const rider = await seedRider(isoLat + 0.001, isoLng + 0.001, 2, clock.now());

    const orderIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const res = await pool.query<{ id: string }>(
        `INSERT INTO orders (
           customer_id, restaurant_id, status, payment_status, total, items,
           delivery_location, idempotency_key, request_hash, ready_at
         )
         VALUES (
           $1, $2, 'READY', 'PAID', 10.00, '[{"name":"Roll","price":10,"quantity":1}]'::jsonb,
           ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5, $6, now()
         )
         RETURNING id`,
        [customerId, isoRestId, isoLng + 0.01, isoLat + 0.01, `cap-${i}-${crypto.randomUUID()}`, crypto.randomUUID()],
      );
      orderIds.push(res.rows[0]!.id);
      createdOrderIds.push(res.rows[0]!.id);
    }

    // Dispatch all 10 READY orders concurrently.
    await Promise.all(
      orderIds.map((orderId) =>
        dispatchService.dispatchOrder({ orderId, attempt: 1, excludedRiderIds: [] }),
      ),
    );

    const pendingRes = await pool.query<{ id: string; order_id: string }>(
      `SELECT id, order_id FROM offers WHERE rider_id = $1 AND status = 'PENDING'`,
      [rider.id],
    );
    expect(pendingRes.rows.length).toBeLessThanOrEqual(2);
    expect(pendingRes.rows.length).toBeGreaterThanOrEqual(1);

    // Run a second pass for any orders that hit SKIP LOCKED so rider fills up to exact capacity 2.
    await Promise.all(
      orderIds.map((orderId) =>
        dispatchService.dispatchOrder({ orderId, attempt: 2, excludedRiderIds: [] }),
      ),
    );

    const filledOffersRes = await pool.query<{ id: string; order_id: string }>(
      `SELECT id, order_id FROM offers WHERE rider_id = $1 AND status = 'PENDING'`,
      [rider.id],
    );
    expect(filledOffersRes.rows).toHaveLength(2);

    // Accept both offers -> exactly 2 assigned orders.
    for (const offer of filledOffersRes.rows) {
      await dispatchService.acceptOffer(rider.id, offer.id);
    }

    const assignedRes = await pool.query<{ id: string }>(
      `SELECT id FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
      [rider.id],
    );
    expect(assignedRes.rows).toHaveLength(2);

    // Attempt to dispatch remaining 8 orders -> NONE can be offered while capacity 2 is full.
    const remaining = orderIds.filter((id) => !assignedRes.rows.some((a) => a.id === id));
    const blockedOutcomes = await Promise.all(
      remaining.map((orderId) =>
        dispatchService.dispatchOrder({ orderId, attempt: 3, excludedRiderIds: [] }),
      ),
    );
    expect(blockedOutcomes.every((o) => o.kind === 'no_rider')).toBe(true);

    // Deliver 1 order -> derived capacity frees immediately!
    const deliveredId = assignedRes.rows[0]!.id;
    await pool.query(
      `UPDATE orders SET status = 'DELIVERED', delivered_at = now() WHERE id = $1`,
      [deliveredId],
    );
    const nextOutcome = await dispatchService.dispatchOrder({
      orderId: remaining[0]!,
      attempt: 4,
      excludedRiderIds: [],
    });
    expect(nextOutcome.kind).toBe('offered');
  });

  it('Race 3: accept after expiry returns 409 OFFER_EXPIRED with zero mutations and hides from inbox/load', async () => {
    const clock = new FakeClock(new Date('2026-12-21T12:20:00.000Z'));
    const scheduler = new RecordingScheduler();
    const { app, dispatchService } = buildHarness(clock, scheduler);

    const isoRestRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('restaurant', 'Exp Rest', $1) RETURNING id`,
      [`exp-rest-${crypto.randomUUID()}@test.local`],
    );
    const isoRestId = isoRestRes.rows[0]!.id;
    createdUserIds.push(isoRestId);
    await pool.query(
      `INSERT INTO restaurants (id, name, location)
       VALUES ($1, 'Exp Bistro', ST_SetSRID(ST_MakePoint(79.1, 14.2), 4326)::geography)`,
      [isoRestId],
    );

    const rider = await seedRider(14.201, 79.101, 1, clock.now());
    const orderRes = await pool.query<{ id: string }>(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, payment_status, total, items,
         delivery_location, idempotency_key, request_hash, ready_at
       )
       VALUES (
         $1, $2, 'READY', 'PAID', 15.00, '[{"name":"Soup","price":15,"quantity":1}]'::jsonb,
         ST_SetSRID(ST_MakePoint(79.11, 14.21), 4326)::geography, $3, $4, now()
       )
       RETURNING id`,
      [customerId, isoRestId, `exp-${crypto.randomUUID()}`, crypto.randomUUID()],
    );
    const orderId = orderRes.rows[0]!.id;
    createdOrderIds.push(orderId);

    const dispatched = await dispatchService.dispatchOrder({
      orderId,
      attempt: 1,
      excludedRiderIds: [],
    });
    expect(dispatched.kind).toBe('offered');
    if (dispatched.kind !== 'offered') throw new Error('expected offer');

    // Advance clock past the 30s expiry window.
    clock.advanceMs(31_000);

    // Expired offer must NOT appear in GET /api/riders/:id/offers.
    const inbox = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(inbox.status).toBe(200);
    expect(inbox.body.offers).toHaveLength(0);

    // Accept after expiry -> 409 OFFER_EXPIRED with NO DB mutations.
    const lateAccept = await request(app)
      .post(`/api/riders/${rider.id}/offers/${dispatched.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(lateAccept.status).toBe(409);
    expect(lateAccept.body.error.code).toBe('OFFER_EXPIRED');

    const offerRow = await pool.query<{ status: string; responded_at: Date | null }>(
      'SELECT status, responded_at FROM offers WHERE id = $1',
      [dispatched.offerId],
    );
    expect(offerRow.rows[0]!.status).toBe('PENDING');
    expect(offerRow.rows[0]!.responded_at).toBeNull();

    const orderRow = await pool.query<{ rider_id: string | null }>(
      'SELECT rider_id FROM orders WHERE id = $1',
      [orderId],
    );
    expect(orderRow.rows[0]!.rider_id).toBeNull();
  });

  it('Race 4: offer timeout expires offer and moves the order to the next rider', async () => {
    const clock = new FakeClock(new Date('2026-12-21T12:30:00.000Z'));
    const scheduler = new RecordingScheduler();
    const { dispatchService } = buildHarness(clock, scheduler);

    const isoRestRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('restaurant', 'TO Rest', $1) RETURNING id`,
      [`to-rest-${crypto.randomUUID()}@test.local`],
    );
    const isoRestId = isoRestRes.rows[0]!.id;
    createdUserIds.push(isoRestId);
    await pool.query(
      `INSERT INTO restaurants (id, name, location)
       VALUES ($1, 'TO Bistro', ST_SetSRID(ST_MakePoint(80.1, 15.2), 4326)::geography)`,
      [isoRestId],
    );

    const rider1 = await seedRider(15.2005, 80.1005, 2, clock.now()); // closer
    const rider2 = await seedRider(15.205, 80.105, 2, clock.now()); // farther

    const orderRes = await pool.query<{ id: string }>(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, payment_status, total, items,
         delivery_location, idempotency_key, request_hash, ready_at
       )
       VALUES (
         $1, $2, 'READY', 'PAID', 25.00, '[{"name":"Curry","price":25,"quantity":1}]'::jsonb,
         ST_SetSRID(ST_MakePoint(80.11, 15.21), 4326)::geography, $3, $4, now()
       )
       RETURNING id`,
      [customerId, isoRestId, `to-${crypto.randomUUID()}`, crypto.randomUUID()],
    );
    const orderId = orderRes.rows[0]!.id;
    createdOrderIds.push(orderId);

    const first = await dispatchService.dispatchOrder({
      orderId,
      attempt: 1,
      excludedRiderIds: [],
    });
    expect(first.kind).toBe('offered');
    if (first.kind !== 'offered') throw new Error('expected offer');
    expect(first.riderId).toBe(rider1.id);
    expect(scheduler.timeouts).toHaveLength(1);

    // Advance past offer TTL and fire timeout handler.
    clock.advanceMs(31_000);
    scheduler.clear();
    const timeoutRes = await dispatchService.handleOfferTimeout({
      offerId: first.offerId,
      orderId,
      riderId: rider1.id,
    });
    expect(timeoutRes.kind).toBe('expired');
    expect(scheduler.dispatched).toHaveLength(1);
    expect(scheduler.dispatched[0]!.payload.excludedRiderIds).toContain(rider1.id);

    // Run re-enqueued dispatch -> must move to rider 2!
    const second = await dispatchService.dispatchOrder(scheduler.dispatched[0]!.payload);
    expect(second.kind).toBe('offered');
    if (second.kind !== 'offered') throw new Error('expected second offer');
    expect(second.riderId).toBe(rider2.id);

    const offerStatuses = await pool.query<{ rider_id: string; status: string }>(
      'SELECT rider_id, status FROM offers WHERE order_id = $1 ORDER BY created_at ASC',
      [orderId],
    );
    expect(offerStatuses.rows).toEqual([
      { rider_id: rider1.id, status: 'EXPIRED' },
      { rider_id: rider2.id, status: 'PENDING' },
    ]);
  });
});

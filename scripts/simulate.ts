import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { systemClock } from '../src/modules/common/clock.js';
import { createDbPool, waitForDatabase } from '../src/modules/common/db.js';
import { createLogger } from '../src/modules/common/logger.js';
import { runPendingMigrations } from '../src/modules/common/migrations.js';
import { resolveTestDatabaseUrl } from '../src/modules/common/test-db-guard.js';
import { PgAuthRepository } from '../src/modules/auth/repository.js';
import { AuthService } from '../src/modules/auth/service.js';
import { PgOrdersRepository } from '../src/modules/orders/repository.js';
import { OrderService } from '../src/modules/orders/service.js';
import { PgPaymentsRepository } from '../src/modules/payments/repository.js';
import { PaymentService } from '../src/modules/payments/service.js';
import { buildSignatureHeader } from '../src/modules/payments/signature.js';
import { InProcessTrackingBus } from '../src/modules/tracking/bus.js';
import { PgTrackingRepository, TrackingService } from '../src/modules/tracking/service.js';
import { createWorker } from '../src/worker.js';

function getNumArg(name: string, fallback: number): number {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1]) {
    const val = Number(process.argv[idx + 1]);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return fallback;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

interface SimRider {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
}

interface SimActor {
  id: string;
  token: string;
}

async function main(): Promise<void> {
  const riderCount = getNumArg('riders', 100);
  const orderCount = getNumArg('orders', 300);
  const durationSec = getNumArg('duration-sec', 120);
  const concurrency = Number(process.env['DISPATCH_WORKER_CONCURRENCY'] ?? 10);
  const pollIntervalSec = Number(process.env['PGBOSS_POLL_INTERVAL_SECONDS'] ?? 0.5);
  const riderCapacity = 2;

  const testDbUrl = resolveTestDatabaseUrl();
  const logger = createLogger(process.env['SIM_LOG_LEVEL'] ?? 'warn');
  const jwtSecret = `sim-jwt-${crypto.randomUUID()}`;
  const webhookSecret = `sim-whsec-${crypto.randomUUID()}`;

  const pool = createDbPool({
    connectionString: testDbUrl,
    max: Number(process.env['SIM_POOL_MAX'] ?? 12),
    logger,
  });

  await waitForDatabase(pool, { maxRetries: 6, baseDelayMs: 500, logger });
  await runPendingMigrations(pool, logger);

  const trackingBus = new InProcessTrackingBus();
  const trackingService = new TrackingService(new PgTrackingRepository(pool), trackingBus, {
    clock: systemClock,
  });

  const worker = createWorker({
    pool,
    databaseUrlDirect: testDbUrl,
    logger,
    clock: systemClock,
    dispatchRadiusKm: Number(process.env['DISPATCH_RADIUS_KM'] ?? 5),
    dispatchRadiusMaxKm: Number(process.env['DISPATCH_RADIUS_MAX_KM'] ?? 10),
    dispatchWorkerConcurrency: concurrency,
    pgBossPollIntervalSeconds: pollIntervalSec,
    onLocationsFlushed: (pings) => {
      void trackingService.handleLocationsFlushed(pings).catch(() => {});
    },
  });
  await worker.start();

  const authService = new AuthService(new PgAuthRepository(pool), {
    jwtSecret,
    jwtExpiresIn: '24h',
  });
  const ordersService = new OrderService(new PgOrdersRepository(pool), {
    requirePaymentForAccept: true,
    logger,
    onStatusChanged: (orderId, from, to, role) => {
      trackingService.emitStatusChanged(orderId, from, to, role);
    },
    onOrderReady: async (orderId) => {
      await worker.scheduler.enqueueDispatchOrder({
        orderId,
        attempt: 1,
        excludedRiderIds: [],
      });
    },
  });
  const paymentsService = new PaymentService(new PgPaymentsRepository(pool), {
    webhookSecret,
    replayWindowSeconds: 300,
    clock: systemClock,
    onOrderAccepted: (orderId) => {
      trackingService.emitStatusChanged(orderId, 'PLACED', 'ACCEPTED', 'system');
    },
  });

  const app = createApp({
    logger,
    jwtSecret,
    checkDb: async () => true,
    authService,
    ordersService,
    paymentsService,
    locationBuffer: worker.locationBuffer,
    dispatchService: worker.dispatchService,
    trackingService,
    evalMode: true,
    evalPool: pool,
    clock: systemClock,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const createdOrderIds: string[] = [];
  let createdActorIds: string[] = [];
  const doubleAssignments: string[] = [];
  const seenAcceptedOrderIds = new Map<string, string>();
  const riderActiveCounts = new Map<string, number>();
  let maxRiderLoadObserved = 0;
  let errors = 0;
  let deliveredCount = 0;
  let acceptedOfferCount = 0;

  try {
    const startCenter = { lat: 12.9716, lng: 77.5946 };
    console.log(
      `Simulator starting: ${riderCount} riders (cap=${riderCapacity}), ${orderCount} orders over ${durationSec}s (dispatchConcurrency=${concurrency}, poll=${pollIntervalSec}s)`,
    );

    const actorsRes = await fetchJson<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: SimActor[];
      customers: SimActor[];
    }>(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: riderCount,
        restaurants: 10,
        customers: 30,
        near: startCenter,
        rider_capacity: riderCapacity,
      }),
    });

    if (actorsRes.status !== 201) {
      throw new Error(`Failed to create eval actors: HTTP ${actorsRes.status}`);
    }

    const riders: SimRider[] = actorsRes.body.riders.map((r) => ({
      ...r,
      lat: startCenter.lat + (Math.random() - 0.5) * 0.02,
      lng: startCenter.lng + (Math.random() - 0.5) * 0.02,
    }));
    const restaurants = actorsRes.body.restaurants;
    const customers = actorsRes.body.customers;

    createdActorIds = [
      ...riders.map((r) => r.id),
      ...restaurants.map((r) => r.id),
      ...customers.map((c) => c.id),
    ];

    const riderById = new Map(riders.map((r) => [r.id, r]));
    const activeOrderMeta = new Map<string, { riderId: string; status: string }>();
    let stopped = false;

    // 1. All 100 riders ping every 5s along random walk paths.
    const pingLoop = setInterval(() => {
      if (stopped) return;
      for (const r of riders) {
        r.lat += (Math.random() - 0.5) * 0.001;
        r.lng += (Math.random() - 0.5) * 0.001;
        void fetch(`${baseUrl}/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${r.token}`,
          },
          body: JSON.stringify({ lat: r.lat, lng: r.lng }),
        }).catch(() => {
          errors += 1;
        });
      }
    }, 5_000);

    // 2. Riders poll GET /api/riders/:id/offers in batches, auto-accept, pick up, and deliver.
    let polling = false;
    const pollOffersLoop = setInterval(() => {
      if (stopped || polling) return;
      polling = true;
      void (async () => {
        try {
          const res = await pool.query<{ id: string; order_id: string; rider_id: string }>(
            `SELECT id, order_id, rider_id
             FROM offers
             WHERE status = 'PENDING' AND expires_at > now() AND rider_id = ANY($1::uuid[])`,
            [riders.map((r) => r.id)],
          );

          const ridersWithOffers = Array.from(new Set(res.rows.map((o) => o.rider_id)));
          await Promise.all(
            ridersWithOffers.map(async (riderId) => {
              const rider = riderById.get(riderId);
              if (!rider) return;

              const inbox = await fetchJson<{
                offers: Array<{ offer_id: string; order_id: string }>;
              }>(`${baseUrl}/api/riders/${rider.id}/offers`, {
                headers: { Authorization: `Bearer ${rider.token}` },
              });
              if (inbox.status !== 200) return;

              for (const offer of inbox.body.offers) {
                const accept = await fetchJson<{
                  order_id: string;
                  rider_id: string;
                  idempotent?: boolean;
                }>(`${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${rider.token}` },
                });
                if (accept.status === 200 && !accept.body.idempotent) {
                  acceptedOfferCount += 1;
                  const prevOwner = seenAcceptedOrderIds.get(offer.order_id);
                  if (prevOwner && prevOwner !== rider.id) {
                    doubleAssignments.push(offer.order_id);
                  }
                  seenAcceptedOrderIds.set(offer.order_id, rider.id);

                  const load = (riderActiveCounts.get(rider.id) ?? 0) + 1;
                  riderActiveCounts.set(rider.id, load);
                  if (load > maxRiderLoadObserved) {
                    maxRiderLoadObserved = load;
                  }
                  activeOrderMeta.set(offer.order_id, { riderId: rider.id, status: 'READY' });

                  // Drive rider state machine shortly after accept so capacity circulates realistically.
                  setTimeout(() => {
                    void (async () => {
                      const pickup = await fetch(`${baseUrl}/api/orders/${offer.order_id}/status`, {
                        method: 'POST',
                        headers: {
                          'Content-Type': 'application/json',
                          Authorization: `Bearer ${rider.token}`,
                        },
                        body: JSON.stringify({ status: 'PICKED_UP' }),
                      });
                      if (!pickup.ok) return;

                      await new Promise((resolve) => setTimeout(resolve, 1_500));
                      const deliver = await fetch(`${baseUrl}/api/orders/${offer.order_id}/status`, {
                        method: 'POST',
                        headers: {
                          'Content-Type': 'application/json',
                          Authorization: `Bearer ${rider.token}`,
                        },
                        body: JSON.stringify({ status: 'DELIVERED' }),
                      });
                      if (deliver.ok) {
                        deliveredCount += 1;
                        riderActiveCounts.set(
                          rider.id,
                          Math.max(0, (riderActiveCounts.get(rider.id) ?? 1) - 1),
                        );
                        activeOrderMeta.delete(offer.order_id);
                      }
                    })().catch(() => {
                      errors += 1;
                    });
                  }, 400);
                }
              }
            }),
          );
        } catch {
          errors += 1;
        } finally {
          polling = false;
        }
      })();
    }, 600);

    // 3. Emit orderCount orders spread evenly over durationSec.
    const intervalMs = Math.max(50, Math.floor((durationSec * 1_000) / orderCount));
    const startedAt = Date.now();
    const orderPromises: Promise<void>[] = [];

    for (let i = 0; i < orderCount; i += 1) {
      const targetAt = startedAt + i * intervalMs;
      const waitMs = targetAt - Date.now();
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }

      const customer = customers[i % customers.length]!;
      const restaurant = restaurants[i % restaurants.length]!;

      const p = (async () => {
        const createRes = await fetchJson<{ id: string; total: number }>(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${customer.token}`,
            'Idempotency-Key': `sim-${i}-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            restaurant_id: restaurant.id,
            items: [{ name: 'Combo Meal', price: 12.5, qty: 1 }],
            lat: startCenter.lat + (Math.random() - 0.5) * 0.02,
            lng: startCenter.lng + (Math.random() - 0.5) * 0.02,
          }),
        });
        if (createRes.status !== 201) {
          errors += 1;
          return;
        }
        const orderId = createRes.body.id;
        createdOrderIds.push(orderId);

        // Pay via signed webhook -> auto-transitions PLACED -> ACCEPTED.
        const rawWebhook = Buffer.from(
          JSON.stringify({
            id: `sim_evt_${orderId}`,
            type: 'payment.succeeded',
            data: { order_id: orderId, amount: createRes.body.total },
          }),
          'utf8',
        );
        const sig = buildSignatureHeader(webhookSecret, Math.floor(Date.now() / 1000), rawWebhook);
        const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
          body: rawWebhook,
        });
        if (!payRes.ok) {
          errors += 1;
          return;
        }

        // Restaurant marks READY -> enqueues dispatch-order.
        const readyRes = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${restaurant.token}`,
          },
          body: JSON.stringify({ status: 'READY' }),
        });
        if (!readyRes.ok) {
          errors += 1;
        }
      })().catch(() => {
        errors += 1;
      });

      orderPromises.push(p);
    }

    await Promise.all(orderPromises);

    // Wait up to 45s for remaining offers to dispatch, accept, and deliver.
    const drainDeadline = Date.now() + 45_000;
    while (Date.now() < drainDeadline && deliveredCount < createdOrderIds.length) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }

    stopped = true;
    clearInterval(pingLoop);
    clearInterval(pollOffersLoop);

    // Query real dispatch latency percentiles and double-assignment check from Postgres.
    const latencyRes = await pool.query<{
      order_id: string;
      ready_to_offer_ms: number | null;
      ready_to_accept_ms: number | null;
    }>(
      `SELECT
         o.id AS order_id,
         EXTRACT(EPOCH FROM (MIN(e_off.at) - o.ready_at)) * 1000 AS ready_to_offer_ms,
         EXTRACT(EPOCH FROM (MIN(e_acc.at) - o.ready_at)) * 1000 AS ready_to_accept_ms
       FROM orders o
       LEFT JOIN order_events e_off ON e_off.order_id = o.id AND e_off.type = 'OFFER_CREATED'
       LEFT JOIN order_events e_acc ON e_acc.order_id = o.id AND e_acc.type = 'OFFER_ACCEPTED'
       WHERE o.id = ANY($1::uuid[])
       GROUP BY o.id, o.ready_at`,
      [createdOrderIds],
    );

    const offerLatencies = latencyRes.rows
      .map((r) => (r.ready_to_offer_ms !== null ? Number(r.ready_to_offer_ms) : null))
      .filter((v): v is number => v !== null && v >= 0)
      .sort((a, b) => a - b);

    const acceptLatencies = latencyRes.rows
      .map((r) => (r.ready_to_accept_ms !== null ? Number(r.ready_to_accept_ms) : null))
      .filter((v): v is number => v !== null && v >= 0)
      .sort((a, b) => a - b);

    const dbDupRes = await pool.query<{ order_id: string; cnt: string }>(
      `SELECT order_id, COUNT(*)::text AS cnt
       FROM offers
       WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED'
       GROUP BY order_id
       HAVING COUNT(*) > 1`,
      [createdOrderIds],
    );

    console.log('\n=== SIMULATION SUMMARY ===');
    console.log(`Orders created:        ${createdOrderIds.length} / ${orderCount}`);
    console.log(`Offers offered:        ${offerLatencies.length}`);
    console.log(`Offers accepted:       ${acceptedOfferCount}`);
    console.log(`Orders delivered:      ${deliveredCount}`);
    console.log(`Errors:                ${errors}`);
    console.log(`Double assignments:    ${doubleAssignments.length} (DB check: ${dbDupRes.rows.length})`);
    console.log(`Max rider load seen:   ${maxRiderLoadObserved} (capacity limit: ${riderCapacity})`);
    console.log(
      `READY -> offer (ms):   p50=${percentile(offerLatencies, 50)} p95=${percentile(offerLatencies, 95)} max=${Math.round(offerLatencies.at(-1) ?? 0)}`,
    );
    console.log(
      `READY -> accept (ms):  p50=${percentile(acceptLatencies, 50)} p95=${percentile(acceptLatencies, 95)} max=${Math.round(acceptLatencies.at(-1) ?? 0)}`,
    );

    if (doubleAssignments.length > 0 || dbDupRes.rows.length > 0) {
      throw new Error('Simulation detected double assignment!');
    }
    if (maxRiderLoadObserved > riderCapacity) {
      throw new Error(`Rider exceeded capacity: ${maxRiderLoadObserved} > ${riderCapacity}`);
    }
  } finally {
    if (createdOrderIds.length > 0) {
      await pool.query(
        'DELETE FROM processed_events WHERE order_id = ANY($1::uuid[])',
        [createdOrderIds],
      );
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [createdOrderIds]);
    }
    if (createdActorIds.length > 0) {
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdActorIds]);
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await worker.stop();
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error('Simulation failed:', err);
  process.exit(1);
});

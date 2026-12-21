import http from 'node:http';
import crypto from 'node:crypto';
import 'dotenv/config';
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
import { InProcessTrackingBus } from '../src/modules/tracking/bus.js';
import { PgTrackingRepository, TrackingService } from '../src/modules/tracking/service.js';
import { createWorker } from '../src/worker.js';

async function main() {
  const testDbUrl = resolveTestDatabaseUrl();
  const logger = createLogger('warn');
  const jwtSecret = 'demo-verify-jwt-secret-1234567890';
  const webhookSecret = 'whsec_demo_verify_123';

  const pool = createDbPool({ connectionString: testDbUrl, max: 6, logger });
  await waitForDatabase(pool, { maxRetries: 6, baseDelayMs: 500, logger });
  await runPendingMigrations(pool, logger);

  const bus = new InProcessTrackingBus();
  const trackingService = new TrackingService(new PgTrackingRepository(pool), bus, {
    clock: systemClock,
  });

  const worker = createWorker({
    pool,
    databaseUrlDirect: testDbUrl,
    logger,
    clock: systemClock,
    dispatchRadiusKm: 5,
    dispatchRadiusMaxKm: 10,
    dispatchWorkerConcurrency: 4,
    pgBossPollIntervalSeconds: 1,
    onLocationsFlushed: (pings) => {
      void trackingService.handleLocationsFlushed(pings);
    },
  });
  await worker.start();

  const ordersService = new OrderService(new PgOrdersRepository(pool), {
    requirePaymentForAccept: true,
    logger,
    onStatusChanged: (id, from, to, role) => trackingService.emitStatusChanged(id, from, to, role),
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
    onOrderAccepted: (id) => trackingService.emitStatusChanged(id, 'PLACED', 'ACCEPTED', 'system'),
  });

  const app = createApp({
    logger,
    jwtSecret,
    checkDb: async () => true,
    authService: new AuthService(new PgAuthRepository(pool), { jwtSecret, jwtExpiresIn: '24h' }),
    ordersService,
    paymentsService,
    locationBuffer: worker.locationBuffer,
    dispatchService: worker.dispatchService,
    trackingService,
    evalMode: true,
    evalPool: pool,
    webhookSecret,
    corsOrigins: ['http://localhost:3001'],
    clock: systemClock,
  });

  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  const createdUsers: string[] = [];
  let orderId = '';

  const call = async (method: string, path: string, token?: string, body?: unknown, extraHeaders?: Record<string, string>) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(extraHeaders ?? {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  try {
    // 1. Create demo actors
    const actors = await call('POST', '/api/eval/actors', undefined, {
      riders: 3,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    console.log(`1. POST /api/eval/actors -> ${actors.status} (riders=${actors.json.riders.length}, rest=${actors.json.restaurants.length}, cust=${actors.json.customers.length})`);
    const customer = actors.json.customers[0];
    const restaurant = actors.json.restaurants[0];
    const riders = actors.json.riders as Array<{ id: string; token: string }>;
    createdUsers.push(customer.id, restaurant.id, ...riders.map((r) => r.id));

    // 2. Place order
    const created = await call(
      'POST',
      '/api/orders',
      customer.token,
      {
        restaurant_id: restaurant.id,
        items: [{ name: 'Margherita Pizza', price: 12.5, quantity: 2 }],
        delivery_location: { lat: 12.9896, lng: 77.5946 },
      },
      { 'Idempotency-Key': crypto.randomUUID() },
    );
    orderId = created.json.id;
    console.log(`2. POST /api/orders -> ${created.status} (id=${orderId.slice(0, 8)}, status=${created.json.status}, total=${created.json.total})`);

    // 3. Accept before pay -> expect 409 PAYMENT_REQUIRED
    const earlyAccept = await call('POST', `/api/orders/${orderId}/status`, restaurant.token, { status: 'ACCEPTED' });
    console.log(`3. Restaurant ACCEPT before pay -> ${earlyAccept.status} (${earlyAccept.json.error?.code})`);

    // 4. Pay via /api/dev/mock-payment
    const paid = await call('POST', '/api/dev/mock-payment', customer.token, { order_id: orderId });
    console.log(`4. POST /api/dev/mock-payment -> ${paid.status} (payment_status=${paid.json.payment_status}, status=${paid.json.status})`);

    // 5. Restaurant marks READY (enqueues dispatch-order)
    const ready = await call('POST', `/api/orders/${orderId}/status`, restaurant.token, { status: 'READY' });
    console.log(`5. Restaurant mark READY -> ${ready.status} (status=${ready.json.status})`);

    // 6. Poll rider offers until one rider receives an offer
    let winningRider: { id: string; token: string } | null = null;
    let offerId = '';
    for (let attempt = 0; attempt < 20 && !offerId; attempt += 1) {
      for (const r of riders) {
        const inbox = await call('GET', `/api/riders/${r.id}/offers`, r.token);
        if (inbox.json.offers?.length > 0) {
          winningRider = r;
          offerId = inbox.json.offers[0].offer_id;
          break;
        }
      }
      if (!offerId) await new Promise((r) => setTimeout(r, 500));
    }
    if (!winningRider || !offerId) throw new Error('No rider received offer within 10s');
    console.log(`6. GET /api/riders/:id/offers -> offer ${offerId.slice(0, 8)} received by rider ${winningRider.id.slice(0, 8)}`);

    // 7. Rider accepts offer
    const accepted = await call('POST', `/api/riders/${winningRider.id}/offers/${offerId}/accept`, winningRider.token);
    console.log(`7. Rider accept offer -> ${accepted.status} (status=${accepted.json.status})`);

    // 8. Rider simulates movement ping + flush
    const ping = await call('POST', `/api/riders/${winningRider.id}/location`, winningRider.token, { lat: 12.978, lng: 77.5946 });
    await worker.locationBuffer.flush();
    console.log(`8. POST /api/riders/:id/location -> ${ping.status} (flushed)`);

    // 9. Rider picks up
    const pickedUp = await call('POST', `/api/orders/${orderId}/status`, winningRider.token, { status: 'PICKED_UP' });
    console.log(`9. Rider PICKED_UP -> ${pickedUp.status} (status=${pickedUp.json.status})`);

    // 10. Rider delivers
    const delivered = await call('POST', `/api/orders/${orderId}/status`, winningRider.token, { status: 'DELIVERED' });
    console.log(`10. Rider DELIVERED -> ${delivered.status} (status=${delivered.json.status})`);
  } finally {
    if (orderId) {
      await pool.query('DELETE FROM processed_events WHERE order_id = $1', [orderId]);
      await pool.query('DELETE FROM orders WHERE id = $1', [orderId]);
    }
    if (createdUsers.length > 0) {
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUsers]);
    }
    await new Promise<void>((r) => server.close(() => r()));
    await worker.stop();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Demo flow failed:', err);
  process.exit(1);
});

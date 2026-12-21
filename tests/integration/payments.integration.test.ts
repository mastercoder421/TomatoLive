import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { systemClock } from '../../src/modules/common/clock.js';
import { createDbPool, waitForDatabase, type DbPool } from '../../src/modules/common/db.js';
import { createLogger } from '../../src/modules/common/logger.js';
import { runPendingMigrations } from '../../src/modules/common/migrations.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';
import { PgAuthRepository } from '../../src/modules/auth/repository.js';
import { AuthService } from '../../src/modules/auth/service.js';
import { PgOrdersRepository } from '../../src/modules/orders/repository.js';
import { OrderService } from '../../src/modules/orders/service.js';
import { PgPaymentsRepository } from '../../src/modules/payments/repository.js';
import { PaymentService } from '../../src/modules/payments/service.js';
import { buildSignatureHeader } from '../../src/modules/payments/signature.js';

import { resolveTestDatabaseUrl } from '../../src/modules/common/test-db-guard.js';

describe('payments integration (real Postgres)', () => {
  const jwtSecret = 'integration-test-jwt-secret-123456';
  const webhookSecret = 'whsec_integration_test_secret';
  let pool: DbPool;
  let customerId: string;
  let restaurantId: string;
  let customerToken: string;
  let restaurantToken: string;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    const testDbUrl = resolveTestDatabaseUrl();
    const logger = createLogger('silent');
    pool = createDbPool({ connectionString: testDbUrl, max: 10, logger });
    await waitForDatabase(pool, { maxRetries: 6, baseDelayMs: 500, logger });
    await runPendingMigrations(pool, logger);
    const cRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('customer', 'Pay Customer', $1) RETURNING id`,
      [`pay-cust-${crypto.randomUUID()}@test.local`],
    );
    customerId = cRes.rows[0]!.id;

    const rRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('restaurant', 'Pay Rest', $1) RETURNING id`,
      [`pay-rest-${crypto.randomUUID()}@test.local`],
    );
    restaurantId = rRes.rows[0]!.id;
    await pool.query(
      `INSERT INTO restaurants (id, name, location)
       VALUES ($1, 'Pay Bistro', ST_SetSRID(ST_MakePoint(77.5946, 12.9716), 4326)::geography)`,
      [restaurantId],
    );

    customerToken = signAccessToken({ id: customerId, role: 'customer' }, jwtSecret);
    restaurantToken = signAccessToken({ id: restaurantId, role: 'restaurant' }, jwtSecret);

    app = createApp({
      logger,
      jwtSecret,
      checkDb: async () => true,
      authService: new AuthService(new PgAuthRepository(pool), {
        jwtSecret,
        jwtExpiresIn: '24h',
      }),
      ordersService: new OrderService(new PgOrdersRepository(pool), {
        requirePaymentForAccept: true,
      }),
      paymentsService: new PaymentService(new PgPaymentsRepository(pool), {
        webhookSecret,
        replayWindowSeconds: 300,
        clock: systemClock,
      }),
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        'DELETE FROM processed_events WHERE order_id IN (SELECT id FROM orders WHERE customer_id = $1 OR restaurant_id = $2)',
        [customerId, restaurantId],
      );
      await pool.query(
        'DELETE FROM orders WHERE customer_id = $1 OR restaurant_id = $2',
        [customerId, restaurantId],
      );
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [
        [customerId, restaurantId],
      ]);
      await pool.end();
    }
  });

  it('deduplicates concurrent identical webhooks and blocks accept before payment', async () => {
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `pay-${crypto.randomUUID()}`)
      .send({
        restaurant_id: restaurantId,
        items: [{ name: 'Idli', price: 5.25, qty: 2 }],
        lat: 12.975,
        lng: 77.6,
      });

    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.id as string;
    const total = orderRes.body.total as number;

    const beforePay = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(beforePay.status).toBe(409);
    expect(beforePay.body.error.code).toBe('PAYMENT_REQUIRED');

    const rawBody = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: total },
    });
    const sig = buildSignatureHeader(
      webhookSecret,
      Math.floor(Date.now() / 1000),
      Buffer.from(rawBody, 'utf8'),
    );

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', sig)
          .send(rawBody),
      ),
    );

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    expect(results.filter((r) => r.body.duplicate === true)).toHaveLength(4);
  });
});

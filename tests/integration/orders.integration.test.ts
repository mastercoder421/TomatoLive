import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createDbPool, waitForDatabase, type DbPool } from '../../src/modules/common/db.js';
import { createLogger } from '../../src/modules/common/logger.js';
import { runPendingMigrations } from '../../src/modules/common/migrations.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';
import { PgAuthRepository } from '../../src/modules/auth/repository.js';
import { AuthService } from '../../src/modules/auth/service.js';
import { PgOrdersRepository } from '../../src/modules/orders/repository.js';
import { OrderService } from '../../src/modules/orders/service.js';

import { resolveTestDatabaseUrl } from '../../src/modules/common/test-db-guard.js';

describe('orders integration (real Postgres)', () => {
  const jwtSecret = 'integration-test-jwt-secret-123456';
  let pool: DbPool;
  let customerId: string;
  let restaurantId: string;
  let customerToken: string;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    const testDbUrl = resolveTestDatabaseUrl();
    const logger = createLogger('silent');
    pool = createDbPool({ connectionString: testDbUrl, max: 10, logger });
    await waitForDatabase(pool, { maxRetries: 6, baseDelayMs: 500, logger });
    await runPendingMigrations(pool, logger);
    const cRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('customer', 'Int Customer', $1) RETURNING id`,
      [`cust-${crypto.randomUUID()}@test.local`],
    );
    customerId = cRes.rows[0]!.id;

    const rRes = await pool.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('restaurant', 'Int Rest', $1) RETURNING id`,
      [`rest-${crypto.randomUUID()}@test.local`],
    );
    restaurantId = rRes.rows[0]!.id;
    await pool.query(
      `INSERT INTO restaurants (id, name, location)
       VALUES ($1, 'Test Bistro', ST_SetSRID(ST_MakePoint(77.5946, 12.9716), 4326)::geography)`,
      [restaurantId],
    );

    customerToken = signAccessToken({ id: customerId, role: 'customer' }, jwtSecret);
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
    });
  });

  afterAll(async () => {
    if (pool) {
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

  it('creates exactly one order under 20 concurrent identical requests', async () => {
    const key = `idem-${crypto.randomUUID()}`;
    const body = {
      restaurant_id: restaurantId,
      items: [{ name: 'Dosa', price: 7.5, qty: 2 }],
      lat: 12.975,
      lng: 77.6,
    };

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', key)
          .send(body),
      ),
    );

    expect(responses.every((r) => r.status === 201)).toBe(true);
    const ids = new Set(responses.map((r) => r.body.id as string));
    expect(ids.size).toBe(1);
    expect(responses[0]!.body.total).toBe(15);

    const countRes = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
      [customerId, key],
    );
    expect(Number(countRes.rows[0]!.count)).toBe(1);
  });
});

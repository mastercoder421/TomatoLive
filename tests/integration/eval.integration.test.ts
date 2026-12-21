import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { systemClock } from '../../src/modules/common/clock.js';
import { createDbPool, waitForDatabase, type DbPool } from '../../src/modules/common/db.js';
import { createLogger } from '../../src/modules/common/logger.js';
import { runPendingMigrations } from '../../src/modules/common/migrations.js';
import { resolveTestDatabaseUrl } from '../../src/modules/common/test-db-guard.js';
import { PgAuthRepository } from '../../src/modules/auth/repository.js';
import { AuthService } from '../../src/modules/auth/service.js';

const JWT_SECRET = 'integration-eval-jwt-secret-123456';

describe('eval hook integration (real Postgres + PostGIS)', () => {
  let pool: DbPool;
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    const logger = createLogger('silent');
    pool = createDbPool({ connectionString: resolveTestDatabaseUrl(), max: 5, logger });
    await waitForDatabase(pool, { maxRetries: 6, baseDelayMs: 500, logger });
    await runPendingMigrations(pool, logger);
  });

  afterAll(async () => {
    if (pool) {
      if (createdUserIds.length > 0) {
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
      }
      await pool.end();
    }
  });

  it('returns 404 when EVAL_MODE is false', async () => {
    const app = createApp({
      logger: createLogger('silent'),
      jwtSecret: JWT_SECRET,
      checkDb: async () => true,
      authService: new AuthService(new PgAuthRepository(pool), {
        jwtSecret: JWT_SECRET,
        jwtExpiresIn: '24h',
      }),
      evalMode: false,
      evalPool: pool,
    });

    const res = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });

    expect(res.status).toBe(404);
  });

  it('creates actors matching exact response shape, ONLINE riders with last_seen, and >=24h tokens', async () => {
    const app = createApp({
      logger: createLogger('silent'),
      jwtSecret: JWT_SECRET,
      checkDb: async () => true,
      authService: new AuthService(new PgAuthRepository(pool), {
        jwtSecret: JWT_SECRET,
        jwtExpiresIn: '24h',
      }),
      evalMode: true,
      evalPool: pool,
      clock: systemClock,
    });

    const res = await request(app).post('/api/eval/actors').send({
      riders: 3,
      restaurants: 2,
      customers: 2,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 3,
    });

    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(res.body.riders).toHaveLength(3);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(2);

    for (const r of res.body.riders as Array<{ id: string; token: string; capacity: number }>) {
      expect(Object.keys(r).sort()).toEqual(['capacity', 'id', 'token']);
      expect(r.capacity).toBe(3);
      createdUserIds.push(r.id);

      const decoded = jwt.verify(r.token, JWT_SECRET) as jwt.JwtPayload;
      expect(decoded.sub).toBe(r.id);
      expect(decoded['role']).toBe('rider');
      const ttlSeconds = (decoded.exp ?? 0) - (decoded.iat ?? 0);
      expect(ttlSeconds).toBeGreaterThanOrEqual(86_400);
    }

    for (const rest of res.body.restaurants as Array<{ id: string; token: string }>) {
      expect(Object.keys(rest).sort()).toEqual(['id', 'token']);
      createdUserIds.push(rest.id);
    }
    for (const cust of res.body.customers as Array<{ id: string; token: string }>) {
      expect(Object.keys(cust).sort()).toEqual(['id', 'token']);
      createdUserIds.push(cust.id);
    }

    const riderIds = (res.body.riders as Array<{ id: string }>).map((r) => r.id);
    const dbRiders = await pool.query<{
      id: string;
      status: string;
      capacity: number;
      last_seen: Date | null;
      has_location: boolean;
    }>(
      `SELECT id, status, capacity, last_seen, location IS NOT NULL AS has_location
       FROM riders
       WHERE id = ANY($1::uuid[])`,
      [riderIds],
    );
    expect(dbRiders.rows).toHaveLength(3);
    for (const row of dbRiders.rows) {
      expect(row.status).toBe('ONLINE');
      expect(row.capacity).toBe(3);
      expect(row.last_seen).not.toBeNull();
      expect(row.has_location).toBe(true);
    }
  });
});

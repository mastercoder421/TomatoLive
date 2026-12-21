import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/modules/common/clock.js';
import { createDbPool, waitForDatabase, type DbPool } from '../../src/modules/common/db.js';
import { createLogger } from '../../src/modules/common/logger.js';
import { runPendingMigrations } from '../../src/modules/common/migrations.js';
import { resolveTestDatabaseUrl } from '../../src/modules/common/test-db-guard.js';
import { LocationBuffer, sweepOfflineRiders } from '../../src/modules/riders/location-buffer.js';
import { PgRidersRepository } from '../../src/modules/riders/repository.js';

describe('riders integration (real Postgres + PostGIS)', () => {
  let pool: DbPool;
  let repo: PgRidersRepository;
  let riderIds: string[] = [];

  beforeAll(async () => {
    const logger = createLogger('silent');
    pool = createDbPool({ connectionString: resolveTestDatabaseUrl(), max: 5, logger });
    await waitForDatabase(pool, { maxRetries: 6, baseDelayMs: 500, logger });
    await runPendingMigrations(pool, logger);
    repo = new PgRidersRepository(pool);

    riderIds = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await pool.query<{ id: string }>(
        `INSERT INTO users (role, name, email) VALUES ('rider', $1, $2) RETURNING id`,
        [`Rider ${i}`, `rider-loc-${crypto.randomUUID()}@test.local`],
      );
      const id = res.rows[0]!.id;
      await pool.query(
        `INSERT INTO riders (id, status, capacity) VALUES ($1, 'OFFLINE', 2)`,
        [id],
      );
      riderIds.push(id);
    }
  });

  afterAll(async () => {
    if (pool) {
      if (riderIds.length > 0) {
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [riderIds]);
      }
      await pool.end();
    }
  });

  it('batches pings into one row per rider, downsamples history, queries nearest ONLINE, and sweeps offline via FakeClock', async () => {
    const [nearId, farId, staleId] = riderIds as [string, string, string];
    const clock = new FakeClock(new Date('2026-12-21T10:00:00.000Z'));
    const buffer = new LocationBuffer(repo, {
      clock,
      logger: createLogger('silent'),
      historyMinIntervalMs: 30_000,
    });

    // Near rider (~200m from 12.9716, 77.5946)
    buffer.enqueue(nearId, 12.973, 77.595);
    // Far rider (~4km away)
    buffer.enqueue(farId, 13.005, 77.595);
    // Stale rider (~100m away)
    buffer.enqueue(staleId, 12.972, 77.5946);
    await buffer.flush();

    // Another ping for nearId within 10s must NOT add a second history row.
    clock.advanceMs(10_000);
    buffer.enqueue(nearId, 12.9725, 77.595);
    buffer.enqueue(farId, 13.004, 77.595);
    await buffer.flush();

    const histCount = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM rider_location_history WHERE rider_id = $1',
      [nearId],
    );
    expect(Number(histCount.rows[0]!.count)).toBe(1);

    // Advance clock 65s from t=0: staleId (last_seen t=0) is >60s old -> OFFLINE; nearId/farId (t=10s) are 55s old -> ONLINE!
    clock.advanceMs(55_000);
    const swept = await sweepOfflineRiders(repo, { clock, staleThresholdMs: 60_000 });
    expect(swept).toContain(staleId);
    expect(swept).not.toContain(nearId);
    expect(swept).not.toContain(farId);

    const nearest = await repo.findNearestOnlineRiders(12.9716, 77.5946, 5_000, 10);
    const nearestIds = nearest.map((r) => r.id);
    expect(nearestIds).toContain(nearId);
    expect(nearestIds).toContain(farId);
    expect(nearestIds).not.toContain(staleId);
    expect(nearestIds.indexOf(nearId)).toBeLessThan(nearestIds.indexOf(farId));

    // A fresh ping brings staleId back ONLINE immediately.
    buffer.enqueue(staleId, 12.972, 77.5946);
    await buffer.flush();
    const backOnline = await repo.findNearestOnlineRiders(12.9716, 77.5946, 1_000, 10);
    expect(backOnline.map((r) => r.id)).toContain(staleId);
  });
});

import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { FakeClock } from '../src/modules/common/clock.js';
import { createLogger } from '../src/modules/common/logger.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import { AuthService } from '../src/modules/auth/service.js';
import { LocationBuffer, sweepOfflineRiders } from '../src/modules/riders/location-buffer.js';
import type { RidersRepository } from '../src/modules/riders/repository.js';
import type { RiderLocationPing } from '../src/modules/riders/types.js';
import { InMemoryAuthRepository } from './helpers/in-memory-auth-repo.js';

const JWT_SECRET = 'test-secret-for-riders-suite-123456';
const RIDER_1 = '11111111-1111-4111-8111-111111111111';
const RIDER_2 = '22222222-2222-4222-8222-222222222222';

function createMockRepo() {
  const calls: Array<{ pings: RiderLocationPing[]; history: RiderLocationPing[] }> = [];
  const repo: RidersRepository = {
    batchUpsertLocations: vi.fn(async (pings, history) => {
      calls.push({ pings, history });
      return pings.length;
    }),
    sweepOfflineRiders: vi.fn(async () => [RIDER_1]),
    findNearestOnlineRiders: vi.fn(async () => []),
  };
  return { repo, calls };
}

describe('riders location buffer & API', () => {
  it('coalesces multiple pings per rider into one batched flush and downsamples history to 30s', async () => {
    const clock = new FakeClock(new Date('2026-12-21T10:00:00.000Z'));
    const { repo, calls } = createMockRepo();
    const buffer = new LocationBuffer(repo, {
      clock,
      logger: createLogger('silent'),
      historyMinIntervalMs: 30_000,
    });

    buffer.enqueue(RIDER_1, 12.97, 77.59);
    clock.advanceMs(200);
    buffer.enqueue(RIDER_1, 12.98, 77.60); // latest wins!
    buffer.enqueue(RIDER_2, 12.95, 77.55);

    expect(buffer.getPendingCount()).toBe(2);
    const flushed1 = await buffer.flush();
    expect(flushed1).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.pings.find((p) => p.riderId === RIDER_1)?.lat).toBe(12.98);
    expect(calls[0]!.history).toHaveLength(2);

    // 10s later: location updates flush, history is downsampled (skipped)
    clock.advanceMs(10_000);
    buffer.enqueue(RIDER_1, 12.99, 77.61);
    await buffer.flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.pings).toHaveLength(1);
    expect(calls[1]!.history).toHaveLength(0);

    // 25s later (35s since last breadcrumb): history writes again
    clock.advanceMs(25_000);
    buffer.enqueue(RIDER_1, 13.0, 77.62);
    await buffer.flush();
    expect(calls[2]!.history).toHaveLength(1);
  });

  it('uses injectable clock for offline sweeper threshold (60s)', async () => {
    const clock = new FakeClock(new Date('2026-12-21T10:05:00.000Z'));
    const { repo } = createMockRepo();
    await sweepOfflineRiders(repo, { clock, staleThresholdMs: 60_000 });
    expect(repo.sweepOfflineRiders).toHaveBeenCalledWith(new Date('2026-12-21T10:04:00.000Z'));
  });

  it('enforces rider ownership on POST /api/riders/:id/location', async () => {
    const clock = new FakeClock();
    const { repo } = createMockRepo();
    const buffer = new LocationBuffer(repo, { clock, logger: createLogger('silent') });
    const app = createApp({
      logger: createLogger('silent'),
      jwtSecret: JWT_SECRET,
      checkDb: async () => true,
      authService: new AuthService(new InMemoryAuthRepository(), {
        jwtSecret: JWT_SECRET,
        jwtExpiresIn: '24h',
      }),
      locationBuffer: buffer,
    });

    const rider1Token = signAccessToken({ id: RIDER_1, role: 'rider' }, JWT_SECRET);

    const forbidden = await request(app)
      .post(`/api/riders/${RIDER_2}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: 12.97, lng: 77.59 });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');

    const ok = await request(app)
      .post(`/api/riders/${RIDER_1}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: 12.9716, lng: 77.5946 });
    expect(ok.status).toBe(202);
    expect(ok.body.rider_id).toBe(RIDER_1);
    expect(buffer.getPendingCount()).toBe(1);
  });
});

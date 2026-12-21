import http from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { FakeClock } from '../src/modules/common/clock.js';
import { createLogger } from '../src/modules/common/logger.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import { AuthService } from '../src/modules/auth/service.js';
import { InProcessTrackingBus } from '../src/modules/tracking/bus.js';
import { calculateEta, haversineMeters } from '../src/modules/tracking/eta.js';
import {
  TrackingService,
  type ActiveRiderOrderTarget,
  type TrackingOrderSnapshotRow,
  type TrackingRepository,
} from '../src/modules/tracking/service.js';
import { InMemoryAuthRepository } from './helpers/in-memory-auth-repo.js';

const JWT_SECRET = 'test-secret-for-tracking-suite-123456';
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const RIDER_ID = '44444444-4444-4444-8444-444444444444';
const ORDER_ID = '99999999-9999-4999-8999-999999999999';

function makeRepo(snapshot: TrackingOrderSnapshotRow, active: ActiveRiderOrderTarget[]): TrackingRepository {
  return {
    getOrderSnapshotRow: async (id) => (id === snapshot.order_id ? snapshot : null),
    getActiveOrdersForRiders: async (ids) => active.filter((o) => ids.includes(o.rider_id)),
  };
}

function parseSseBlock(chunk: string): Array<{ id?: string; event?: string; data?: string }> {
  const events: Array<{ id?: string; event?: string; data?: string }> = [];
  for (const block of chunk.split('\n\n')) {
    if (!block.trim() || block.startsWith(':')) continue;
    const evt: { id?: string; event?: string; data?: string } = {};
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) evt.id = line.slice(4);
      if (line.startsWith('event: ')) evt.event = line.slice(7);
      if (line.startsWith('data: ')) evt.data = line.slice(6);
    }
    if (evt.event || evt.data) events.push(evt);
  }
  return events;
}

describe('tracking SSE & ETA', () => {
  const servers: http.Server[] = [];

  afterAll(async () => {
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  it('calculates haversine ETA and strictly decreases as rider approaches next stop', () => {
    const dest = { lat: 12.9716, lng: 77.5946 };
    const farRider = { lat: 12.99, lng: 77.61 };
    const midRider = { lat: 12.98, lng: 77.602 };
    const nearRider = { lat: 12.972, lng: 77.595 };

    expect(haversineMeters(dest, dest)).toBe(0);
    const farEta = calculateEta(farRider, dest);
    const midEta = calculateEta(midRider, dest);
    const nearEta = calculateEta(nearRider, dest);

    expect(farEta.etaSeconds).toBeGreaterThan(midEta.etaSeconds);
    expect(midEta.etaSeconds).toBeGreaterThan(nearEta.etaSeconds);
    expect(nearEta.etaSeconds).toBeGreaterThanOrEqual(120); // 2 min handling floor
  });

  it('streams snapshot, status_changed, rider_location, throttled eta_updated via ?token=, supports Last-Event-ID, and cleans up listeners', async () => {
    const clock = new FakeClock(new Date('2026-12-21T10:00:00.000Z'));
    const bus = new InProcessTrackingBus(50);
    const snapshot: TrackingOrderSnapshotRow = {
      order_id: ORDER_ID,
      customer_id: CUSTOMER_ID,
      status: 'PICKED_UP',
      payment_status: 'PAID',
      rider_id: RIDER_ID,
      rider_lat: 12.99,
      rider_lng: 77.61,
      rest_lat: 12.98,
      rest_lng: 77.6,
      dest_lat: 12.9716,
      dest_lng: 77.5946,
    };
    const active: ActiveRiderOrderTarget[] = [
      {
        order_id: ORDER_ID,
        rider_id: RIDER_ID,
        status: 'PICKED_UP',
        rest_lat: 12.98,
        rest_lng: 77.6,
        dest_lat: 12.9716,
        dest_lng: 77.5946,
      },
    ];
    const trackingService = new TrackingService(makeRepo(snapshot, active), bus, {
      clock,
      etaThrottleMs: 5_000,
    });

    const app = createApp({
      logger: createLogger('silent'),
      jwtSecret: JWT_SECRET,
      checkDb: async () => true,
      authService: new AuthService(new InMemoryAuthRepository(), {
        jwtSecret: JWT_SECRET,
        jwtExpiresIn: '24h',
      }),
      trackingService,
      clock,
    });

    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as { port: number }).port;

    const ownerToken = signAccessToken({ id: CUSTOMER_ID, role: 'customer' }, JWT_SECRET);
    const otherToken = signAccessToken({ id: OTHER_CUSTOMER_ID, role: 'customer' }, JWT_SECRET);

    // Unauthorized customer must get 403.
    const forbiddenRes = await fetch(
      `http://127.0.0.1:${port}/api/orders/${ORDER_ID}/track?token=${otherToken}`,
    );
    expect(forbiddenRes.status).toBe(403);

    // Connect with ?token= query param.
    const controller = new AbortController();
    const res = await fetch(
      `http://127.0.0.1:${port}/api/orders/${ORDER_ID}/track?token=${ownerToken}`,
      { signal: controller.signal },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let collected = '';

    const readUntilCount = async (minEvents: number) => {
      while (parseSseBlock(collected).length < minEvents) {
        const { value, done } = await reader.read();
        if (done) break;
        collected += decoder.decode(value, { stream: true });
      }
      return parseSseBlock(collected);
    };

    // Event 1: snapshot on connect.
    const firstBatch = await readUntilCount(1);
    expect(firstBatch[0]!.event).toBe('snapshot');
    const snapData = JSON.parse(firstBatch[0]!.data!) as { status: string; timestamp: string };
    expect(snapData.status).toBe('PICKED_UP');
    expect(snapData.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Emit ping #1 (should trigger rider_location + eta_updated).
    await trackingService.handleLocationsFlushed([
      { riderId: RIDER_ID, lat: 12.99, lng: 77.61, recordedAt: clock.now() },
    ]);
    // Emit ping #2 only 2s later (should trigger rider_location, ETA THROTTLED).
    clock.advanceMs(2_000);
    await trackingService.handleLocationsFlushed([
      { riderId: RIDER_ID, lat: 12.982, lng: 77.603, recordedAt: clock.now() },
    ]);
    // Emit ping #3 after 6s total (rider closer -> ETA strictly decreases!).
    clock.advanceMs(4_000);
    await trackingService.handleLocationsFlushed([
      { riderId: RIDER_ID, lat: 12.974, lng: 77.596, recordedAt: clock.now() },
    ]);
    // Emit status_changed.
    trackingService.emitStatusChanged(ORDER_ID, 'PICKED_UP', 'DELIVERED', 'rider');

    // snapshot(1) + loc1(2) + eta1(3) + loc2(4) + loc3(5) + eta2(6) + status(7)
    const allEvents = await readUntilCount(7);
    const etaEvents = allEvents
      .filter((e) => e.event === 'eta_updated')
      .map((e) => JSON.parse(e.data!) as { eta_seconds: number; next_stop: string; timestamp: string });
    expect(etaEvents).toHaveLength(2);
    expect(etaEvents[0]!.next_stop).toBe('customer');
    expect(etaEvents[1]!.eta_seconds).toBeLessThan(etaEvents[0]!.eta_seconds);

    const lastSeenId = allEvents[2]!.id!;

    // Disconnect and verify listeners are cleaned up!
    controller.abort();
    await reader.cancel().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bus.getListenerCount(ORDER_ID)).toBe(0);

    // Reconnect with Last-Event-ID -> replays missed events after lastSeenId!
    const resumeController = new AbortController();
    const resumeRes = await fetch(
      `http://127.0.0.1:${port}/api/orders/${ORDER_ID}/track?token=${ownerToken}`,
      {
        headers: { 'Last-Event-ID': lastSeenId },
        signal: resumeController.signal,
      },
    );
    const resumeReader = resumeRes.body!.getReader();
    const chunk = await resumeReader.read();
    const replayed = parseSseBlock(decoder.decode(chunk.value));
    expect(replayed.some((e) => e.event === 'status_changed')).toBe(true);
    expect(replayed.every((e) => Number(e.id) > Number(lastSeenId))).toBe(true);

    resumeController.abort();
    await resumeReader.cancel().catch(() => {});
  });
});

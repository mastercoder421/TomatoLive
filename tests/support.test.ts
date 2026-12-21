import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { FakeClock } from '../src/modules/common/clock.js';
import { createLogger } from '../src/modules/common/logger.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import { AuthService } from '../src/modules/auth/service.js';
import type { OrderEventRecord, OrderRecord } from '../src/modules/orders/types.js';
import { classifyDelay } from '../src/modules/support/delay-classifier.js';
import type { LlmClient } from '../src/modules/support/llm.js';
import { SupportService } from '../src/modules/support/service.js';
import type { SupportRepository } from '../src/modules/support/tools.js';
import { InMemoryAuthRepository } from './helpers/in-memory-auth-repo.js';

const JWT_SECRET = 'test-secret-for-support-suite-123456';
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_ID = '55555555-5555-4555-8555-555555555555';
const ORDER_ID = '99999999-9999-4999-8999-999999999999';

const NOW = new Date('2026-12-21T12:00:00.000Z');

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: ORDER_ID,
    customer_id: CUSTOMER_ID,
    restaurant_id: '33333333-3333-4333-8333-333333333333',
    rider_id: null,
    status: 'READY',
    payment_status: 'PAID',
    total: 24.5,
    items: [{ name: 'Burger', price: 12.25, quantity: 2 }],
    delivery_location: { lat: 12.9716, lng: 77.5946 },
    idempotency_key: 'k1',
    request_hash: 'h1',
    created_at: new Date(NOW.getTime() - 10 * 60_000),
    updated_at: NOW,
    accepted_at: new Date(NOW.getTime() - 9 * 60_000),
    ready_at: new Date(NOW.getTime() - 6 * 60_000),
    picked_up_at: null,
    delivered_at: null,
    cancelled_at: null,
    ...overrides,
  };
}

function makeSupportRepo(order: OrderRecord, events: OrderEventRecord[] = []): SupportRepository {
  return {
    getOrderById: async (id) => (id === order.id ? order : null),
    getLatestActiveOrderForCustomer: async (cid) =>
      cid === order.customer_id && order.status !== 'DELIVERED' ? order : null,
    getRiderLocationAndStops: async (id) =>
      id === order.id
        ? {
            rider_id: order.rider_id,
            status: order.status,
            rider_location: order.rider_id ? { lat: 12.975, lng: 77.598 } : null,
            rest_location: { lat: 12.973, lng: 77.596 },
            dest_location: order.delivery_location,
          }
        : null,
    getOrderEvents: async () => events,
    listRecentOrdersWithEvents: async () => [{ order, events }],
  };
}

function buildApp(repo: SupportRepository, llmClient: LlmClient | null) {
  const clock = new FakeClock(NOW);
  const supportService = new SupportService(repo, { llmClient, clock });
  return createApp({
    logger: createLogger('silent'),
    jwtSecret: JWT_SECRET,
    checkDb: async () => true,
    authService: new AuthService(new InMemoryAuthRepository(), {
      jwtSecret: JWT_SECRET,
      jwtExpiresIn: '24h',
    }),
    supportService,
    clock,
  });
}

describe('support module (mocked LLM)', () => {
  it('returns grounded answer from mocked LLM tool calls', async () => {
    const order = makeOrder({ rider_id: '44444444-4444-4444-8444-444444444444', status: 'PICKED_UP' });
    const llm: LlmClient = {
      answerWithTools: vi.fn(async (input) => {
        const orderInfo = (await input.tools.get_order(input.orderId)) as { status: string; total: number };
        const riderInfo = (await input.tools.get_rider_location_and_eta(input.orderId)) as { eta_seconds: number };
        return {
          answer: `Your order is ${orderInfo.status} (total ${orderInfo.total}). ETA is ${riderInfo.eta_seconds}s.`,
          toolsUsed: ['get_order', 'get_rider_location_and_eta'],
        };
      }),
      explainDelay: vi.fn(async () => 'Explained.'),
    };

    const app = buildApp(makeSupportRepo(order), llm);
    const token = signAccessToken({ id: CUSTOMER_ID, role: 'customer' }, JWT_SECRET);

    // Omit order_id to verify latest active order lookup.
    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Where is my food?' });

    expect(res.status).toBe(200);
    expect(res.body.fallback).toBe(false);
    expect(res.body.order_id).toBe(ORDER_ID);
    expect(res.body.answer).toContain('PICKED_UP');
    expect(res.body.tools_used).toEqual(['get_order', 'get_rider_location_and_eta']);
  });

  it('reports missing rider data honestly and falls back deterministically when LLM fails', async () => {
    const order = makeOrder({ rider_id: null, status: 'READY' });
    const failingLlm: LlmClient = {
      answerWithTools: vi.fn(async () => {
        throw new Error('Gemini 429 quota exceeded');
      }),
      explainDelay: vi.fn(async () => {
        throw new Error('Gemini unavailable');
      }),
    };

    const app = buildApp(makeSupportRepo(order), failingLlm);
    const token = signAccessToken({ id: CUSTOMER_ID, role: 'customer' }, JWT_SECRET);

    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${token}`)
      .send({ order_id: ORDER_ID, question: 'Who is my rider?' });

    expect(res.status).toBe(200);
    expect(res.body.fallback).toBe(true);
    expect(res.body.answer).toContain('No rider is assigned');
  });

  it('blocks customers from asking about another customer order (403)', async () => {
    const app = buildApp(makeSupportRepo(makeOrder()), null);
    const otherToken = signAccessToken({ id: OTHER_CUSTOMER_ID, role: 'customer' }, JWT_SECRET);

    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ order_id: ORDER_ID, question: 'What is the status?' });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('classifies all 5 delay reasons deterministically and guards /api/admin/delay-reasons', async () => {
    expect(
      classifyDelay(
        makeOrder({
          status: 'PLACED',
          payment_status: 'PENDING',
          created_at: new Date(NOW.getTime() - 4 * 60_000),
          accepted_at: null,
          ready_at: null,
        }),
        [],
        NOW,
      ).reason,
    ).toBe('PAYMENT_DELAY');

    expect(
      classifyDelay(
        makeOrder({ status: 'READY', rider_id: null, ready_at: new Date(NOW.getTime() - 2 * 60_000) }),
        [{ type: 'OFFER_EXPIRED', at: NOW, metadata: {} }],
        NOW,
      ).reason,
    ).toBe('RIDER_ACCEPT_TIMEOUT');

    expect(
      classifyDelay(
        makeOrder({ status: 'READY', rider_id: null, ready_at: new Date(NOW.getTime() - 6 * 60_000) }),
        [],
        NOW,
      ).reason,
    ).toBe('NO_RIDER_AVAILABLE');

    expect(
      classifyDelay(
        makeOrder({
          status: 'ACCEPTED',
          accepted_at: new Date(NOW.getTime() - 20 * 60_000),
          ready_at: null,
        }),
        [],
        NOW,
      ).reason,
    ).toBe('RESTAURANT_PREP_DELAY');

    expect(
      classifyDelay(
        makeOrder({
          status: 'PICKED_UP',
          rider_id: '44444444-4444-4444-8444-444444444444',
          accepted_at: new Date(NOW.getTime() - 35 * 60_000),
          ready_at: new Date(NOW.getTime() - 30 * 60_000),
          picked_up_at: new Date(NOW.getTime() - 28 * 60_000),
        }),
        [],
        NOW,
      ).reason,
    ).toBe('SLOW_DELIVERY');

    expect(
      classifyDelay(
        makeOrder({
          status: 'ACCEPTED',
          accepted_at: new Date(NOW.getTime() - 5 * 60_000),
          ready_at: null,
        }),
        [],
        NOW,
      ).reason,
    ).toBe('ON_TIME');

    // Admin route checks role and never lets LLM override rule-based reason.
    const delayedOrder = makeOrder({
      status: 'READY',
      rider_id: null,
      ready_at: new Date(NOW.getTime() - 7 * 60_000),
    });
    const mockLlm: LlmClient = {
      answerWithTools: vi.fn(async () => ({ answer: 'ok', toolsUsed: [] })),
      explainDelay: vi.fn(async () => 'No riders accepted nearby in the last 7 minutes.'),
    };
    const app = buildApp(makeSupportRepo(delayedOrder), mockLlm);
    const custToken = signAccessToken({ id: CUSTOMER_ID, role: 'customer' }, JWT_SECRET);
    const adminToken = signAccessToken({ id: ADMIN_ID, role: 'admin' }, JWT_SECRET);

    const denied = await request(app)
      .get('/api/admin/delay-reasons')
      .set('Authorization', `Bearer ${custToken}`);
    expect(denied.status).toBe(403);

    const ok = await request(app)
      .get('/api/admin/delay-reasons')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ok.status).toBe(200);
    expect(ok.body.orders[0].reason).toBe('NO_RIDER_AVAILABLE');
    expect(ok.body.orders[0].fallback).toBe(false);
  });
});

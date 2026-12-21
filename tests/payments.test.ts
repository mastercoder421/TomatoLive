import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { FakeClock } from '../src/modules/common/clock.js';
import { createLogger } from '../src/modules/common/logger.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import { AuthService } from '../src/modules/auth/service.js';
import { OrderService } from '../src/modules/orders/service.js';
import { PaymentService } from '../src/modules/payments/service.js';
import { buildSignatureHeader } from '../src/modules/payments/signature.js';
import { InMemoryAuthRepository } from './helpers/in-memory-auth-repo.js';
import { InMemoryOrdersRepository } from './helpers/in-memory-orders-repo.js';
import { InMemoryPaymentsRepository } from './helpers/in-memory-payments-repo.js';

const JWT_SECRET = 'test-secret-for-payments-suite-12345';
const WEBHOOK_SECRET = 'whsec_test_payments_secret';
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const RESTAURANT_ID = '33333333-3333-4333-8333-333333333333';

function setup() {
  const clock = new FakeClock(new Date('2026-12-21T10:00:00.000Z'));
  const ordersRepo = new InMemoryOrdersRepository();
  ordersRepo.seedRestaurant(RESTAURANT_ID);
  const paymentsRepo = new InMemoryPaymentsRepository(ordersRepo);

  const authService = new AuthService(new InMemoryAuthRepository(), {
    jwtSecret: JWT_SECRET,
    jwtExpiresIn: '24h',
  });
  const ordersService = new OrderService(ordersRepo, {
    requirePaymentForAccept: true,
  });
  const paymentsService = new PaymentService(paymentsRepo, {
    webhookSecret: WEBHOOK_SECRET,
    replayWindowSeconds: 300,
    clock,
  });

  const app = createApp({
    logger: createLogger('silent'),
    jwtSecret: JWT_SECRET,
    checkDb: async () => true,
    authService,
    ordersService,
    paymentsService,
  });

  return {
    app,
    clock,
    ordersRepo,
    paymentsRepo,
    customerToken: signAccessToken({ id: CUSTOMER_ID, role: 'customer' }, JWT_SECRET),
    restaurantToken: signAccessToken({ id: RESTAURANT_ID, role: 'restaurant' }, JWT_SECRET),
  };
}

async function createSampleOrder(app: ReturnType<typeof createApp>, token: string, key = 'ord-1') {
  const res = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', key)
    .send({
      restaurant_id: RESTAURANT_ID,
      items: [{ name: 'Biryani', price: 14.75, qty: 2 }],
      lat: 12.9716,
      lng: 77.5946,
    });
  expect(res.status).toBe(201);
  return { id: res.body.id as string, total: res.body.total as number };
}

describe('payments webhook & payment-gated accept', () => {
  it('blocks restaurant from accepting an unpaid order with 409 PAYMENT_REQUIRED', async () => {
    const { app, customerToken, restaurantToken } = setup();
    const order = await createSampleOrder(app, customerToken, 'pay-gate-1');

    const res = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_REQUIRED');
  });

  it('rejects missing or forged signatures with 401 INVALID_SIGNATURE', async () => {
    const { app, clock, customerToken } = setup();
    const order = await createSampleOrder(app, customerToken, 'sig-1');
    const rawBody = JSON.stringify({
      id: 'evt_forged_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });

    const missing = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(rawBody);
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('INVALID_SIGNATURE');

    const nowSec = Math.floor(clock.now().getTime() / 1000);
    const wrongSig = buildSignatureHeader('whsec_wrong_secret', nowSec, Buffer.from(rawBody, 'utf8'));

    const forged = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', wrongSig)
      .send(rawBody);
    expect(forged.status).toBe(401);
    expect(forged.body.error.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects raw-body tampering even with minor whitespace change', async () => {
    const { app, clock, customerToken } = setup();
    const order = await createSampleOrder(app, customerToken, 'tamper-1');
    const original = JSON.stringify({
      id: 'evt_tamper_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const nowSec = Math.floor(clock.now().getTime() / 1000);
    const sig = buildSignatureHeader(WEBHOOK_SECRET, nowSec, Buffer.from(original, 'utf8'));

    // Same JSON meaning, different raw whitespace -> must fail HMAC verification.
    const modified = `${original} `;
    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(modified);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects stale timestamp outside the 5-minute replay window with 400', async () => {
    const { app, clock, customerToken } = setup();
    const order = await createSampleOrder(app, customerToken, 'stale-1');
    const rawBody = JSON.stringify({
      id: 'evt_stale_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });

    const staleTimestamp = Math.floor(clock.now().getTime() / 1000) - 301;
    const sig = buildSignatureHeader(WEBHOOK_SECRET, staleTimestamp, Buffer.from(rawBody, 'utf8'));

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(rawBody);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('STALE_TIMESTAMP');
  });

  it('rejects and records wrong payment amount without accepting order', async () => {
    const { app, clock, customerToken, ordersRepo, paymentsRepo } = setup();
    const order = await createSampleOrder(app, customerToken, 'wrong-amt-1');
    const rawBody = JSON.stringify({
      id: 'evt_wrong_amt_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total - 0.5 },
    });
    const nowSec = Math.floor(clock.now().getTime() / 1000);
    const sig = buildSignatureHeader(WEBHOOK_SECRET, nowSec, Buffer.from(rawBody, 'utf8'));

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(rawBody);

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AMOUNT_MISMATCH');
    expect(paymentsRepo.processedEvents.get('evt_wrong_amt_1')?.status).toBe(
      'REJECTED_AMOUNT_MISMATCH',
    );
    expect(ordersRepo.orders.get(order.id)?.status).toBe('PLACED');
    expect(ordersRepo.orders.get(order.id)?.payment_status).toBe('PENDING');
  });

  it('marks payment PAID, auto-accepts order, and returns duplicate:true on replay', async () => {
    const { app, clock, customerToken, ordersRepo } = setup();
    const order = await createSampleOrder(app, customerToken, 'pay-ok-1');
    const rawBody = JSON.stringify({
      id: 'evt_ok_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const nowSec = Math.floor(clock.now().getTime() / 1000);
    const sig = buildSignatureHeader(WEBHOOK_SECRET, nowSec, Buffer.from(rawBody, 'utf8'));

    const first = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(rawBody);

    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      duplicate: false,
      order_id: order.id,
      payment_status: 'PAID',
      status: 'ACCEPTED',
    });

    const eventsCountAfterFirst = ordersRepo.events.filter((e) => e.order_id === order.id).length;

    // Replay the exact same event 10 seconds later
    clock.advanceMs(10_000);
    const replay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(rawBody);

    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ duplicate: true });
    expect(ordersRepo.events.filter((e) => e.order_id === order.id).length).toBe(
      eventsCountAfterFirst,
    );

    const fetched = await request(app)
      .get(`/api/orders/${order.id}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.status).toBe('ACCEPTED');
    expect(fetched.body.payment_status).toBe('PAID');
    expect(fetched.body.total).toBe(29.5);
  });
});

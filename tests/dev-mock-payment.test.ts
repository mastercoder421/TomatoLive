import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { FakeClock } from '../src/modules/common/clock.js';
import { createLogger } from '../src/modules/common/logger.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import { AuthService } from '../src/modules/auth/service.js';
import { OrderService } from '../src/modules/orders/service.js';
import { PaymentService } from '../src/modules/payments/service.js';
import { InMemoryAuthRepository } from './helpers/in-memory-auth-repo.js';
import { InMemoryOrdersRepository } from './helpers/in-memory-orders-repo.js';
import { InMemoryPaymentsRepository } from './helpers/in-memory-payments-repo.js';

const JWT_SECRET = 'test-secret-for-dev-pay-suite-123456';
const WEBHOOK_SECRET = 'whsec_dev_mock_payment';
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const RESTAURANT_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN_ID = '55555555-5555-4555-8555-555555555555';

function buildHarness(evalMode: boolean) {
  const clock = new FakeClock(new Date('2026-12-21T10:00:00.000Z'));
  const ordersRepo = new InMemoryOrdersRepository();
  ordersRepo.seedRestaurant(RESTAURANT_ID);
  const paymentsRepo = new InMemoryPaymentsRepository(ordersRepo);

  const app = createApp({
    logger: createLogger('silent'),
    jwtSecret: JWT_SECRET,
    checkDb: async () => true,
    authService: new AuthService(new InMemoryAuthRepository(), {
      jwtSecret: JWT_SECRET,
      jwtExpiresIn: '24h',
    }),
    ordersService: new OrderService(ordersRepo, { requirePaymentForAccept: true }),
    paymentsService: new PaymentService(paymentsRepo, {
      webhookSecret: WEBHOOK_SECRET,
      replayWindowSeconds: 300,
      clock,
    }),
    evalMode,
    webhookSecret: WEBHOOK_SECRET,
    clock,
  });

  return {
    app,
    customerToken: signAccessToken({ id: CUSTOMER_ID, role: 'customer' }, JWT_SECRET),
    otherCustomerToken: signAccessToken({ id: OTHER_CUSTOMER_ID, role: 'customer' }, JWT_SECRET),
    adminToken: signAccessToken({ id: ADMIN_ID, role: 'admin' }, JWT_SECRET),
  };
}

describe('POST /api/dev/mock-payment', () => {
  it('returns 404 when EVAL_MODE is false', async () => {
    const { app, customerToken } = buildHarness(false);
    const res = await request(app)
      .post('/api/dev/mock-payment')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ order_id: '99999999-9999-4999-8999-999999999999' });
    expect(res.status).toBe(404);
  });

  it('signs and verifies through webhook service for owning customer/admin and blocks other customers', async () => {
    const { app, customerToken, otherCustomerToken, adminToken } = buildHarness(true);

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'dev-pay-1')
      .send({
        restaurant_id: RESTAURANT_ID,
        items: [{ name: 'Noodles', price: 11.5, qty: 2 }],
        lat: 12.9716,
        lng: 77.5946,
      });
    expect(created.status).toBe(201);
    const orderId = created.body.id as string;

    const forbidden = await request(app)
      .post('/api/dev/mock-payment')
      .set('Authorization', `Bearer ${otherCustomerToken}`)
      .send({ order_id: orderId });
    expect(forbidden.status).toBe(403);

    const paid = await request(app)
      .post('/api/dev/mock-payment')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ order_id: orderId });
    expect(paid.status).toBe(200);
    expect(paid.body).toEqual({
      duplicate: false,
      order_id: orderId,
      payment_status: 'PAID',
      status: 'ACCEPTED',
    });

    const fetched = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.payment_status).toBe('PAID');
    expect(fetched.body.status).toBe('ACCEPTED');
  });
});

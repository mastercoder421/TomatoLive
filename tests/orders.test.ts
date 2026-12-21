import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/modules/common/logger.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import { AuthService } from '../src/modules/auth/service.js';
import { OrderService } from '../src/modules/orders/service.js';
import { computeOrderTotal } from '../src/modules/orders/schemas.js';
import { InMemoryAuthRepository } from './helpers/in-memory-auth-repo.js';
import { InMemoryOrdersRepository } from './helpers/in-memory-orders-repo.js';

const JWT_SECRET = 'test-secret-for-orders-suite-123456';
const silentLogger = createLogger('silent');

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const RESTAURANT_ID = '33333333-3333-4333-8333-333333333333';
const RIDER_ID = '44444444-4444-4444-8444-444444444444';
const ADMIN_ID = '55555555-5555-4555-8555-555555555555';
const MENU_ITEM_ID = '66666666-6666-4666-8666-666666666666';

function setup(requirePaymentForAccept = false) {
  const ordersRepo = new InMemoryOrdersRepository();
  ordersRepo.seedRestaurant(RESTAURANT_ID);
  ordersRepo.seedMenuItem({
    id: MENU_ITEM_ID,
    restaurant_id: RESTAURANT_ID,
    name: 'Margherita Pizza',
    price: 12.5,
    active: true,
  });

  const authService = new AuthService(new InMemoryAuthRepository(), {
    jwtSecret: JWT_SECRET,
    jwtExpiresIn: '24h',
  });
  const ordersService = new OrderService(ordersRepo, { requirePaymentForAccept });

  const app = createApp({
    logger: silentLogger,
    jwtSecret: JWT_SECRET,
    checkDb: async () => true,
    authService,
    ordersService,
  });

  return {
    app,
    ordersRepo,
    customerToken: signAccessToken({ id: CUSTOMER_ID, role: 'customer' }, JWT_SECRET),
    otherCustomerToken: signAccessToken({ id: OTHER_CUSTOMER_ID, role: 'customer' }, JWT_SECRET),
    restaurantToken: signAccessToken({ id: RESTAURANT_ID, role: 'restaurant' }, JWT_SECRET),
    riderToken: signAccessToken({ id: RIDER_ID, role: 'rider' }, JWT_SECRET),
    adminToken: signAccessToken({ id: ADMIN_ID, role: 'admin' }, JWT_SECRET),
  };
}

describe('orders API', () => {
  it('computes exact NUMERIC(12,2) totals without floating-point drift', () => {
    expect(
      computeOrderTotal([
        { name: 'A', price: 0.1, quantity: 1 },
        { name: 'B', price: 0.2, quantity: 1 },
      ]),
    ).toBe(0.3);
    expect(
      computeOrderTotal([
        { name: 'Pizza', price: 12.5, quantity: 2 },
        { name: 'Soda', price: 3.33, quantity: 3 },
      ]),
    ).toBe(34.99);
  });

  it('requires Idempotency-Key header on POST /api/orders', async () => {
    const { app, customerToken } = setup();
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        restaurant_id: RESTAURANT_ID,
        items: [{ name: 'Burger', price: 9.99, qty: 2 }],
        lat: 12.9716,
        lng: 77.5946,
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  it('accepts lenient item and delivery location aliases and uses menu_item_id price when present', async () => {
    const { app, customerToken } = setup();

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'lenient-1')
      .send({
        restaurant_id: RESTAURANT_ID,
        items: [
          // Client supplies tampered price; menu_item_id price (12.50) must win!
          { menu_item_id: MENU_ITEM_ID, name: 'Fake', price: 0.01, qty: 2 },
          // Inline custom item without menu_item_id
          { name: 'Garlic Bread', price: 4.25, quantity: 1 },
        ],
        delivery_location: { lat: 12.9716, lng: 77.5946 },
      });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('PLACED');
    expect(res.body.total).toBe(29.25);
    expect(typeof res.body.total).toBe('number');
    expect(res.body.items[0].price).toBe(12.5);
    expect(res.body.items[0].name).toBe('Margherita Pizza');
  });

  it('handles 20 concurrent identical requests idempotently and rejects body mismatch with 422', async () => {
    const { app, customerToken, ordersRepo } = setup();
    const payload = {
      restaurant_id: RESTAURANT_ID,
      items: [{ name: 'Taco', price: 4.5, qty: 3 }],
      lat: 12.97,
      lng: 77.59,
    };

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', 'concurrent-key-1')
          .send(payload),
      ),
    );

    const ids = new Set(responses.map((r) => r.body.id));
    expect(responses.every((r) => r.status === 201)).toBe(true);
    expect(ids.size).toBe(1);
    expect(ordersRepo.orders.size).toBe(1);
    expect(ordersRepo.events.filter((e) => e.type === 'ORDER_CREATED')).toHaveLength(1);

    const mismatch = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'concurrent-key-1')
      .send({ ...payload, items: [{ name: 'Taco', price: 4.5, qty: 4 }] });

    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('walks through the full lifecycle with role/ownership checks and audit events', async () => {
    const {
      app,
      ordersRepo,
      customerToken,
      otherCustomerToken,
      restaurantToken,
      riderToken,
    } = setup(false);

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'lifecycle-1')
      .send({
        restaurant_id: RESTAURANT_ID,
        items: [{ name: 'Pasta', price: 15, quantity: 1 }],
        lat: 12.97,
        lng: 77.59,
      });

    const orderId = created.body.id as string;

    // Another customer cannot read the order
    const forbiddenRead = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${otherCustomerToken}`);
    expect(forbiddenRead.status).toBe(403);

    // Restaurant skips directly to READY -> 409 ILLEGAL_TRANSITION
    const skipped = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(skipped.status).toBe(409);
    expect(skipped.body.error.code).toBe('ILLEGAL_TRANSITION');

    // Restaurant accepts (and repeats -> idempotent 200)
    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');

    const acceptedAgain = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptedAgain.status).toBe(200);
    expect(acceptedAgain.body.status).toBe('ACCEPTED');

    // Restaurant marks READY
    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');

    // Assign rider directly for Phase 2 test (dispatch assigns automatically in Phase 5)
    ordersRepo.assignRider(orderId, RIDER_ID);

    const pickedUp = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'PICKED_UP' });
    expect(pickedUp.status).toBe(200);
    expect(pickedUp.body.status).toBe('PICKED_UP');

    // Customer cannot cancel after PICKED_UP (forbidden by role/ownership; illegal even for admin)
    const cancelAfterPickup = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'CANCELLED' });
    expect(cancelAfterPickup.status).toBe(409);
    expect(cancelAfterPickup.body.error.code).toBe('ILLEGAL_TRANSITION');

    const delivered = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'DELIVERED' });
    expect(delivered.status).toBe(200);
    expect(delivered.body.status).toBe('DELIVERED');

    // Audit trail: 1 creation + 4 transitions (repeat ACCEPTED did NOT emit duplicate event)
    expect(ordersRepo.events.filter((e) => e.order_id === orderId)).toHaveLength(5);
  });
});

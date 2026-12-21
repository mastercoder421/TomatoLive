import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { FakeClock } from '../src/modules/common/clock.js';
import { createLogger } from '../src/modules/common/logger.js';
import { AuthService } from '../src/modules/auth/service.js';
import { PaymentService } from '../src/modules/payments/service.js';
import { buildSignatureHeader } from '../src/modules/payments/signature.js';
import { InMemoryAuthRepository } from './helpers/in-memory-auth-repo.js';
import { InMemoryOrdersRepository } from './helpers/in-memory-orders-repo.js';
import { InMemoryPaymentsRepository } from './helpers/in-memory-payments-repo.js';

describe('CORS configuration', () => {
  it('allows configured origins and required headers, blocks unknown origins, and preserves raw webhook body', async () => {
    const clock = new FakeClock(new Date('2026-12-21T10:00:00.000Z'));
    const ordersRepo = new InMemoryOrdersRepository();
    const paymentsRepo = new InMemoryPaymentsRepository(ordersRepo);
    const webhookSecret = 'whsec_cors_test';

    const app = createApp({
      logger: createLogger('silent'),
      jwtSecret: 'test-secret-for-cors-suite-123456',
      checkDb: async () => true,
      authService: new AuthService(new InMemoryAuthRepository(), {
        jwtSecret: 'test-secret-for-cors-suite-123456',
        jwtExpiresIn: '24h',
      }),
      paymentsService: new PaymentService(paymentsRepo, {
        webhookSecret,
        replayWindowSeconds: 300,
        clock,
      }),
      corsOrigins: ['http://localhost:3001', 'https://tomato-live.vercel.app'],
    });

    const preflight = await request(app)
      .options('/api/orders')
      .set('Origin', 'http://localhost:3001')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Authorization,Content-Type,Idempotency-Key,Last-Event-ID');

    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('http://localhost:3001');
    expect(preflight.headers['access-control-allow-headers']).toContain('Idempotency-Key');
    expect(preflight.headers['access-control-allow-headers']).toContain('Last-Event-ID');
    expect(preflight.headers['access-control-allow-headers']).toContain('Authorization');

    const secondOrigin = await request(app)
      .get('/health')
      .set('Origin', 'https://tomato-live.vercel.app');
    expect(secondOrigin.status).toBe(200);
    expect(secondOrigin.headers['access-control-allow-origin']).toBe('https://tomato-live.vercel.app');

    const blocked = await request(app)
      .get('/health')
      .set('Origin', 'https://evil.example.com');
    expect(blocked.headers['access-control-allow-origin']).toBeUndefined();

    // Ensure raw-body webhook verification still runs cleanly behind CORS middleware.
    const raw = JSON.stringify({
      id: 'evt_cors_1',
      type: 'payment.succeeded',
      data: { order_id: '11111111-1111-4111-8111-111111111111', amount: 10 },
    });
    const sig = buildSignatureHeader(
      webhookSecret,
      Math.floor(clock.now().getTime() / 1000),
      Buffer.from(raw, 'utf8'),
    );
    const webhook = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(raw);
    // Signature verified cleanly; order just doesn't exist in empty repo -> 404 (not 401!).
    expect(webhook.status).toBe(404);
  });
});

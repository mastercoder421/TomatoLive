import bcrypt from 'bcryptjs';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/modules/common/logger.js';
import { createErrorHandler } from '../src/modules/common/errors.js';
import { signAccessToken, verifyAccessToken } from '../src/modules/auth/jwt.js';
import {
  assertOrderOwnership,
  assertRiderOwnership,
  createRequireAuth,
  requireRoles,
} from '../src/modules/auth/middleware.js';
import { AuthService } from '../src/modules/auth/service.js';
import { InMemoryAuthRepository } from './helpers/in-memory-auth-repo.js';

const JWT_SECRET = 'test-secret-for-auth-suite-123456';
const silentLogger = createLogger('silent');

function buildApp() {
  const repo = new InMemoryAuthRepository();
  const authService = new AuthService(repo, {
    jwtSecret: JWT_SECRET,
    jwtExpiresIn: '24h',
  });
  const app = createApp({
    logger: silentLogger,
    jwtSecret: JWT_SECRET,
    checkDb: async () => true,
    authService,
  });
  return { app, repo };
}

describe('auth module', () => {
  it('registers a customer, rejects duplicate email, and logs in with bcrypt', async () => {
    const { app } = buildApp();

    const reg = await request(app).post('/api/auth/register').send({
      name: 'Alice',
      email: 'Alice@Example.com',
      password: 'super-secure-password',
      role: 'admin', // Must be ignored; register is customer-only.
    });

    expect(reg.status).toBe(201);
    expect(reg.body.user.role).toBe('customer');
    expect(reg.body.user.email).toBe('alice@example.com');
    expect(typeof reg.body.token).toBe('string');

    const decoded = verifyAccessToken(reg.body.token as string, JWT_SECRET);
    expect(decoded.id).toBe(reg.body.user.id);
    expect(decoded.role).toBe('customer');

    const dup = await request(app).post('/api/auth/register').send({
      name: 'Alice 2',
      email: 'alice@example.com',
      password: 'super-secure-password',
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_ALREADY_EXISTS');

    const loginOk = await request(app).post('/api/auth/login').send({
      email: 'ALICE@example.com',
      password: 'super-secure-password',
    });
    expect(loginOk.status).toBe(200);
    expect(loginOk.body.user.id).toBe(reg.body.user.id);
    expect(typeof loginOk.body.token).toBe('string');

    const loginBad = await request(app).post('/api/auth/login').send({
      email: 'alice@example.com',
      password: 'wrong-password',
    });
    expect(loginBad.status).toBe(401);
    expect(loginBad.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('allows seeded admin login', async () => {
    const { app, repo } = buildApp();
    repo.seedUser({
      id: '00000000-0000-4000-8000-000000000001',
      role: 'admin',
      name: 'Admin',
      email: 'admin@tomatolive.local',
      password_hash: await bcrypt.hash('admin-pass-123', 4),
      created_at: new Date(),
    });

    const res = await request(app).post('/api/auth/login').send({
      email: 'admin@tomatolive.local',
      password: 'admin-pass-123',
    });

    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('admin');
  });

  it('rejects missing, malformed, and expired tokens', () => {
    const expired = signAccessToken({ id: 'u1', role: 'customer' }, JWT_SECRET, '-10s');
    expect(() => verifyAccessToken(expired, JWT_SECRET)).toThrow(/expired/i);
    expect(() => verifyAccessToken('not.a.jwt', JWT_SECRET)).toThrow(/Invalid authentication token/i);
  });

  it('enforces role guards and query token fallback for SSE', async () => {
    const testApp = express();
    const requireAuth = createRequireAuth(JWT_SECRET, { allowQueryToken: true });
    testApp.get('/admin-only', requireAuth, requireRoles('admin'), (req, res) => {
      res.json({ user: req.user });
    });
    testApp.use(createErrorHandler(silentLogger));

    const customerToken = signAccessToken({ id: 'c1', role: 'customer' }, JWT_SECRET);
    const adminToken = signAccessToken({ id: 'a1', role: 'admin' }, JWT_SECRET);

    const noAuth = await request(testApp).get('/admin-only');
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.error.code).toBe('UNAUTHORIZED');

    const forbidden = await request(testApp)
      .get('/admin-only')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');

    const okQuery = await request(testApp).get(`/admin-only?token=${adminToken}`);
    expect(okQuery.status).toBe(200);
    expect(okQuery.body.user).toEqual({ id: 'a1', role: 'admin' });
  });

  it('enforces ownership rules for riders and orders', () => {
    expect(() => assertRiderOwnership({ id: 'r1', role: 'rider' }, 'r1')).not.toThrow();
    expect(() => assertRiderOwnership({ id: 'a1', role: 'admin' }, 'r2')).not.toThrow();
    expect(() => assertRiderOwnership({ id: 'r1', role: 'rider' }, 'r2')).toThrow();
    expect(() => assertRiderOwnership({ id: 'c1', role: 'customer' }, 'r1')).toThrow();

    const order = { customer_id: 'c1', restaurant_id: 'rest1', rider_id: 'r1' };
    expect(() => assertOrderOwnership({ id: 'c1', role: 'customer' }, order)).not.toThrow();
    expect(() => assertOrderOwnership({ id: 'rest1', role: 'restaurant' }, order)).not.toThrow();
    expect(() => assertOrderOwnership({ id: 'r1', role: 'rider' }, order)).not.toThrow();
    expect(() => assertOrderOwnership({ id: 'a1', role: 'admin' }, order)).not.toThrow();
    expect(() => assertOrderOwnership({ id: 'c2', role: 'customer' }, order)).toThrow();
    expect(() => assertOrderOwnership({ id: 'r2', role: 'rider' }, order)).toThrow();
  });
});

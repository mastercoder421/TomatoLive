import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/modules/common/logger.js';
import { AuthService } from '../src/modules/auth/service.js';
import { InMemoryAuthRepository } from './helpers/in-memory-auth-repo.js';

const silentLogger = createLogger('silent');

function buildApp(checkDb: () => Promise<boolean> = async () => true) {
  const authService = new AuthService(new InMemoryAuthRepository(), {
    jwtSecret: 'test-secret-for-health-suite-1234',
    jwtExpiresIn: '24h',
  });
  return createApp({
    logger: silentLogger,
    jwtSecret: 'test-secret-for-health-suite-1234',
    checkDb,
    authService,
  });
}

describe('health, docs, and validation envelope', () => {
  it('returns 200 on /health when DB is up and 503 when down', async () => {
    const okApp = buildApp(async () => true);
    const okRes = await request(okApp).get('/health');
    expect(okRes.status).toBe(200);
    expect(okRes.body.status).toBe('ok');
    expect(okRes.body.db).toBe('up');

    const downApp = buildApp(async () => false);
    const downRes = await request(downApp).get('/health');
    expect(downRes.status).toBe(503);
    expect(downRes.body.status).toBe('degraded');
  });

  it('serves OpenAPI JSON at /docs.json and Swagger UI at /docs/', async () => {
    const app = buildApp();
    const specRes = await request(app).get('/docs.json');
    expect(specRes.status).toBe(200);
    expect(specRes.body.openapi).toBe('3.0.3');

    const uiRes = await request(app).get('/docs/');
    expect(uiRes.status).toBe(200);
    expect(uiRes.text).toContain('swagger');
  });

  it('returns structured VALIDATION_ERROR envelope on bad request body', async () => {
    const app = buildApp();
    const res = await request(app).post('/api/auth/register').send({
      name: '',
      email: 'not-an-email',
      password: '123',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(res.body.error.details.issues.body)).toBe(true);
  });

  it('returns INVALID_JSON on malformed JSON and NOT_FOUND on unknown routes', async () => {
    const app = buildApp();

    const badJson = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email":');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.code).toBe('INVALID_JSON');

    const missing = await request(app).get('/api/does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
  });
});

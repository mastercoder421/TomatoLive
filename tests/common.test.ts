import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/modules/common/config.js';
import { FakeClock } from '../src/modules/common/clock.js';
import { parseMoney, roundMoney } from '../src/modules/common/db.js';
import { AppError } from '../src/modules/common/errors.js';

const baseEnv: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/tomato_live',
  JWT_SECRET: 'test-jwt-secret-must-be-at-least-16-chars',
  WEBHOOK_SECRET: 'whsec_test_secret',
};

describe('common/config', () => {
  it('loads defaults including REQUIRE_PAYMENT_FOR_ACCEPT=true and dispatch radii', () => {
    const cfg = loadConfig(baseEnv);
    expect(cfg.PORT).toBe(3000);
    expect(cfg.PG_POOL_MAX).toBe(5);
    expect(cfg.REQUIRE_PAYMENT_FOR_ACCEPT).toBe(true);
    expect(cfg.DISPATCH_RADIUS_KM).toBe(5);
    expect(cfg.DISPATCH_RADIUS_MAX_KM).toBe(10);
    expect(cfg.PGBOSS_POLL_INTERVAL_SECONDS).toBe(1);
    expect(cfg.EVAL_MODE).toBe(false);
    expect(cfg.databaseUrlDirect).toBe(baseEnv['DATABASE_URL']);
  });

  it('parses string "false" accurately (never coerces to true)', () => {
    const cfg = loadConfig({
      ...baseEnv,
      REQUIRE_PAYMENT_FOR_ACCEPT: 'false',
      EVAL_MODE: 'true',
      DATABASE_URL_DIRECT: 'postgres://direct/db',
    });
    expect(cfg.REQUIRE_PAYMENT_FOR_ACCEPT).toBe(false);
    expect(cfg.EVAL_MODE).toBe(true);
    expect(cfg.databaseUrlDirect).toBe('postgres://direct/db');
  });

  it('rejects max dispatch radius smaller than base radius', () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        DISPATCH_RADIUS_KM: '12',
        DISPATCH_RADIUS_MAX_KM: '8',
      }),
    ).toThrow(/DISPATCH_RADIUS_MAX_KM/);
  });

  it('rejects missing required secrets', () => {
    expect(() => loadConfig({ DATABASE_URL: baseEnv['DATABASE_URL'] })).toThrow(/Invalid configuration/);
  });
});

describe('common/clock', () => {
  it('advances deterministically without real sleeps', () => {
    const start = new Date('2026-12-21T10:00:00.000Z');
    const clock = new FakeClock(start);
    expect(clock.now().toISOString()).toBe('2026-12-21T10:00:00.000Z');
    clock.advanceMs(61_000);
    expect(clock.now().toISOString()).toBe('2026-12-21T10:01:01.000Z');
  });
});

describe('common/db money helpers', () => {
  it('converts Postgres NUMERIC strings to exact 2-decimal JS numbers', () => {
    expect(parseMoney('12.50')).toBe(12.5);
    expect(parseMoney('0.00')).toBe(0);
    expect(parseMoney(19.99)).toBe(19.99);
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
  });

  it('throws on non-finite money values', () => {
    expect(() => parseMoney('not-a-number')).toThrow();
  });
});

describe('common/errors', () => {
  it('formats errors using the exact envelope contract', () => {
    const err = new AppError(409, 'ILLEGAL_TRANSITION', 'Cannot jump from PLACED to DELIVERED', {
      from: 'PLACED',
      to: 'DELIVERED',
    });
    expect(err.toEnvelope()).toEqual({
      error: {
        code: 'ILLEGAL_TRANSITION',
        message: 'Cannot jump from PLACED to DELIVERED',
        details: { from: 'PLACED', to: 'DELIVERED' },
      },
    });
  });
});

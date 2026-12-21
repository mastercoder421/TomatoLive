import { describe, expect, it } from 'vitest';
import { resolveTestDatabaseUrl } from '../src/modules/common/test-db-guard.js';

describe('common/test-db-guard', () => {
  it('throws loudly when TEST_DATABASE_URL is missing or blank', () => {
    expect(() => resolveTestDatabaseUrl({})).toThrow(/TEST_DATABASE_URL is required/);
    expect(() => resolveTestDatabaseUrl({ TEST_DATABASE_URL: '   ' })).toThrow(
      /TEST_DATABASE_URL is required/,
    );
  });

  it('refuses to run when TEST_DATABASE_URL equals DATABASE_URL or DATABASE_URL_DIRECT', () => {
    expect(() =>
      resolveTestDatabaseUrl({
        DATABASE_URL: 'postgres://u:p@ep-main.neon.tech:5432/neondb?sslmode=require',
        TEST_DATABASE_URL: 'postgres://u:p@ep-main.neon.tech:5432/neondb?sslmode=require',
      }),
    ).toThrow(/Refusing to run against DATABASE_URL/);

    // Different query string / default port still resolves to same DB identity.
    expect(() =>
      resolveTestDatabaseUrl({
        DATABASE_URL_DIRECT: 'postgres://u:p@EP-MAIN.neon.tech/neondb',
        TEST_DATABASE_URL: 'postgres://u:p@ep-main.neon.tech:5432/neondb?sslmode=require',
      }),
    ).toThrow(/Refusing to run against DATABASE_URL_DIRECT/);
  });

  it('accepts a distinct test database URL', () => {
    const testUrl = 'postgres://u:p@ep-test.neon.tech/neondb?sslmode=require';
    expect(
      resolveTestDatabaseUrl({
        DATABASE_URL: 'postgres://u:p@ep-main.neon.tech/neondb?sslmode=require',
        TEST_DATABASE_URL: testUrl,
      }),
    ).toBe(testUrl);
  });
});

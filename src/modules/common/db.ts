import pg from 'pg';
import type { Logger } from 'pino';

const { Pool } = pg;

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;

export interface Queryable {
  query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<T>>;
}

export interface CreatePoolOptions {
  connectionString: string;
  max: number;
  logger: Logger;
  ssl?: boolean;
}

function shouldUseSsl(connectionString: string, explicitSsl?: boolean): boolean | { rejectUnauthorized: boolean } {
  if (explicitSsl === false) return false;
  if (explicitSsl === true) return { rejectUnauthorized: false };
  try {
    const url = new URL(connectionString);
    const sslMode = url.searchParams.get('sslmode');
    if (sslMode === 'disable') return false;
    if (
      sslMode === 'require' ||
      sslMode === 'verify-full' ||
      url.hostname.includes('neon.tech')
    ) {
      return { rejectUnauthorized: false };
    }
  } catch {
    // Ignore parse errors; let pg report invalid connection strings.
  }
  return false;
}

/**
 * Creates a small pg.Pool tuned for Neon free tier limits.
 * Always attaches an 'error' listener so dropped idle connections do not crash Node.
 */
export function createDbPool(options: CreatePoolOptions): pg.Pool {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    ssl: shouldUseSsl(options.connectionString, options.ssl),
  });

  pool.on('error', (err) => {
    options.logger.error({ err }, 'Unexpected error on idle PostgreSQL client');
  });

  return pool;
}

export interface ConnectRetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  logger: Logger;
}

/**
 * Neon free-tier databases sleep when idle and can take several seconds to wake.
 * Retry the initial connectivity probe with capped exponential backoff.
 */
export async function waitForDatabase(
  pool: pg.Pool,
  options: ConnectRetryOptions,
): Promise<void> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      await pool.query('SELECT 1');
      options.logger.info({ attempt }, 'PostgreSQL connection established');
      return;
    } catch (err) {
      if (attempt >= options.maxRetries) {
        options.logger.error({ err, attempt }, 'Failed to connect to PostgreSQL after max retries');
        throw err;
      }
      const delayMs = Math.min(options.baseDelayMs * Math.pow(2, attempt - 1), 10_000);
      options.logger.warn(
        { err, attempt, nextRetryMs: delayMs },
        'PostgreSQL connection failed (cold start?), retrying',
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve original error if rollback also fails on a dropped connection.
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Postgres returns NUMERIC(12,2) columns as strings via node-postgres to avoid
 * silent precision loss. Convert explicitly to a 2-decimal JS number for JSON responses.
 */
export function parseMoney(value: string | number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric money value: ${String(value)}`);
  }
  return Math.round(num * 100) / 100;
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

import 'dotenv/config';
import { createDbPool, waitForDatabase } from '../src/modules/common/db.js';
import { createLogger } from '../src/modules/common/logger.js';
import { runPendingMigrations } from '../src/modules/common/migrations.js';
import { resolveTestDatabaseUrl } from '../src/modules/common/test-db-guard.js';

async function run(): Promise<void> {
  const testDbUrl = resolveTestDatabaseUrl();

  // Explicitly override both variables for this process so nothing targets the main DB.
  process.env['DATABASE_URL'] = testDbUrl;
  process.env['DATABASE_URL_DIRECT'] = testDbUrl;

  const logger = createLogger(process.env['LOG_LEVEL'] ?? 'info');
  const pool = createDbPool({ connectionString: testDbUrl, max: 2, logger });

  try {
    await waitForDatabase(pool, {
      maxRetries: Number(process.env['PG_CONNECT_MAX_RETRIES'] ?? 10),
      baseDelayMs: Number(process.env['PG_CONNECT_RETRY_BASE_MS'] ?? 500),
      logger,
    });

    await runPendingMigrations(pool, logger);
  } finally {
    await pool.end();
  }
}

run().catch((err: unknown) => {
  console.error('Test migration failed:', err);
  process.exit(1);
});

import 'dotenv/config';
import { createDbPool, waitForDatabase } from '../src/modules/common/db.js';
import { createLogger } from '../src/modules/common/logger.js';
import { runPendingMigrations } from '../src/modules/common/migrations.js';

async function run(): Promise<void> {
  const connectionString =
    process.env['DATABASE_URL_DIRECT']?.trim() || process.env['DATABASE_URL']?.trim();
  if (!connectionString) {
    throw new Error('DATABASE_URL or DATABASE_URL_DIRECT is required to run migrations');
  }

  const logger = createLogger(process.env['LOG_LEVEL'] ?? 'info');
  const pool = createDbPool({ connectionString, max: 2, logger });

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
  console.error('Migration failed:', err);
  process.exit(1);
});

import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, waitForDatabase, withTransaction } from '../src/modules/common/db.js';
import { createLogger } from '../src/modules/common/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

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

    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const appliedRes = await pool.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations ORDER BY filename ASC',
    );
    const applied = new Set(appliedRes.rows.map((r) => r.filename));

    const entries = await fs.readdir(migrationsDir);
    const sqlFiles = entries.filter((f) => f.endsWith('.sql')).sort();

    let count = 0;
    for (const filename of sqlFiles) {
      if (applied.has(filename)) {
        logger.debug({ filename }, 'Skipping already-applied migration');
        continue;
      }

      const fullPath = path.join(migrationsDir, filename);
      const sql = await fs.readFile(fullPath, 'utf8');

      logger.info({ filename }, 'Applying migration');
      await withTransaction(pool, async (client) => {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
      });
      count += 1;
    }

    logger.info({ appliedCount: count, totalFiles: sqlFiles.length }, 'Migrations complete');
  } finally {
    await pool.end();
  }
}

run().catch((err: unknown) => {
  console.error('Migration failed:', err);
  process.exit(1);
});

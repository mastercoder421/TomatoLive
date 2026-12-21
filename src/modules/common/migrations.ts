import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import type { DbPool } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Resolves to <repo>/migrations both from src/modules/common and dist/modules/common.
const defaultMigrationsDir = path.resolve(__dirname, '../../../migrations');

// Fixed advisory lock ID so concurrent test workers auto-migrating never collide.
const MIGRATION_ADVISORY_LOCK_ID = 724910421;

export interface RunMigrationsResult {
  appliedCount: number;
  totalFiles: number;
}

export async function runPendingMigrations(
  pool: DbPool,
  logger: Logger,
  migrationsDir: string = defaultMigrationsDir,
): Promise<RunMigrationsResult> {
  const lockClient = await pool.connect();
  try {
    await lockClient.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_ID]);

    await lockClient.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const appliedRes = await lockClient.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations ORDER BY filename ASC',
    );
    const applied = new Set(appliedRes.rows.map((r) => r.filename));

    const entries = await fs.readdir(migrationsDir);
    const sqlFiles = entries.filter((f) => f.endsWith('.sql')).sort();

    let appliedCount = 0;
    for (const filename of sqlFiles) {
      if (applied.has(filename)) {
        logger.debug({ filename }, 'Skipping already-applied migration');
        continue;
      }

      const fullPath = path.join(migrationsDir, filename);
      const sql = await fs.readFile(fullPath, 'utf8');

      logger.info({ filename }, 'Applying migration');
      await lockClient.query('BEGIN');
      try {
        await lockClient.query(sql);
        await lockClient.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
        await lockClient.query('COMMIT');
      } catch (err) {
        try {
          await lockClient.query('ROLLBACK');
        } catch {
          // Preserve original error if rollback also fails.
        }
        throw err;
      }
      appliedCount += 1;
    }

    logger.info({ appliedCount, totalFiles: sqlFiles.length }, 'Migrations complete');
    return { appliedCount, totalFiles: sqlFiles.length };
  } finally {
    try {
      await lockClient.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_ID]);
    } catch {
      // Ignore unlock error if connection dropped.
    }
    lockClient.release();
  }
}

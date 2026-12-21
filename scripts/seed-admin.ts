import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { createDbPool, waitForDatabase } from '../src/modules/common/db.js';
import { createLogger } from '../src/modules/common/logger.js';

async function run(): Promise<void> {
  const connectionString =
    process.env['DATABASE_URL_DIRECT']?.trim() || process.env['DATABASE_URL']?.trim();
  const email = process.env['ADMIN_EMAIL']?.trim().toLowerCase();
  const password = process.env['ADMIN_PASSWORD'];

  if (!connectionString) {
    throw new Error('DATABASE_URL or DATABASE_URL_DIRECT is required');
  }
  if (!email || !password) {
    throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD env variables are required');
  }
  if (password.length < 8) {
    throw new Error('ADMIN_PASSWORD must be at least 8 characters');
  }

  const logger = createLogger(process.env['LOG_LEVEL'] ?? 'info');
  const pool = createDbPool({ connectionString, max: 2, logger });

  try {
    await waitForDatabase(pool, {
      maxRetries: Number(process.env['PG_CONNECT_MAX_RETRIES'] ?? 10),
      baseDelayMs: Number(process.env['PG_CONNECT_RETRY_BASE_MS'] ?? 500),
      logger,
    });

    const passwordHash = await bcrypt.hash(password, 10);

    const res = await pool.query<{ id: string; email: string; role: string }>(
      `INSERT INTO users (role, name, email, password_hash)
       VALUES ('admin', 'Admin', $1, $2)
       ON CONFLICT (lower(email)) WHERE email IS NOT NULL
       DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'
       RETURNING id, email, role`,
      [email, passwordHash],
    );

    const admin = res.rows[0];
    logger.info({ adminId: admin?.id, email: admin?.email }, 'Admin user seeded');
  } finally {
    await pool.end();
  }
}

run().catch((err: unknown) => {
  console.error('Admin seed failed:', err);
  process.exit(1);
});

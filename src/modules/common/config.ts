import 'dotenv/config';
import { z } from 'zod';

/**
 * Parses boolean env strings strictly.
 * Avoids z.coerce.boolean() because Boolean("false") evaluates to true.
 */
const envBoolean = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val === '') return defaultValue;
      const normalized = val.trim().toLowerCase();
      if (['true', '1', 'yes'].includes(normalized)) return true;
      if (['false', '0', 'no'].includes(normalized)) return false;
      throw new Error(`Invalid boolean env value: "${val}"`);
    });

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),

  // Pooled URL for API queries; direct (non-pooled) URL for pg-boss (Neon requirement).
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DATABASE_URL_DIRECT: z.string().min(1).optional(),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  PG_CONNECT_MAX_RETRIES: z.coerce.number().int().min(1).max(30).default(10),
  PG_CONNECT_RETRY_BASE_MS: z.coerce.number().int().min(50).max(10000).default(500),

  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN: z.string().min(1).default('24h'),

  WEBHOOK_SECRET: z.string().min(1, 'WEBHOOK_SECRET is required'),
  WEBHOOK_REPLAY_WINDOW_SECONDS: z.coerce.number().int().min(1).default(300),
  REQUIRE_PAYMENT_FOR_ACCEPT: envBoolean(true),

  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_RADIUS_MAX_KM: z.coerce.number().positive().default(10),
  DISPATCH_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(10),
  PGBOSS_POLL_INTERVAL_SECONDS: z.coerce.number().positive().default(1),

  GEMINI_API_KEY: z.string().optional(),
  EVAL_MODE: envBoolean(false),
  CORS_ORIGINS: z.string().default('http://localhost:3001'),
});

export type AppConfig = z.infer<typeof configSchema> & {
  readonly databaseUrlDirect: string;
  readonly corsOrigins: string[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${details}`);
  }

  if (parsed.data.DISPATCH_RADIUS_MAX_KM < parsed.data.DISPATCH_RADIUS_KM) {
    throw new Error(
      'Invalid configuration: DISPATCH_RADIUS_MAX_KM must be >= DISPATCH_RADIUS_KM',
    );
  }

  const corsOrigins = parsed.data.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  return {
    ...parsed.data,
    // Fall back to DATABASE_URL when a separate direct Neon URL is not set (e.g. local Docker).
    databaseUrlDirect: parsed.data.DATABASE_URL_DIRECT ?? parsed.data.DATABASE_URL,
    corsOrigins: corsOrigins.length > 0 ? corsOrigins : ['http://localhost:3001'],
  };
}

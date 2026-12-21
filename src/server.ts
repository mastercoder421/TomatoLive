import 'dotenv/config';
import http from 'node:http';
import { createApp } from './app.js';
import { loadConfig } from './modules/common/config.js';
import { systemClock } from './modules/common/clock.js';
import { createDbPool, waitForDatabase } from './modules/common/db.js';
import { createLogger } from './modules/common/logger.js';
import { PgAuthRepository } from './modules/auth/repository.js';
import { AuthService } from './modules/auth/service.js';
import { PgOrdersRepository } from './modules/orders/repository.js';
import { OrderService } from './modules/orders/service.js';
import { PgPaymentsRepository } from './modules/payments/repository.js';
import { PaymentService } from './modules/payments/service.js';
import { InProcessTrackingBus } from './modules/tracking/bus.js';
import { PgTrackingRepository, TrackingService } from './modules/tracking/service.js';
import { GeminiLlmClient } from './modules/support/llm.js';
import { SupportService } from './modules/support/service.js';
import { PgSupportRepository } from './modules/support/tools.js';
import { createWorker } from './worker.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);

  const pool = createDbPool({
    connectionString: config.DATABASE_URL,
    max: config.PG_POOL_MAX,
    logger,
  });

  await waitForDatabase(pool, {
    maxRetries: config.PG_CONNECT_MAX_RETRIES,
    baseDelayMs: config.PG_CONNECT_RETRY_BASE_MS,
    logger,
  });

  const trackingBus = new InProcessTrackingBus();
  const trackingService = new TrackingService(new PgTrackingRepository(pool), trackingBus, {
    clock: systemClock,
  });

  // Start worker (pg-boss on direct Neon URL, offline sweeper, ~1s location buffer, reconciler).
  const worker = createWorker({
    pool,
    databaseUrlDirect: config.databaseUrlDirect,
    logger,
    clock: systemClock,
    dispatchRadiusKm: config.DISPATCH_RADIUS_KM,
    dispatchRadiusMaxKm: config.DISPATCH_RADIUS_MAX_KM,
    dispatchWorkerConcurrency: config.DISPATCH_WORKER_CONCURRENCY,
    pgBossPollIntervalSeconds: config.PGBOSS_POLL_INTERVAL_SECONDS,
    onLocationsFlushed: (pings) => {
      void trackingService.handleLocationsFlushed(pings).catch((err: unknown) => {
        logger.error({ err }, 'Failed to emit tracking updates for flushed locations');
      });
    },
  });
  await worker.start();

  const authService = new AuthService(new PgAuthRepository(pool), {
    jwtSecret: config.JWT_SECRET,
    jwtExpiresIn: config.JWT_EXPIRES_IN,
  });

  const ordersService = new OrderService(new PgOrdersRepository(pool), {
    requirePaymentForAccept: config.REQUIRE_PAYMENT_FOR_ACCEPT,
    logger,
    onStatusChanged: (orderId, fromStatus, toStatus, actorRole) => {
      trackingService.emitStatusChanged(orderId, fromStatus, toStatus, actorRole);
    },
    onOrderReady: async (orderId) => {
      await worker.scheduler.enqueueDispatchOrder({
        orderId,
        attempt: 1,
        excludedRiderIds: [],
      });
    },
  });

  const paymentsService = new PaymentService(new PgPaymentsRepository(pool), {
    webhookSecret: config.WEBHOOK_SECRET,
    replayWindowSeconds: config.WEBHOOK_REPLAY_WINDOW_SECONDS,
    clock: systemClock,
    onOrderAccepted: (orderId) => {
      trackingService.emitStatusChanged(orderId, 'PLACED', 'ACCEPTED', 'system');
    },
  });

  const supportService = new SupportService(new PgSupportRepository(pool), {
    llmClient: config.GEMINI_API_KEY ? new GeminiLlmClient(config.GEMINI_API_KEY) : null,
    clock: systemClock,
  });

  const app = createApp({
    logger,
    jwtSecret: config.JWT_SECRET,
    checkDb: async () => {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
    authService,
    ordersService,
    paymentsService,
    locationBuffer: worker.locationBuffer,
    dispatchService: worker.dispatchService,
    trackingService,
    supportService,
    evalMode: config.EVAL_MODE,
    evalPool: pool,
    webhookSecret: config.WEBHOOK_SECRET,
    corsOrigins: config.corsOrigins,
    clock: systemClock,
  });

  const server = http.createServer(app);

  server.listen(config.PORT, () => {
    logger.info({ port: config.PORT, env: config.NODE_ENV }, 'Tomato Live API listening');
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down gracefully');

    const forceTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.close((closeErr) => {
      if (closeErr) {
        logger.error({ err: closeErr }, 'Error closing HTTP server');
      }
      void worker
        .stop()
        .catch((workerErr: unknown) => {
          logger.error({ err: workerErr }, 'Error stopping worker');
        })
        .then(() => pool.end())
        .then(() => {
          logger.info('Database pool closed; exit clean');
          process.exit(closeErr ? 1 : 0);
        })
        .catch((dbErr: unknown) => {
          logger.error({ err: dbErr }, 'Error closing database pool');
          process.exit(1);
        });
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});

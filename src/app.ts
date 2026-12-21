import cors from 'cors';
import express, { type Express } from 'express';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import type { Logger } from 'pino';
import { openApiSpec } from './docs/openapi.js';
import { createErrorHandler, notFoundHandler } from './modules/common/errors.js';
import type { AuthService } from './modules/auth/service.js';
import { createAuthRouter } from './modules/auth/router.js';
import { createRequireAuth } from './modules/auth/middleware.js';
import type { OrderService } from './modules/orders/service.js';
import { createOrdersRouter } from './modules/orders/router.js';
import type { PaymentService } from './modules/payments/service.js';
import { createPaymentsWebhookRouter } from './modules/payments/router.js';
import type { LocationBuffer } from './modules/riders/location-buffer.js';
import { createRidersRouter } from './modules/riders/router.js';
import type { DispatchService } from './modules/dispatch/service.js';
import { createRiderOffersRouter } from './modules/dispatch/router.js';
import type { TrackingService } from './modules/tracking/service.js';
import { createTrackingRouter } from './modules/tracking/router.js';
import type { SupportService } from './modules/support/service.js';
import { createAdminDelayReasonsRouter, createSupportRouter } from './modules/support/router.js';
import { createEvalRouter } from './modules/eval/router.js';
import { createDevMockPaymentRouter } from './modules/eval/dev-mock-payment-router.js';
import type { DbPool } from './modules/common/db.js';
import { systemClock, type Clock } from './modules/common/clock.js';

export interface CreateAppDeps {
  logger: Logger;
  jwtSecret: string;
  checkDb: () => Promise<boolean>;
  authService: AuthService;
  ordersService?: OrderService;
  paymentsService?: PaymentService;
  locationBuffer?: LocationBuffer;
  dispatchService?: DispatchService;
  trackingService?: TrackingService;
  supportService?: SupportService;
  evalMode?: boolean;
  evalPool?: DbPool;
  webhookSecret?: string;
  corsOrigins?: string[];
  clock?: Clock;
}

export function createApp(deps: CreateAppDeps): Express {
  const app = express();
  app.disable('x-powered-by');

  const allowedOrigins = new Set(deps.corsOrigins ?? ['http://localhost:3001']);
  app.use(
    cors({
      origin: (origin, callback) => {
        // Non-browser clients (curl, webhooks, server-to-server) send no Origin header.
        if (!origin || allowedOrigins.has(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'Last-Event-ID'],
      credentials: false,
    }),
  );

  app.use(
    pinoHttp({
      logger: deps.logger,
      autoLogging: {
        ignore: (req) => req.url === '/health',
      },
    }),
  );

  // Health endpoint responds 200 when DB is reachable, 503 otherwise (used by Render & UptimeRobot).
  app.get('/health', (_req, res) => {
    void deps
      .checkDb()
      .then((dbOk) => {
        if (dbOk) {
          res.status(200).json({ status: 'ok', db: 'up', timestamp: new Date().toISOString() });
        } else {
          res.status(503).json({ status: 'degraded', db: 'down', timestamp: new Date().toISOString() });
        }
      })
      .catch(() => {
        res.status(503).json({ status: 'degraded', db: 'down', timestamp: new Date().toISOString() });
      });
  });

  app.get('/docs.json', (_req, res) => {
    res.status(200).json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // IMPORTANT: Mount payment webhook BEFORE express.json() so HMAC verifies raw wire bytes.
  if (deps.paymentsService) {
    app.use('/api/payments', createPaymentsWebhookRouter(deps.paymentsService));
  }

  app.use(express.json({ limit: '1mb' }));

  app.use('/api/auth', createAuthRouter(deps.authService));

  // Mount SSE /track with ?token=<jwt> support before general /api/orders routes.
  if (deps.trackingService) {
    const requireSseAuth = createRequireAuth(deps.jwtSecret, { allowQueryToken: true });
    app.use(
      '/api/orders',
      requireSseAuth,
      createTrackingRouter(deps.trackingService, {
        clock: deps.clock ?? systemClock,
      }),
    );
  }

  const requireAuth = createRequireAuth(deps.jwtSecret);
  if (deps.ordersService) {
    app.use('/api/orders', requireAuth, createOrdersRouter(deps.ordersService));
  }
  if (deps.locationBuffer) {
    app.use('/api/riders', requireAuth, createRidersRouter(deps.locationBuffer));
  }
  if (deps.dispatchService) {
    app.use('/api/riders', requireAuth, createRiderOffersRouter(deps.dispatchService));
  }
  if (deps.supportService) {
    app.use('/api/support', requireAuth, createSupportRouter(deps.supportService));
    app.use('/api/admin', requireAuth, createAdminDelayReasonsRouter(deps.supportService));
  }
  if (deps.evalMode && deps.evalPool) {
    app.use(
      '/api/eval',
      createEvalRouter({
        pool: deps.evalPool,
        jwtSecret: deps.jwtSecret,
        clock: deps.clock ?? systemClock,
        tokenExpiresIn: '24h',
      }),
    );
  }
  if (deps.evalMode && deps.ordersService && deps.paymentsService && deps.webhookSecret) {
    app.use(
      '/api/dev',
      requireAuth,
      createDevMockPaymentRouter({
        ordersService: deps.ordersService,
        paymentsService: deps.paymentsService,
        webhookSecret: deps.webhookSecret,
        clock: deps.clock ?? systemClock,
      }),
    );
  }

  app.use(notFoundHandler);
  app.use(createErrorHandler(deps.logger));

  return app;
}

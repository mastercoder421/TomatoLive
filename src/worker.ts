import 'dotenv/config';
import PgBoss from 'pg-boss';
import type { Logger } from 'pino';
import type { Clock } from './modules/common/clock.js';
import type { DbPool } from './modules/common/db.js';
import {
  QUEUE_DISPATCH_ORDER,
  QUEUE_OFFER_TIMEOUT,
  type DispatchOrderPayload,
  type DispatchScheduler,
  type OfferTimeoutPayload,
} from './modules/dispatch/types.js';
import { DispatchService } from './modules/dispatch/service.js';
import { LocationBuffer, sweepOfflineRiders } from './modules/riders/location-buffer.js';
import { PgRidersRepository } from './modules/riders/repository.js';

function resolveBossSsl(connectionString: string): boolean | { rejectUnauthorized: boolean } {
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
    // Let pg-boss report malformed connection strings.
  }
  return false;
}

export class PgBossDispatchScheduler implements DispatchScheduler {
  constructor(private readonly boss: PgBoss) {}

  async enqueueDispatchOrder(
    payload: DispatchOrderPayload,
    delaySeconds?: number,
  ): Promise<void> {
    const options: PgBoss.SendOptions = {
      retryLimit: 3,
      retryDelay: 2,
      retryBackoff: true,
      singletonKey: `${payload.orderId}:${payload.attempt}:${payload.excludedRiderIds.length}`,
    };

    if (delaySeconds !== undefined && delaySeconds > 0) {
      await this.boss.sendAfter(QUEUE_DISPATCH_ORDER, payload, options, delaySeconds);
    } else {
      await this.boss.send(QUEUE_DISPATCH_ORDER, payload, options);
    }
  }

  async scheduleOfferTimeout(payload: OfferTimeoutPayload, runAt: Date): Promise<void> {
    await this.boss.sendAfter(
      QUEUE_OFFER_TIMEOUT,
      payload,
      {
        singletonKey: payload.offerId,
        retryLimit: 3,
        retryDelay: 2,
      },
      runAt,
    );
  }
}

export interface CreateWorkerDeps {
  pool: DbPool;
  databaseUrlDirect: string;
  logger: Logger;
  clock: Clock;
  dispatchRadiusKm: number;
  dispatchRadiusMaxKm: number;
  dispatchWorkerConcurrency?: number;
  pgBossPollIntervalSeconds: number;
  offerTtlSeconds?: number;
  offlineSweeperIntervalMs?: number;
  reconcilerIntervalMs?: number;
  locationFlushIntervalMs?: number;
  onLocationsFlushed?: (
    pings: Array<{ riderId: string; lat: number; lng: number; recordedAt: Date }>,
  ) => void;
}

export interface WorkerRuntime {
  boss: PgBoss;
  locationBuffer: LocationBuffer;
  dispatchService: DispatchService;
  scheduler: DispatchScheduler;
  ridersRepo: PgRidersRepository;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Isolated background worker module. Runs inside the API process on Render free tier
 * for cost efficiency, while keeping a clean boundary so it can be deployed separately later.
 */
export function createWorker(deps: CreateWorkerDeps): WorkerRuntime {
  const boss = new PgBoss({
    connectionString: deps.databaseUrlDirect,
    max: 2,
    ssl: resolveBossSsl(deps.databaseUrlDirect),
  });

  boss.on('error', (err) => {
    deps.logger.error({ err }, 'pg-boss worker error');
  });

  const scheduler = new PgBossDispatchScheduler(boss);
  const ridersRepo = new PgRidersRepository(deps.pool);
  const locationBuffer = new LocationBuffer(ridersRepo, {
    clock: deps.clock,
    logger: deps.logger,
    flushIntervalMs: deps.locationFlushIntervalMs ?? 1_000,
    onFlushed: deps.onLocationsFlushed,
  });

  const dispatchService = new DispatchService(deps.pool, {
    radiusKm: deps.dispatchRadiusKm,
    maxRadiusKm: deps.dispatchRadiusMaxKm,
    offerTtlSeconds: deps.offerTtlSeconds ?? 30,
    clock: deps.clock,
    logger: deps.logger,
    scheduler,
  });

  const sweeperIntervalMs = deps.offlineSweeperIntervalMs ?? 10_000;
  const reconcilerIntervalMs = deps.reconcilerIntervalMs ?? 30_000;
  let sweeperTimer: NodeJS.Timeout | null = null;
  let reconcilerTimer: NodeJS.Timeout | null = null;
  let started = false;

  const start = async (): Promise<void> => {
    if (started) return;
    started = true;

    await boss.start();
    // pg-boss v10 requires explicit queue creation before send/work.
    await boss.createQueue(QUEUE_DISPATCH_ORDER);
    await boss.createQueue(QUEUE_OFFER_TIMEOUT);

    const pollSeconds = deps.pgBossPollIntervalSeconds;
    const dispatchConcurrency = deps.dispatchWorkerConcurrency ?? 4;

    // Register multiple concurrent workers so 300 orders over 2 minutes dispatch in parallel
    // instead of blocking serially behind one Neon round-trip at a time.
    for (let i = 0; i < dispatchConcurrency; i += 1) {
      await boss.work<DispatchOrderPayload>(
        QUEUE_DISPATCH_ORDER,
        { pollingIntervalSeconds: pollSeconds, batchSize: 1 },
        async (jobs) => {
          for (const job of jobs) {
            await dispatchService.dispatchOrder(job.data);
          }
        },
      );
    }

    for (let i = 0; i < 2; i += 1) {
      await boss.work<OfferTimeoutPayload>(
        QUEUE_OFFER_TIMEOUT,
        { pollingIntervalSeconds: pollSeconds, batchSize: 1 },
        async (jobs) => {
          for (const job of jobs) {
            await dispatchService.handleOfferTimeout(job.data);
          }
        },
      );
    }

    locationBuffer.start();

    sweeperTimer = setInterval(() => {
      void sweepOfflineRiders(ridersRepo, {
        clock: deps.clock,
        staleThresholdMs: 60_000,
      })
        .then((offlineIds) => {
          if (offlineIds.length > 0) {
            deps.logger.info({ count: offlineIds.length }, 'Marked stale riders OFFLINE');
          }
        })
        .catch((err: unknown) => {
          deps.logger.error({ err }, 'Offline rider sweeper failed');
        });
    }, sweeperIntervalMs);
    sweeperTimer.unref();

    reconcilerTimer = setInterval(() => {
      void dispatchService.reconcileReadyOrders().catch((err: unknown) => {
        deps.logger.error({ err }, 'Dispatch reconciler failed');
      });
    }, reconcilerIntervalMs);
    reconcilerTimer.unref();

    deps.logger.info(
      {
        pollSeconds,
        sweeperIntervalMs,
        reconcilerIntervalMs,
        radiusKm: deps.dispatchRadiusKm,
        maxRadiusKm: deps.dispatchRadiusMaxKm,
      },
      'Tomato Live worker started',
    );
  };

  const stop = async (): Promise<void> => {
    if (sweeperTimer) {
      clearInterval(sweeperTimer);
      sweeperTimer = null;
    }
    if (reconcilerTimer) {
      clearInterval(reconcilerTimer);
      reconcilerTimer = null;
    }
    await locationBuffer.stop();
    await boss.stop({ graceful: true, timeout: 5_000 });
    deps.logger.info('Tomato Live worker stopped');
  };

  return {
    boss,
    locationBuffer,
    dispatchService,
    scheduler,
    ridersRepo,
    start,
    stop,
  };
}

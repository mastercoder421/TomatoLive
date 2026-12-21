import type { Logger } from 'pino';
import type { Clock } from '../common/clock.js';
import type { RidersRepository } from './repository.js';
import type { RiderLocationPing } from './types.js';

export interface LocationBufferOptions {
  flushIntervalMs?: number;
  historyMinIntervalMs?: number;
  clock: Clock;
  logger: Logger;
  /** Optional listener invoked after pings commit (used by SSE tracking in Phase 6). */
  onFlushed?: (pings: RiderLocationPing[]) => void;
}

/**
 * Buffers rider GPS pings in memory and flushes at most once per ~1s as a single
 * batched DB update where the latest position per rider wins.
 */
export class LocationBuffer {
  private readonly pending = new Map<string, RiderLocationPing>();
  private readonly lastHistoryWriteMs = new Map<string, number>();
  private readonly flushIntervalMs: number;
  private readonly historyMinIntervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;

  constructor(
    private readonly repo: RidersRepository,
    private readonly options: LocationBufferOptions,
  ) {
    this.flushIntervalMs = options.flushIntervalMs ?? 1_000;
    this.historyMinIntervalMs = options.historyMinIntervalMs ?? 30_000;
  }

  enqueue(riderId: string, lat: number, lng: number): RiderLocationPing {
    const ping: RiderLocationPing = {
      riderId,
      lat,
      lng,
      recordedAt: this.options.clock.now(),
    };
    // Map overwrite coalesces multiple pings from the same rider within a flush window.
    this.pending.set(riderId, ping);
    return ping;
  }

  getPendingCount(): number {
    return this.pending.size;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush().catch((err: unknown) => {
        this.options.logger.error({ err }, 'Failed to flush rider location buffer');
      });
    }, this.flushIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  async flush(): Promise<number> {
    if (this.flushing || this.pending.size === 0) {
      return 0;
    }
    this.flushing = true;

    // Drain into a local snapshot so incoming pings during the DB write go into the next batch.
    const batch = Array.from(this.pending.values());
    this.pending.clear();

    const historyBatch: RiderLocationPing[] = [];
    for (const ping of batch) {
      const tsMs = ping.recordedAt.getTime();
      const prevMs = this.lastHistoryWriteMs.get(ping.riderId);
      if (prevMs === undefined || tsMs - prevMs >= this.historyMinIntervalMs) {
        historyBatch.push(ping);
      }
    }

    try {
      const updatedCount = await this.repo.batchUpsertLocations(batch, historyBatch);
      for (const ping of historyBatch) {
        this.lastHistoryWriteMs.set(ping.riderId, ping.recordedAt.getTime());
      }
      if (this.options.onFlushed && batch.length > 0) {
        this.options.onFlushed(batch);
      }
      return updatedCount;
    } catch (err) {
      // Re-queue unsent pings only if no newer ping arrived for that rider while flushing.
      for (const ping of batch) {
        if (!this.pending.has(ping.riderId)) {
          this.pending.set(ping.riderId, ping);
        }
      }
      throw err;
    } finally {
      this.flushing = false;
    }
  }
}

export interface OfflineSweeperOptions {
  staleThresholdMs?: number;
  clock: Clock;
}

export async function sweepOfflineRiders(
  repo: RidersRepository,
  options: OfflineSweeperOptions,
): Promise<string[]> {
  const staleMs = options.staleThresholdMs ?? 60_000;
  const cutoff = new Date(options.clock.now().getTime() - staleMs);
  return repo.sweepOfflineRiders(cutoff);
}

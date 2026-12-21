import { Router, type Response } from 'express';
import { getAuthUser } from '../auth/middleware.js';
import type { Clock } from '../common/clock.js';
import { asyncHandler } from '../common/errors.js';
import { validateRequest } from '../common/validate.js';
import { orderIdParamSchema } from '../orders/schemas.js';
import type { TrackingEventEnvelope } from './bus.js';
import type { TrackingService } from './service.js';

function writeSseEvent(res: Response, envelope: TrackingEventEnvelope): void {
  res.write(`id: ${envelope.id}\n`);
  res.write(`event: ${envelope.event}\n`);
  res.write(`data: ${JSON.stringify(envelope.data)}\n\n`);
}

export interface TrackingRouterOptions {
  clock: Clock;
  heartbeatIntervalMs?: number;
}

export function createTrackingRouter(
  trackingService: TrackingService,
  options: TrackingRouterOptions,
): Router {
  const router = Router();
  const heartbeatMs = options.heartbeatIntervalMs ?? 15_000;

  router.get(
    '/:id/track',
    validateRequest({ params: orderIdParamSchema }),
    asyncHandler(async (req, res) => {
      const actor = getAuthUser(req);
      const orderId = req.params['id'] as string;

      // Authorizes customer owner or admin BEFORE opening SSE stream.
      const snapshot = await trackingService.getAuthorizedSnapshot(actor, orderId);

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const lastEventId = req.header('Last-Event-ID')?.trim();
      const replayed = lastEventId
        ? trackingService.bus.getEventsSince(orderId, lastEventId)
        : null;

      if (replayed && replayed.length > 0) {
        for (const evt of replayed) {
          writeSseEvent(res, evt);
        }
      } else {
        const snapshotEvent: TrackingEventEnvelope = {
          id: '0',
          event: 'snapshot',
          data: snapshot,
        };
        writeSseEvent(res, snapshotEvent);
      }

      const unsubscribe = trackingService.bus.subscribe(orderId, (evt) => {
        if (!res.writableEnded) {
          writeSseEvent(res, evt);
        }
      });

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) {
          res.write(`: heartbeat ${options.clock.now().toISOString()}\n\n`);
        }
      }, heartbeatMs);
      heartbeat.unref();

      const cleanup = (): void => {
        clearInterval(heartbeat);
        unsubscribe();
      };

      req.on('close', cleanup);
      res.on('close', cleanup);
    }),
  );

  return router;
}

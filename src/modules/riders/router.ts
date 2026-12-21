import { Router } from 'express';
import { assertRiderOwnership, getAuthUser } from '../auth/middleware.js';
import { asyncHandler } from '../common/errors.js';
import { validateRequest } from '../common/validate.js';
import type { LocationBuffer } from './location-buffer.js';
import {
  riderIdParamSchema,
  riderLocationBodySchema,
  type RiderLocationInput,
} from './types.js';

export function createRidersRouter(locationBuffer: LocationBuffer): Router {
  const router = Router();

  router.post(
    '/:id/location',
    validateRequest({ params: riderIdParamSchema, body: riderLocationBodySchema }),
    asyncHandler(async (req, res) => {
      const actor = getAuthUser(req);
      const riderId = req.params['id'] as string;
      assertRiderOwnership(actor, riderId);

      const body = req.body as RiderLocationInput;
      const ping = locationBuffer.enqueue(riderId, body.lat, body.lng);

      res.status(202).json({
        accepted: true,
        rider_id: ping.riderId,
        lat: ping.lat,
        lng: ping.lng,
        timestamp: ping.recordedAt.toISOString(),
      });
    }),
  );

  return router;
}

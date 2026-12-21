import { Router } from 'express';
import { assertRiderOwnership, getAuthUser } from '../auth/middleware.js';
import { asyncHandler } from '../common/errors.js';
import { validateRequest } from '../common/validate.js';
import { riderIdParamSchema } from '../riders/types.js';
import type { DispatchService } from './service.js';
import { riderOfferParamsSchema } from './types.js';

export function createRiderOffersRouter(dispatchService: DispatchService): Router {
  const router = Router();

  router.get(
    '/:id/offers',
    validateRequest({ params: riderIdParamSchema }),
    asyncHandler(async (req, res) => {
      const actor = getAuthUser(req);
      const riderId = req.params['id'] as string;
      assertRiderOwnership(actor, riderId);

      const result = await dispatchService.listOffersForRider(riderId);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/:id/offers/:offerId/accept',
    validateRequest({ params: riderOfferParamsSchema }),
    asyncHandler(async (req, res) => {
      const actor = getAuthUser(req);
      const riderId = req.params['id'] as string;
      const offerId = req.params['offerId'] as string;
      assertRiderOwnership(actor, riderId);

      const result = await dispatchService.acceptOffer(riderId, offerId);
      res.status(200).json(result);
    }),
  );

  return router;
}

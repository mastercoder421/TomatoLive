import { Router } from 'express';
import { getAuthUser, requireRoles } from '../auth/middleware.js';
import { asyncHandler } from '../common/errors.js';
import { validateRequest } from '../common/validate.js';
import { supportAskSchema, type SupportAskInput, type SupportService } from './service.js';

export function createSupportRouter(supportService: SupportService): Router {
  const router = Router();

  router.post(
    '/ask',
    validateRequest({ body: supportAskSchema }),
    asyncHandler(async (req, res) => {
      const actor = getAuthUser(req);
      const result = await supportService.ask(actor, req.body as SupportAskInput);
      res.status(200).json(result);
    }),
  );

  return router;
}

export function createAdminDelayReasonsRouter(supportService: SupportService): Router {
  const router = Router();

  router.get(
    '/delay-reasons',
    requireRoles('admin'),
    asyncHandler(async (_req, res) => {
      const result = await supportService.getAdminDelayReasons(50);
      res.status(200).json(result);
    }),
  );

  return router;
}

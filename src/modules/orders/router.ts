import { Router } from 'express';
import { getAuthUser } from '../auth/middleware.js';
import { AppError, asyncHandler } from '../common/errors.js';
import { validateRequest } from '../common/validate.js';
import {
  createOrderSchema,
  orderIdParamSchema,
  updateOrderStatusSchema,
  type NormalizedCreateOrderInput,
  type UpdateOrderStatusInput,
} from './schemas.js';
import type { OrderService } from './service.js';
import { toOrderResponse } from './types.js';

export function createOrdersRouter(ordersService: OrderService): Router {
  const router = Router();

  router.post(
    '/',
    validateRequest({ body: createOrderSchema }),
    asyncHandler(async (req, res) => {
      const idempotencyKey = req.header('Idempotency-Key')?.trim();
      if (!idempotencyKey) {
        throw new AppError(
          400,
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency-Key header is required',
        );
      }
      if (idempotencyKey.length > 255) {
        throw new AppError(
          400,
          'INVALID_IDEMPOTENCY_KEY',
          'Idempotency-Key header must be at most 255 characters',
        );
      }

      const actor = getAuthUser(req);
      const order = await ordersService.createOrder(
        actor,
        idempotencyKey,
        req.body as NormalizedCreateOrderInput,
      );
      res.status(201).json(toOrderResponse(order));
    }),
  );

  router.get(
    '/:id',
    validateRequest({ params: orderIdParamSchema }),
    asyncHandler(async (req, res) => {
      const actor = getAuthUser(req);
      const order = await ordersService.getOrderById(actor, req.params['id'] as string);
      res.status(200).json(toOrderResponse(order));
    }),
  );

  router.post(
    '/:id/status',
    validateRequest({ params: orderIdParamSchema, body: updateOrderStatusSchema }),
    asyncHandler(async (req, res) => {
      const actor = getAuthUser(req);
      const body = req.body as UpdateOrderStatusInput;
      const order = await ordersService.updateOrderStatus(
        actor,
        req.params['id'] as string,
        body.status,
      );
      res.status(200).json(toOrderResponse(order));
    }),
  );

  return router;
}

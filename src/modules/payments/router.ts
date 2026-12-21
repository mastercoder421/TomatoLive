import express, { Router } from 'express';
import { AppError, asyncHandler } from '../common/errors.js';
import type { PaymentService } from './service.js';

export function createPaymentsWebhookRouter(paymentService: PaymentService): Router {
  const router = Router();

  // Capture exact raw bytes solely on this route so HMAC verification is immune to
  // key reordering or whitespace changes caused by express.json().
  router.post(
    '/webhook',
    express.raw({ type: () => true, limit: '1mb' }),
    asyncHandler(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) {
        throw new AppError(400, 'INVALID_BODY', 'Expected raw webhook request body');
      }

      const result = await paymentService.handleWebhook(req.body, req.header('X-Signature'));
      res.status(200).json(result);
    }),
  );

  return router;
}

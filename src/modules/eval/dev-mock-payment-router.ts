import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { assertCustomerOrderOwner, getAuthUser } from '../auth/middleware.js';
import type { Clock } from '../common/clock.js';
import { asyncHandler } from '../common/errors.js';
import { validateRequest } from '../common/validate.js';
import type { OrderService } from '../orders/service.js';
import type { PaymentService } from '../payments/service.js';
import { buildSignatureHeader } from '../payments/signature.js';

const mockPaymentBodySchema = z.object({
  order_id: z.string().uuid(),
});

export interface DevMockPaymentRouterOptions {
  ordersService: OrderService;
  paymentsService: PaymentService;
  webhookSecret: string;
  clock: Clock;
}

/**
 * Dev/eval-only helper mounted strictly when EVAL_MODE=true.
 * Signs a real payment.succeeded payload with WEBHOOK_SECRET and routes it through
 * PaymentService.handleWebhook so signature, replay, dedupe, and amount checks are never bypassed.
 */
export function createDevMockPaymentRouter(options: DevMockPaymentRouterOptions): Router {
  const router = Router();

  router.post(
    '/mock-payment',
    validateRequest({ body: mockPaymentBodySchema }),
    asyncHandler(async (req, res) => {
      const actor = getAuthUser(req);
      const { order_id } = req.body as z.infer<typeof mockPaymentBodySchema>;

      const order = await options.ordersService.getOrderById(actor, order_id);
      assertCustomerOrderOwner(actor, order.customer_id);

      const rawBody = Buffer.from(
        JSON.stringify({
          id: `dev_evt_${crypto.randomUUID()}`,
          type: 'payment.succeeded',
          data: {
            order_id: order.id,
            amount: order.total,
          },
        }),
        'utf8',
      );
      const timestamp = Math.floor(options.clock.now().getTime() / 1000);
      const signature = buildSignatureHeader(options.webhookSecret, timestamp, rawBody);

      const result = await options.paymentsService.handleWebhook(rawBody, signature);
      res.status(200).json(result);
    }),
  );

  return router;
}

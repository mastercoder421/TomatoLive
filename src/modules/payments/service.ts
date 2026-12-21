import type { Clock } from '../common/clock.js';
import { AppError } from '../common/errors.js';
import type { PaymentsRepository } from './repository.js';
import { paymentWebhookSchema, type PaymentWebhookResult } from './schemas.js';
import { verifyWebhookSignature } from './signature.js';

export interface PaymentServiceOptions {
  webhookSecret: string;
  replayWindowSeconds: number;
  clock: Clock;
  onOrderAccepted?: (orderId: string) => void;
}

export class PaymentService {
  constructor(
    private readonly repo: PaymentsRepository,
    private readonly options: PaymentServiceOptions,
  ) {}

  async handleWebhook(
    rawBody: Buffer,
    signatureHeader: string | undefined,
  ): Promise<PaymentWebhookResult> {
    verifyWebhookSignature({
      secret: this.options.webhookSecret,
      headerValue: signatureHeader,
      rawBody,
      replayWindowSeconds: this.options.replayWindowSeconds,
      clock: this.options.clock,
    });

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Webhook payload is not valid JSON');
    }

    const parsed = paymentWebhookSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid payment webhook payload', {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
          code: issue.code,
        })),
      });
    }

    const outcome = await this.repo.processPaymentSucceeded(parsed.data);

    switch (outcome.kind) {
      case 'duplicate':
        return { duplicate: true };
      case 'order_not_found':
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order referenced by webhook not found', {
          order_id: parsed.data.data.order_id,
          event_id: parsed.data.id,
        });
      case 'amount_mismatch':
        throw new AppError(
          422,
          'AMOUNT_MISMATCH',
          'Payment amount does not match order total',
          {
            order_id: parsed.data.data.order_id,
            event_id: parsed.data.id,
            expected: outcome.expected,
            received: outcome.received,
          },
        );
      case 'succeeded':
        if (outcome.status === 'ACCEPTED' && this.options.onOrderAccepted) {
          this.options.onOrderAccepted(outcome.orderId);
        }
        return {
          duplicate: false,
          order_id: outcome.orderId,
          payment_status: 'PAID',
          status: outcome.status,
        };
    }
  }
}

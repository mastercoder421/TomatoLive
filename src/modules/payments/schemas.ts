import { z } from 'zod';

export const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1).max(255),
  type: z.literal('payment.succeeded'),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().finite().min(0).max(1_000_000),
  }),
});

export type PaymentWebhookEvent = z.infer<typeof paymentWebhookSchema>;

export interface PaymentWebhookResult {
  duplicate: boolean;
  order_id?: string;
  payment_status?: 'PAID' | 'AMOUNT_MISMATCH';
  status?: string;
}

import { z } from 'zod';

export const QUEUE_DISPATCH_ORDER = 'dispatch-order';
export const QUEUE_OFFER_TIMEOUT = 'offer-timeout';

export const OFFER_STATUSES = ['PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED'] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

export const riderOfferParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

export interface DispatchOrderPayload {
  orderId: string;
  attempt: number;
  excludedRiderIds: string[];
}

export interface OfferTimeoutPayload {
  offerId: string;
  orderId: string;
  riderId: string;
}

export interface DispatchScheduler {
  enqueueDispatchOrder(payload: DispatchOrderPayload, delaySeconds?: number): Promise<void>;
  scheduleOfferTimeout(payload: OfferTimeoutPayload, runAt: Date): Promise<void>;
}

export interface RiderOfferItem {
  offer_id: string;
  order_id: string;
}

export interface AcceptOfferResult {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: 'ACCEPTED';
  order_status: string;
  idempotent: boolean;
}

export type DispatchOutcome =
  | { kind: 'offered'; offerId: string; riderId: string; expiresAt: Date; distanceMeters: number }
  | { kind: 'already_pending' }
  | { kind: 'not_dispatchable'; reason: string }
  | { kind: 'no_rider'; retryDelaySeconds: number };

export type TimeoutOutcome =
  | { kind: 'expired'; offerId: string; orderId: string; riderId: string }
  | { kind: 'not_expired_yet' }
  | { kind: 'noop' };

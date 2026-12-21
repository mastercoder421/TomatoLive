import { AppError } from '../common/errors.js';
import type { OrderActorRole, OrderStatus } from './types.js';

export interface TransitionRule {
  from: OrderStatus;
  to: OrderStatus;
  allowedRoles: readonly OrderActorRole[];
}

/**
 * Single source of truth for the Tomato Live order state machine.
 *
 * Happy path: PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 * Cancellation:
 *   - PLACED / ACCEPTED: customer, restaurant, or admin
 *   - READY: admin only
 *   - PICKED_UP / DELIVERED / CANCELLED: never allowed
 */
export const ORDER_TRANSITIONS: readonly TransitionRule[] = [
  { from: 'PLACED', to: 'ACCEPTED', allowedRoles: ['restaurant', 'admin', 'system'] },
  { from: 'ACCEPTED', to: 'READY', allowedRoles: ['restaurant', 'admin'] },
  { from: 'READY', to: 'PICKED_UP', allowedRoles: ['rider', 'admin'] },
  { from: 'PICKED_UP', to: 'DELIVERED', allowedRoles: ['rider', 'admin'] },
  { from: 'PLACED', to: 'CANCELLED', allowedRoles: ['customer', 'restaurant', 'admin'] },
  { from: 'ACCEPTED', to: 'CANCELLED', allowedRoles: ['customer', 'restaurant', 'admin'] },
  { from: 'READY', to: 'CANCELLED', allowedRoles: ['admin'] },
] as const;

/**
 * Statuses where repeating the same status by an authorized role is a safe idempotent no-op (200).
 * PLACED is intentionally excluded because it is only entered on creation.
 */
const IDEMPOTENT_SAME_STATUS_ROLES: Partial<Record<OrderStatus, readonly OrderActorRole[]>> = {
  ACCEPTED: ['restaurant', 'admin', 'system'],
  READY: ['restaurant', 'admin'],
  PICKED_UP: ['rider', 'admin'],
  DELIVERED: ['rider', 'admin'],
  CANCELLED: ['customer', 'restaurant', 'admin'],
};

const transitionIndex = new Map<string, TransitionRule>();
for (const rule of ORDER_TRANSITIONS) {
  transitionIndex.set(`${rule.from}->${rule.to}`, rule);
}

export type TransitionCheckResult =
  | { kind: 'apply'; from: OrderStatus; to: OrderStatus }
  | { kind: 'noop'; status: OrderStatus };

export function evaluateTransition(
  from: OrderStatus,
  to: OrderStatus,
  actorRole: OrderActorRole,
): TransitionCheckResult {
  if (from === to) {
    const idempotentRoles = IDEMPOTENT_SAME_STATUS_ROLES[to];
    if (idempotentRoles) {
      if (!idempotentRoles.includes(actorRole)) {
        throw new AppError(403, 'FORBIDDEN', `Role ${actorRole} cannot set status ${to}`, {
          from,
          to,
          role: actorRole,
        });
      }
      return { kind: 'noop', status: to };
    }
    throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot transition order from ${from} to ${to}`, {
      from,
      to,
    });
  }

  const rule = transitionIndex.get(`${from}->${to}`);
  if (!rule) {
    throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot transition order from ${from} to ${to}`, {
      from,
      to,
    });
  }

  if (!rule.allowedRoles.includes(actorRole)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role ${actorRole} is not allowed to transition order from ${from} to ${to}`,
      {
        from,
        to,
        role: actorRole,
        allowed_roles: [...rule.allowedRoles],
      },
    );
  }

  return { kind: 'apply', from, to };
}

export function getStatusTimestampColumn(
  status: OrderStatus,
): 'accepted_at' | 'ready_at' | 'picked_up_at' | 'delivered_at' | 'cancelled_at' | null {
  switch (status) {
    case 'ACCEPTED':
      return 'accepted_at';
    case 'READY':
      return 'ready_at';
    case 'PICKED_UP':
      return 'picked_up_at';
    case 'DELIVERED':
      return 'delivered_at';
    case 'CANCELLED':
      return 'cancelled_at';
    case 'PLACED':
      return null;
  }
}

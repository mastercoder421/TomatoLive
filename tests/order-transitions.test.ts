import { describe, expect, it } from 'vitest';
import { AppError } from '../src/modules/common/errors.js';
import { evaluateTransition } from '../src/modules/orders/transitions.js';

function expectErrorCode(fn: () => unknown, status: number, code: string): void {
  try {
    fn();
    expect.unreachable(`Expected error ${status} ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    const appErr = err as AppError;
    expect(appErr.statusCode).toBe(status);
    expect(appErr.code).toBe(code);
  }
}

describe('orders transition table', () => {
  it('allows the happy path for the correct roles', () => {
    expect(evaluateTransition('PLACED', 'ACCEPTED', 'restaurant')).toEqual({
      kind: 'apply',
      from: 'PLACED',
      to: 'ACCEPTED',
    });
    expect(evaluateTransition('PLACED', 'ACCEPTED', 'system')).toEqual({
      kind: 'apply',
      from: 'PLACED',
      to: 'ACCEPTED',
    });
    expect(evaluateTransition('ACCEPTED', 'READY', 'restaurant')).toEqual({
      kind: 'apply',
      from: 'ACCEPTED',
      to: 'READY',
    });
    expect(evaluateTransition('READY', 'PICKED_UP', 'rider')).toEqual({
      kind: 'apply',
      from: 'READY',
      to: 'PICKED_UP',
    });
    expect(evaluateTransition('PICKED_UP', 'DELIVERED', 'rider')).toEqual({
      kind: 'apply',
      from: 'PICKED_UP',
      to: 'DELIVERED',
    });
  });

  it('rejects wrong roles with 403 FORBIDDEN', () => {
    expectErrorCode(() => evaluateTransition('PLACED', 'ACCEPTED', 'customer'), 403, 'FORBIDDEN');
    expectErrorCode(() => evaluateTransition('PLACED', 'ACCEPTED', 'rider'), 403, 'FORBIDDEN');
    expectErrorCode(() => evaluateTransition('ACCEPTED', 'READY', 'rider'), 403, 'FORBIDDEN');
    expectErrorCode(() => evaluateTransition('READY', 'PICKED_UP', 'restaurant'), 403, 'FORBIDDEN');
    expectErrorCode(() => evaluateTransition('PICKED_UP', 'DELIVERED', 'customer'), 403, 'FORBIDDEN');
  });

  it('enforces cancellation rules strictly', () => {
    expect(evaluateTransition('PLACED', 'CANCELLED', 'customer').kind).toBe('apply');
    expect(evaluateTransition('PLACED', 'CANCELLED', 'restaurant').kind).toBe('apply');
    expect(evaluateTransition('ACCEPTED', 'CANCELLED', 'customer').kind).toBe('apply');
    expect(evaluateTransition('ACCEPTED', 'CANCELLED', 'restaurant').kind).toBe('apply');

    // READY can only be cancelled by admin
    expectErrorCode(() => evaluateTransition('READY', 'CANCELLED', 'customer'), 403, 'FORBIDDEN');
    expectErrorCode(() => evaluateTransition('READY', 'CANCELLED', 'restaurant'), 403, 'FORBIDDEN');
    expect(evaluateTransition('READY', 'CANCELLED', 'admin').kind).toBe('apply');

    // Never cancellable after PICKED_UP (even by admin)
    expectErrorCode(
      () => evaluateTransition('PICKED_UP', 'CANCELLED', 'admin'),
      409,
      'ILLEGAL_TRANSITION',
    );
    expectErrorCode(
      () => evaluateTransition('DELIVERED', 'CANCELLED', 'admin'),
      409,
      'ILLEGAL_TRANSITION',
    );
  });

  it('rejects skipped or backward transitions with 409 ILLEGAL_TRANSITION', () => {
    expectErrorCode(
      () => evaluateTransition('PLACED', 'READY', 'restaurant'),
      409,
      'ILLEGAL_TRANSITION',
    );
    expectErrorCode(
      () => evaluateTransition('PLACED', 'DELIVERED', 'rider'),
      409,
      'ILLEGAL_TRANSITION',
    );
    expectErrorCode(
      () => evaluateTransition('DELIVERED', 'PICKED_UP', 'rider'),
      409,
      'ILLEGAL_TRANSITION',
    );
    expectErrorCode(
      () => evaluateTransition('CANCELLED', 'ACCEPTED', 'admin'),
      409,
      'ILLEGAL_TRANSITION',
    );
  });

  it('treats authorized same-status repeats as idempotent no-ops where sensible', () => {
    expect(evaluateTransition('ACCEPTED', 'ACCEPTED', 'restaurant')).toEqual({
      kind: 'noop',
      status: 'ACCEPTED',
    });
    expect(evaluateTransition('READY', 'READY', 'restaurant')).toEqual({
      kind: 'noop',
      status: 'READY',
    });
    expect(evaluateTransition('PICKED_UP', 'PICKED_UP', 'rider')).toEqual({
      kind: 'noop',
      status: 'PICKED_UP',
    });
    expect(evaluateTransition('DELIVERED', 'DELIVERED', 'rider')).toEqual({
      kind: 'noop',
      status: 'DELIVERED',
    });
    expectErrorCode(
      () => evaluateTransition('PLACED', 'PLACED', 'customer'),
      409,
      'ILLEGAL_TRANSITION',
    );
    expectErrorCode(
      () => evaluateTransition('ACCEPTED', 'ACCEPTED', 'customer'),
      403,
      'FORBIDDEN',
    );
  });
});

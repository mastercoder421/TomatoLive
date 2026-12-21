import type { AuthUser } from '../auth/types.js';
import { assertOrderOwnership } from '../auth/middleware.js';
import { roundMoney } from '../common/db.js';
import { AppError } from '../common/errors.js';
import type { OrdersRepository } from './repository.js';
import {
  computeOrderRequestHash,
  computeOrderTotal,
  type NormalizedCreateOrderInput,
} from './schemas.js';
import { evaluateTransition } from './transitions.js';
import type { Logger } from 'pino';
import type { OrderItem, OrderRecord, OrderStatus } from './types.js';

export interface OrderServiceOptions {
  requirePaymentForAccept: boolean;
  /** Optional post-commit hook invoked when an order transitions to READY (enqueues dispatch). */
  onOrderReady?: (orderId: string) => Promise<void>;
  /** Optional post-commit hook invoked on every status transition (emits SSE status_changed). */
  onStatusChanged?: (
    orderId: string,
    fromStatus: OrderStatus,
    toStatus: OrderStatus,
    actorRole: string,
  ) => void;
  logger?: Logger;
}

export class OrderService {
  constructor(
    private readonly repo: OrdersRepository,
    private readonly options: OrderServiceOptions = { requirePaymentForAccept: true },
  ) {}

  async createOrder(
    actor: AuthUser,
    idempotencyKey: string,
    input: NormalizedCreateOrderInput,
  ): Promise<OrderRecord> {
    if (actor.role !== 'customer' && actor.role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only customers or admins can create orders');
    }

    const exists = await this.repo.restaurantExists(input.restaurant_id);
    if (!exists) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found', {
        restaurant_id: input.restaurant_id,
      });
    }

    const menuIds = input.items
      .map((item) => item.menu_item_id)
      .filter((id): id is string => typeof id === 'string');

    const menuItems = await this.repo.findMenuItemsByIds(input.restaurant_id, menuIds);
    const menuById = new Map(menuItems.map((m) => [m.id, m]));

    const resolvedItems: OrderItem[] = input.items.map((item) => {
      if (item.menu_item_id) {
        const menuItem = menuById.get(item.menu_item_id);
        if (!menuItem) {
          throw new AppError(400, 'INVALID_MENU_ITEM', 'Referenced menu item not found or inactive', {
            menu_item_id: item.menu_item_id,
            restaurant_id: input.restaurant_id,
          });
        }
        return {
          menu_item_id: menuItem.id,
          name: menuItem.name,
          price: menuItem.price,
          quantity: item.quantity,
        };
      }

      return {
        name: item.name as string,
        price: roundMoney(item.price as number),
        quantity: item.quantity,
      };
    });

    const total = computeOrderTotal(resolvedItems);
    const requestHash = computeOrderRequestHash({
      restaurant_id: input.restaurant_id,
      items: resolvedItems,
      delivery_location: input.delivery_location,
    });

    const result = await this.repo.createOrderIdempotent({
      customerId: actor.id,
      restaurantId: input.restaurant_id,
      items: resolvedItems,
      total,
      deliveryLocation: input.delivery_location,
      idempotencyKey,
      requestHash,
    });

    if (!result.created && result.order.request_hash !== requestHash) {
      throw new AppError(
        422,
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was already used with a different request payload',
        { idempotency_key: idempotencyKey },
      );
    }

    return result.order;
  }

  async getOrderById(actor: AuthUser, orderId: string): Promise<OrderRecord> {
    const order = await this.repo.findById(orderId);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found', { order_id: orderId });
    }
    assertOrderOwnership(actor, order);
    return order;
  }

  async updateOrderStatus(
    actor: AuthUser,
    orderId: string,
    targetStatus: OrderStatus,
  ): Promise<OrderRecord> {
    const existing = await this.repo.findById(orderId);
    if (!existing) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found', { order_id: orderId });
    }

    assertOrderOwnership(actor, existing);

    const decision = evaluateTransition(existing.status, targetStatus, actor.role);
    if (decision.kind === 'noop') {
      return existing;
    }

    // Payment gate is enforced before restaurant/admin accepts a PLACED order.
    if (
      this.options.requirePaymentForAccept &&
      existing.status === 'PLACED' &&
      targetStatus === 'ACCEPTED' &&
      existing.payment_status !== 'PAID'
    ) {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted until payment succeeds',
        { order_id: orderId, payment_status: existing.payment_status },
      );
    }

    const updated = await this.repo.transitionStatusConditional({
      orderId,
      expectedStatus: existing.status,
      nextStatus: targetStatus,
      actorId: actor.id,
      actorRole: actor.role,
    });

    if (!updated) {
      throw new AppError(
        409,
        'ILLEGAL_TRANSITION',
        'Order status changed concurrently; retry with the latest status',
        { order_id: orderId, expected_status: existing.status, requested_status: targetStatus },
      );
    }

    if (this.options.onStatusChanged) {
      this.options.onStatusChanged(updated.id, existing.status, updated.status, actor.role);
    }

    // Never run dispatch inside the HTTP transaction. Enqueue after commit; the
    // dispatch-reconciler recovers if enqueue transiently fails.
    if (updated.status === 'READY' && this.options.onOrderReady) {
      try {
        await this.options.onOrderReady(updated.id);
      } catch (err) {
        this.options.logger?.error(
          { err, orderId: updated.id },
          'Failed to enqueue dispatch-order after READY transition; reconciler will retry',
        );
      }
    }

    return updated;
  }
}

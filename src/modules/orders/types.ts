import type { UserRole } from '../auth/types.js';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = ['PENDING', 'PAID', 'FAILED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export type OrderActorRole = UserRole | 'system';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  menu_item_id?: string;
  name: string;
  price: number;
  quantity: number;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: OrderItem[];
  delivery_location: LatLng;
  idempotency_key: string;
  request_hash: string;
  created_at: Date;
  updated_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
}

export interface OrderResponse {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: OrderItem[];
  delivery_location: LatLng;
  created_at: string;
  updated_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
}

export interface OrderEventRecord {
  id: string;
  order_id: string;
  type: string;
  from_status: OrderStatus | null;
  to_status: OrderStatus | null;
  actor_id: string;
  actor_role: OrderActorRole;
  metadata: Record<string, unknown>;
  at: Date;
}

export function toOrderResponse(order: OrderRecord): OrderResponse {
  return {
    id: order.id,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    status: order.status,
    payment_status: order.payment_status,
    total: order.total,
    items: order.items,
    delivery_location: order.delivery_location,
    created_at: order.created_at.toISOString(),
    updated_at: order.updated_at.toISOString(),
    accepted_at: order.accepted_at ? order.accepted_at.toISOString() : null,
    ready_at: order.ready_at ? order.ready_at.toISOString() : null,
    picked_up_at: order.picked_up_at ? order.picked_up_at.toISOString() : null,
    delivered_at: order.delivered_at ? order.delivered_at.toISOString() : null,
    cancelled_at: order.cancelled_at ? order.cancelled_at.toISOString() : null,
  };
}

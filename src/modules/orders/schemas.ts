import crypto from 'node:crypto';
import { z } from 'zod';
import { ORDER_STATUSES, type LatLng, type OrderItem } from './types.js';

const rawOrderItemSchema = z
  .object({
    menu_item_id: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(200).optional(),
    price: z.number().finite().min(0).max(1_000_000).optional(),
    quantity: z.number().int().min(1).max(1000).optional(),
    qty: z.number().int().min(1).max(1000).optional(),
  })
  .superRefine((item, ctx) => {
    const quantity = item.quantity ?? item.qty;
    if (quantity === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either "quantity" or "qty" is required',
        path: ['quantity'],
      });
    }
    if (item.quantity !== undefined && item.qty !== undefined && item.quantity !== item.qty) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'When both "quantity" and "qty" are provided they must match',
        path: ['qty'],
      });
    }
    if (!item.menu_item_id) {
      if (!item.name) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '"name" is required when menu_item_id is omitted',
          path: ['name'],
        });
      }
      if (item.price === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '"price" is required when menu_item_id is omitted',
          path: ['price'],
        });
      }
    }
  });

const latLngSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

/**
 * Lenient order creation schema:
 * - Items accept { name, price, quantity } or { qty }, with optional menu_item_id.
 * - Delivery location accepts top-level lat/lng OR nested delivery_location: { lat, lng }.
 */
export const createOrderSchema = z
  .object({
    restaurant_id: z.string().uuid(),
    items: z.array(rawOrderItemSchema).min(1).max(100),
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
    delivery_location: latLngSchema.optional(),
  })
  .superRefine((body, ctx) => {
    const hasTopLevel = body.lat !== undefined || body.lng !== undefined;
    if (!body.delivery_location && (body.lat === undefined || body.lng === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide delivery_location: { lat, lng } or top-level lat and lng',
        path: hasTopLevel ? ['lat'] : ['delivery_location'],
      });
    }
  })
  .transform((body) => {
    const deliveryLocation: LatLng = body.delivery_location ?? {
      lat: body.lat as number,
      lng: body.lng as number,
    };

    const items = body.items.map((item) => ({
      menu_item_id: item.menu_item_id,
      name: item.name,
      price: item.price,
      quantity: (item.quantity ?? item.qty) as number,
    }));

    return {
      restaurant_id: body.restaurant_id,
      items,
      delivery_location: deliveryLocation,
    };
  });

export type NormalizedCreateOrderInput = z.infer<typeof createOrderSchema>;

export const orderIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
});

export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;

/**
 * Computes exact sum of price * quantity in integer hundredths to avoid IEEE 754 drift
 * (e.g. 0.1 + 0.2 = 0.30000000000000004), returning a 2-decimal JSON number matching NUMERIC(12,2).
 */
export function computeOrderTotal(items: readonly OrderItem[]): number {
  let totalMinor = 0;
  for (const item of items) {
    const priceMinor = Math.round(item.price * 100);
    totalMinor += priceMinor * item.quantity;
  }
  return totalMinor / 100;
}

export function computeOrderRequestHash(input: {
  restaurant_id: string;
  items: readonly OrderItem[];
  delivery_location: LatLng;
}): string {
  const canonical = {
    restaurant_id: input.restaurant_id,
    items: input.items.map((item) => ({
      ...(item.menu_item_id ? { menu_item_id: item.menu_item_id } : {}),
      name: item.name,
      price: Math.round(item.price * 100) / 100,
      quantity: item.quantity,
    })),
    delivery_location: {
      lat: input.delivery_location.lat,
      lng: input.delivery_location.lng,
    },
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

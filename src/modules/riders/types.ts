import { z } from 'zod';

export const RIDER_STATUSES = ['ONLINE', 'OFFLINE', 'BUSY'] as const;
export type RiderStatus = (typeof RIDER_STATUSES)[number];

export const riderIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const riderLocationBodySchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

export type RiderLocationInput = z.infer<typeof riderLocationBodySchema>;

export interface RiderLocationPing {
  riderId: string;
  lat: number;
  lng: number;
  recordedAt: Date;
}

export interface NearestRiderResult {
  id: string;
  status: RiderStatus;
  capacity: number;
  lat: number;
  lng: number;
  distance_meters: number;
  last_seen: Date | null;
}

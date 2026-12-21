import type { Clock } from '../common/clock.js';
import type { LatLng } from '../orders/types.js';

const EARTH_RADIUS_METERS = 6_371_000;
const AVERAGE_SPEED_METERS_PER_SECOND = 20_000 / 3_600; // 20 km/h
const HANDLING_OVERHEAD_SECONDS = 120; // 2 min pickup/dropoff handling

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return EARTH_RADIUS_METERS * c;
}

export interface EtaResult {
  etaSeconds: number;
  distanceMeters: number;
}

/**
 * ETA = haversine(rider -> next stop) / 20 km/h + 2 min handling.
 */
export function calculateEta(riderLocation: LatLng, nextStop: LatLng): EtaResult {
  const distanceMeters = haversineMeters(riderLocation, nextStop);
  const travelSeconds = distanceMeters / AVERAGE_SPEED_METERS_PER_SECOND;
  return {
    distanceMeters: Math.round(distanceMeters),
    etaSeconds: Math.round(travelSeconds + HANDLING_OVERHEAD_SECONDS),
  };
}

/**
 * Throttles ETA recalculations/emissions to at most once per minIntervalMs per order.
 */
export class EtaThrottler {
  private readonly lastEmittedMs = new Map<string, number>();

  constructor(
    private readonly clock: Clock,
    private readonly minIntervalMs: number = 5_000,
  ) {}

  shouldEmit(orderId: string): boolean {
    const nowMs = this.clock.now().getTime();
    const prevMs = this.lastEmittedMs.get(orderId);
    if (prevMs !== undefined && nowMs - prevMs < this.minIntervalMs) {
      return false;
    }
    this.lastEmittedMs.set(orderId, nowMs);
    return true;
  }

  clear(orderId: string): void {
    this.lastEmittedMs.delete(orderId);
  }
}

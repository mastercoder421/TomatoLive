import { EventEmitter } from 'node:events';
import type { LatLng, OrderStatus, PaymentStatus } from '../orders/types.js';

export type TrackingEventName = 'snapshot' | 'status_changed' | 'rider_location' | 'eta_updated';

export interface TrackingSnapshotPayload {
  order_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  rider_location: LatLng | null;
  eta_seconds: number | null;
  timestamp: string;
}

export interface StatusChangedPayload {
  order_id: string;
  from_status: OrderStatus;
  to_status: OrderStatus;
  actor_role: string;
  timestamp: string;
}

export interface RiderLocationPayload {
  order_id: string;
  rider_id: string;
  lat: number;
  lng: number;
  timestamp: string;
}

export interface EtaUpdatedPayload {
  order_id: string;
  eta_seconds: number;
  distance_meters: number;
  next_stop: 'restaurant' | 'customer';
  timestamp: string;
}

export type TrackingEventData =
  | TrackingSnapshotPayload
  | StatusChangedPayload
  | RiderLocationPayload
  | EtaUpdatedPayload;

export interface TrackingEventEnvelope<T extends TrackingEventData = TrackingEventData> {
  id: string;
  event: TrackingEventName;
  data: T;
}

export interface TrackingBus {
  publish<T extends TrackingEventData>(
    orderId: string,
    event: TrackingEventName,
    data: T,
  ): TrackingEventEnvelope<T>;
  subscribe(orderId: string, listener: (evt: TrackingEventEnvelope) => void): () => void;
  getEventsSince(orderId: string, lastEventId: string): TrackingEventEnvelope[] | null;
  getListenerCount(orderId: string): number;
}

const DEFAULT_RING_BUFFER_SIZE = 50;

/**
 * In-process EventEmitter bus with bounded per-order ring buffer for best-effort
 * Last-Event-ID replay. Wrapped behind TrackingBus so Redis Pub/Sub can replace it later.
 */
export class InProcessTrackingBus implements TrackingBus {
  private readonly emitter = new EventEmitter();
  private readonly buffers = new Map<string, TrackingEventEnvelope[]>();
  private nextSeq = 1;

  constructor(private readonly maxBufferSize: number = DEFAULT_RING_BUFFER_SIZE) {
    this.emitter.setMaxListeners(0);
  }

  private channel(orderId: string): string {
    return `order:${orderId}`;
  }

  publish<T extends TrackingEventData>(
    orderId: string,
    event: TrackingEventName,
    data: T,
  ): TrackingEventEnvelope<T> {
    const envelope: TrackingEventEnvelope<T> = {
      id: String(this.nextSeq++),
      event,
      data,
    };

    let ring = this.buffers.get(orderId);
    if (!ring) {
      ring = [];
      this.buffers.set(orderId, ring);
    }
    ring.push(envelope);
    if (ring.length > this.maxBufferSize) {
      ring.shift();
    }

    this.emitter.emit(this.channel(orderId), envelope);
    return envelope;
  }

  subscribe(orderId: string, listener: (evt: TrackingEventEnvelope) => void): () => void {
    const chan = this.channel(orderId);
    this.emitter.on(chan, listener);
    return () => {
      this.emitter.off(chan, listener);
    };
  }

  /**
   * Returns events strictly after lastEventId if still present in the ring buffer.
   * Returns null if lastEventId is unknown or evicted (caller should send a fresh snapshot).
   */
  getEventsSince(orderId: string, lastEventId: string): TrackingEventEnvelope[] | null {
    const ring = this.buffers.get(orderId);
    if (!ring || ring.length === 0) return null;
    const idx = ring.findIndex((evt) => evt.id === lastEventId);
    if (idx === -1) return null;
    return ring.slice(idx + 1);
  }

  getListenerCount(orderId: string): number {
    return this.emitter.listenerCount(this.channel(orderId));
  }
}

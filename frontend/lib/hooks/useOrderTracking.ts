'use client';

import { useEffect, useState } from 'react';
import { API_BASE_URL } from '../api';
import type {
  LatLng,
  OrderStatus,
  PaymentStatus,
  TrackingEtaUpdatedEvent,
  TrackingRiderLocationEvent,
  TrackingSnapshotEvent,
  TrackingStatusChangedEvent,
} from '../types';

export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'auth_error';

export interface TrackingFeedItem {
  id: string;
  event: string;
  summary: string;
  timestamp: string;
}

export interface OrderTrackingState {
  status: OrderStatus | null;
  paymentStatus: PaymentStatus | null;
  riderId: string | null;
  riderLocation: LatLng | null;
  etaSeconds: number | null;
  distanceMeters: number | null;
  nextStop: 'restaurant' | 'customer' | null;
  connection: ConnectionState;
  errorMessage: string | null;
  events: TrackingFeedItem[];
}

const MAX_FEED_ITEMS = 20;

export function useOrderTracking(orderId: string, token: string | null): OrderTrackingState {
  const [state, setState] = useState<OrderTrackingState>({
    status: null,
    paymentStatus: null,
    riderId: null,
    riderLocation: null,
    etaSeconds: null,
    distanceMeters: null,
    nextStop: null,
    connection: token ? 'connecting' : 'idle',
    errorMessage: null,
    events: [],
  });

  useEffect(() => {
    if (!orderId || !token) {
      setState((prev) => ({
        ...prev,
        connection: 'auth_error',
        errorMessage: 'A customer or admin JWT token is required to track this order.',
      }));
      return;
    }

    let cancelled = false;
    let openedOnce = false;

    setState((prev) => ({
      ...prev,
      connection: 'connecting',
      errorMessage: null,
    }));

    const pushEvent = (item: TrackingFeedItem, updater: (prev: OrderTrackingState) => OrderTrackingState) => {
      if (cancelled) return;
      setState((prev) => {
        const next = updater(prev);
        return {
          ...next,
          events: [item, ...prev.events].slice(0, MAX_FEED_ITEMS),
        };
      });
    };

    const url = `${API_BASE_URL}/api/orders/${encodeURIComponent(orderId)}/track?token=${encodeURIComponent(token)}`;
    const es = new EventSource(url);

    es.onopen = () => {
      if (cancelled) return;
      openedOnce = true;
      setState((prev) => ({
        ...prev,
        connection: 'connected',
        errorMessage: null,
      }));
    };

    es.addEventListener('snapshot', (evt) => {
      const msg = evt as MessageEvent<string>;
      const data = JSON.parse(msg.data) as TrackingSnapshotEvent;
      pushEvent(
        {
          id: msg.lastEventId || `snap-${Date.now()}`,
          event: 'snapshot',
          summary: `Order ${data.status} (payment: ${data.payment_status})`,
          timestamp: data.timestamp,
        },
        (prev) => ({
          ...prev,
          status: data.status,
          paymentStatus: data.payment_status,
          riderId: data.rider_id,
          riderLocation: data.rider_location,
          etaSeconds: data.eta_seconds,
          connection: 'connected',
          errorMessage: null,
        }),
      );
    });

    es.addEventListener('status_changed', (evt) => {
      const msg = evt as MessageEvent<string>;
      const data = JSON.parse(msg.data) as TrackingStatusChangedEvent;
      pushEvent(
        {
          id: msg.lastEventId || `st-${Date.now()}`,
          event: 'status_changed',
          summary: `${data.from_status} -> ${data.to_status} (${data.actor_role})`,
          timestamp: data.timestamp,
        },
        (prev) => ({
          ...prev,
          status: data.to_status,
          paymentStatus: data.to_status === 'ACCEPTED' ? 'PAID' : prev.paymentStatus,
        }),
      );
    });

    es.addEventListener('rider_location', (evt) => {
      const msg = evt as MessageEvent<string>;
      const data = JSON.parse(msg.data) as TrackingRiderLocationEvent;
      pushEvent(
        {
          id: msg.lastEventId || `loc-${Date.now()}`,
          event: 'rider_location',
          summary: `Rider at ${data.lat.toFixed(4)}, ${data.lng.toFixed(4)}`,
          timestamp: data.timestamp,
        },
        (prev) => ({
          ...prev,
          riderId: data.rider_id,
          riderLocation: { lat: data.lat, lng: data.lng },
        }),
      );
    });

    es.addEventListener('eta_updated', (evt) => {
      const msg = evt as MessageEvent<string>;
      const data = JSON.parse(msg.data) as TrackingEtaUpdatedEvent;
      pushEvent(
        {
          id: msg.lastEventId || `eta-${Date.now()}`,
          event: 'eta_updated',
          summary: `ETA ${Math.max(1, Math.round(data.eta_seconds / 60))} min (${data.distance_meters}m to ${data.next_stop})`,
          timestamp: data.timestamp,
        },
        (prev) => ({
          ...prev,
          etaSeconds: data.eta_seconds,
          distanceMeters: data.distance_meters,
          nextStop: data.next_stop,
        }),
      );
    });

    es.onerror = () => {
      if (cancelled) return;
      if (!openedOnce) {
        // EventSource hides HTTP status codes; probe /api/orders/:id to distinguish 401/403/404.
        void fetch(`${API_BASE_URL}/api/orders/${encodeURIComponent(orderId)}`, {
          headers: { Authorization: `Bearer ${token}` },
        })
          .then(async (res) => {
            if (cancelled) return;
            if (res.status === 401 || res.status === 403 || res.status === 404) {
              let msg = `Stream rejected (HTTP ${res.status}).`;
              try {
                const body = (await res.json()) as { error?: { code?: string; message?: string } };
                if (body.error?.code && body.error?.message) {
                  msg = `${body.error.code}: ${body.error.message}`;
                }
              } catch {
                // Keep generic message.
              }
              es.close();
              setState((prev) => ({
                ...prev,
                connection: 'auth_error',
                errorMessage: msg,
              }));
            } else {
              setState((prev) => ({ ...prev, connection: 'reconnecting' }));
            }
          })
          .catch(() => {
            if (!cancelled) {
              setState((prev) => ({ ...prev, connection: 'reconnecting' }));
            }
          });
      } else {
        setState((prev) => ({ ...prev, connection: 'reconnecting' }));
      }
    };

    return () => {
      cancelled = true;
      es.close();
    };
  }, [orderId, token]);

  return state;
}

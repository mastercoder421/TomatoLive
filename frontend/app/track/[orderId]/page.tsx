'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { StatusStepper } from '@/components/StatusStepper';
import { getOrder } from '@/lib/api';
import { useOrderTracking } from '@/lib/hooks/useOrderTracking';
import type { LatLng } from '@/lib/types';

const TrackingMap = dynamic(() => import('@/components/TrackingMap'), {
  ssr: false,
  loading: () => (
    <div className="flex h-[360px] items-center justify-center rounded-xl border border-slate-800 bg-slate-900 text-sm text-slate-400">
      Loading map...
    </div>
  ),
});

export default function TrackOrderPage() {
  const params = useParams<{ orderId: string }>();
  const orderId = params.orderId;

  const [token, setToken] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [customerCoords, setCustomerCoords] = useState<LatLng | null>(null);
  const [restaurantCoords, setRestaurantCoords] = useState<LatLng | null>(null);

  useEffect(() => {
    const storedToken = window.localStorage.getItem('tomato_token');
    if (storedToken) {
      setToken(storedToken);
      setTokenInput(storedToken);
    }
    const storedRest = window.localStorage.getItem('tomato_restaurant_coords');
    if (storedRest) {
      try {
        setRestaurantCoords(JSON.parse(storedRest) as LatLng);
      } catch {
        // Ignore invalid local state.
      }
    }
  }, []);

  useEffect(() => {
    if (!token || !orderId) return;
    void getOrder(token, orderId)
      .then((order) => {
        setCustomerCoords(order.delivery_location);
      })
      .catch(() => {
        // Auth errors are surfaced cleanly by useOrderTracking.
      });
  }, [token, orderId]);

  const tracking = useOrderTracking(orderId, token);

  const badgeStyles: Record<typeof tracking.connection, string> = {
    idle: 'border-slate-700 bg-slate-800 text-slate-300',
    connecting: 'border-amber-500/40 bg-amber-950/50 text-amber-300',
    connected: 'border-emerald-500/40 bg-emerald-950/50 text-emerald-300',
    reconnecting: 'border-amber-500/40 bg-amber-950/50 text-amber-300',
    auth_error: 'border-rose-500/40 bg-rose-950/50 text-rose-300',
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link href="/demo" className="text-xs text-rose-400 hover:underline">
            ← Back to Demo Console
          </Link>
          <h1 className="mt-1 text-2xl font-bold text-white">Live Order Tracking</h1>
          <p className="font-mono text-xs text-slate-400">{orderId}</p>
        </div>

        <span
          className={[
            'rounded-full border px-3 py-1 text-xs font-semibold uppercase tracking-wide',
            badgeStyles[tracking.connection],
          ].join(' ')}
        >
          {tracking.connection.replace('_', ' ')}
        </span>
      </div>

      {tracking.errorMessage && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-950/50 p-4 text-sm text-rose-200">
          <div className="font-semibold">Unable to connect to tracking stream</div>
          <div className="mt-1">{tracking.errorMessage}</div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = tokenInput.trim();
              if (!trimmed) return;
              window.localStorage.setItem('tomato_token', trimmed);
              setToken(trimmed);
            }}
            className="mt-3 flex gap-2"
          >
            <input
              type="text"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Paste customer or admin JWT..."
              className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white"
            />
            <button
              type="submit"
              className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
            >
              Reconnect
            </button>
          </form>
        </div>
      )}

      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
        <StatusStepper status={tracking.status} />
      </section>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <TrackingMap
            restaurant={restaurantCoords}
            customer={customerCoords}
            rider={tracking.riderLocation}
          />
        </div>

        <aside className="space-y-4">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">
              Live ETA
            </div>
            <div className="mt-2 text-3xl font-bold text-white">
              {tracking.etaSeconds !== null
                ? `${Math.max(1, Math.round(tracking.etaSeconds / 60))} min`
                : '—'}
            </div>
            {tracking.distanceMeters !== null && (
              <div className="mt-1 text-xs text-slate-400">
                {tracking.distanceMeters}m to {tracking.nextStop ?? 'next stop'}
              </div>
            )}
            <div className="mt-3 border-t border-slate-800 pt-3 text-xs text-slate-400">
              <div>
                Payment:{' '}
                <span className="font-semibold text-emerald-300">
                  {tracking.paymentStatus ?? '—'}
                </span>
              </div>
              <div className="mt-1">
                Rider:{' '}
                <span className="font-mono text-slate-200">
                  {tracking.riderId ? `${tracking.riderId.slice(0, 12)}…` : 'Unassigned'}
                </span>
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
              Recent Events ({tracking.events.length})
            </div>
            <div className="max-h-56 space-y-2 overflow-y-auto text-xs">
              {tracking.events.length === 0 ? (
                <p className="text-slate-500">Waiting for SSE events...</p>
              ) : (
                tracking.events.map((evt) => (
                  <div
                    key={evt.id}
                    className="rounded-lg border border-slate-800 bg-slate-950 p-2"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-semibold text-rose-300">{evt.event}</span>
                      <span className="font-mono text-[10px] text-slate-500">
                        {evt.timestamp.slice(11, 19)}
                      </span>
                    </div>
                    <div className="mt-0.5 text-slate-300">{evt.summary}</div>
                  </div>
                ))
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

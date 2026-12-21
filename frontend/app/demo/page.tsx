'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { EventLog } from '@/components/EventLog';
import {
  ApiError,
  acceptRiderOffer,
  createEvalActors,
  createOrder,
  getOrder,
  getRiderOffers,
  postRiderLocation,
  setApiLogListener,
  triggerDevMockPayment,
  truncateToken,
  updateOrderStatus,
} from '@/lib/api';
import type {
  ApiLogEntry,
  EvalActorsResponse,
  LatLng,
  OrderResponse,
  RiderOfferItem,
} from '@/lib/types';

const DEMO_STORAGE_KEY = 'tomato_demo_state_v1';
const CENTER: LatLng = { lat: 12.9716, lng: 77.5946 };

const SAMPLE_MENU = [
  { name: 'Margherita Pizza', price: 12.5 },
  { name: 'Paneer Tikka Roll', price: 8.75 },
  { name: 'Masala Dosa', price: 6.5 },
  { name: 'Veg Biryani', price: 11.0 },
  { name: 'Garlic Bread', price: 4.25 },
];

interface StoredDemoState {
  actors: EvalActorsResponse | null;
  order: OrderResponse | null;
  restaurantCoords: LatLng;
}

function randomDeliveryNear(origin: LatLng): LatLng {
  // ~2 km offset
  const angle = Math.random() * 2 * Math.PI;
  const rKm = 2.0;
  return {
    lat: Number((origin.lat + (rKm * Math.cos(angle)) / 111.32).toFixed(6)),
    lng: Number(
      (origin.lng + (rKm * Math.sin(angle)) / (111.32 * Math.cos((origin.lat * Math.PI) / 180))).toFixed(6),
    ),
  };
}

function stepToward(current: LatLng, target: LatLng, fraction: number): LatLng {
  return {
    lat: Number((current.lat + (target.lat - current.lat) * fraction).toFixed(6)),
    lng: Number((current.lng + (target.lng - current.lng) * fraction).toFixed(6)),
  };
}

function formatErr(err: unknown): string {
  if (err instanceof ApiError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : 'Unexpected error';
}

export default function DemoConsolePage() {
  const [actors, setActors] = useState<EvalActorsResponse | null>(null);
  const [order, setOrder] = useState<OrderResponse | null>(null);
  const [offersByRider, setOffersByRider] = useState<Record<string, RiderOfferItem[]>>({});
  const [movingRiders, setMovingRiders] = useState<Record<string, boolean>>({});
  const [riderCoords, setRiderCoords] = useState<Record<string, LatLng>>({});
  const [assignedRiderId, setAssignedRiderId] = useState<string | null>(null);
  const [restaurantCoords] = useState<LatLng>(CENTER);

  const [busy, setBusy] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);
  const [logs, setLogs] = useState<ApiLogEntry[]>([]);

  const coordsRef = useRef<Record<string, LatLng>>({});
  const orderRef = useRef<OrderResponse | null>(null);
  const movingRef = useRef<Record<string, boolean>>({});
  coordsRef.current = riderCoords;
  orderRef.current = order;
  movingRef.current = movingRiders;

  useEffect(() => {
    setApiLogListener((entry) => {
      setLogs((prev) => [entry, ...prev].slice(0, 100));
    });
    return () => setApiLogListener(null);
  }, []);

  useEffect(() => {
    const raw = window.localStorage.getItem(DEMO_STORAGE_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as StoredDemoState;
      if (parsed.actors) {
        setActors(parsed.actors);
        const initCoords: Record<string, LatLng> = {};
        parsed.actors.riders.forEach((r, idx) => {
          initCoords[r.id] = {
            lat: CENTER.lat + (idx - 1) * 0.008,
            lng: CENTER.lng + (idx % 2 === 0 ? 0.006 : -0.006),
          };
        });
        setRiderCoords(initCoords);
      }
      if (parsed.order) {
        setOrder(parsed.order);
        setAssignedRiderId(parsed.order.rider_id);
      }
    } catch {
      window.localStorage.removeItem(DEMO_STORAGE_KEY);
    }
  }, []);

  const persistDemo = useCallback(
    (nextActors: EvalActorsResponse | null, nextOrder: OrderResponse | null) => {
      const payload: StoredDemoState = {
        actors: nextActors,
        order: nextOrder,
        restaurantCoords,
      };
      window.localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify(payload));
      if (nextActors?.customers[0]) {
        window.localStorage.setItem('tomato_token', nextActors.customers[0].token);
      }
      window.localStorage.setItem('tomato_restaurant_coords', JSON.stringify(restaurantCoords));
    },
    [restaurantCoords],
  );

  // Poll GET /api/riders/:id/offers every 2s for all demo riders.
  useEffect(() => {
    if (!actors || actors.riders.length === 0) return;

    const poll = () => {
      void Promise.all(
        actors.riders.map(async (rider) => {
          try {
            const res = await getRiderOffers(rider.token, rider.id);
            setOffersByRider((prev) => ({ ...prev, [rider.id]: res.offers }));
          } catch {
            // Keep UI quiet on transient polls; EventLog captures errors.
          }
        }),
      );
    };

    poll();
    const id = window.setInterval(poll, 2_000);
    return () => window.clearInterval(id);
  }, [actors]);

  // Ping loop: 2s when "Simulate movement" is ON (moves toward restaurant before pickup,
  // customer after pickup); 5s heartbeat when OFF so riders stay ONLINE.
  useEffect(() => {
    if (!actors || actors.riders.length === 0) return;

    let tick = 0;
    const id = window.setInterval(() => {
      tick += 1;
      const currentOrder = orderRef.current;
      actors.riders.forEach((rider) => {
        const isMoving = Boolean(movingRef.current[rider.id]);
        const shouldPing = isMoving ? tick % 2 === 0 : tick % 5 === 0;
        if (!shouldPing) return;

        const currentPos = coordsRef.current[rider.id] ?? CENTER;
        let nextPos = currentPos;

        if (isMoving && currentOrder) {
          const target =
            currentOrder.status === 'PICKED_UP'
              ? currentOrder.delivery_location
              : restaurantCoords;
          nextPos = stepToward(currentPos, target, 0.25);
          setRiderCoords((prev) => ({ ...prev, [rider.id]: nextPos }));
        }

        void postRiderLocation(rider.token, rider.id, nextPos).catch(() => {});
      });
    }, 1_000);

    return () => window.clearInterval(id);
  }, [actors, restaurantCoords]);

  async function handleCreateActors() {
    setBusy('actors');
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const created = await createEvalActors({
        restaurants: 1,
        customers: 1,
        riders: 3,
        near: CENTER,
        rider_capacity: 2,
      });
      setActors(created);
      setOrder(null);
      setAssignedRiderId(null);
      setOffersByRider({});
      setMovingRiders({});
      const initCoords: Record<string, LatLng> = {};
      created.riders.forEach((r, idx) => {
        initCoords[r.id] = {
          lat: CENTER.lat + (idx - 1) * 0.008,
          lng: CENTER.lng + (idx % 2 === 0 ? 0.006 : -0.006),
        };
      });
      setRiderCoords(initCoords);
      persistDemo(created, null);
      setBannerSuccess('Created 1 restaurant, 1 customer, and 3 ONLINE riders (capacity 2).');
    } catch (err) {
      setBannerError(formatErr(err));
    } finally {
      setBusy(null);
    }
  }

  async function handlePlaceOrder() {
    const customer = actors?.customers[0];
    const restaurant = actors?.restaurants[0];
    if (!customer || !restaurant) return;

    setBusy('order');
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const itemA = SAMPLE_MENU[Math.floor(Math.random() * SAMPLE_MENU.length)]!;
      const itemB = SAMPLE_MENU[Math.floor(Math.random() * SAMPLE_MENU.length)]!;
      const created = await createOrder(customer.token, crypto.randomUUID(), {
        restaurant_id: restaurant.id,
        items: [
          { name: itemA.name, price: itemA.price, quantity: 1 },
          { name: itemB.name, price: itemB.price, quantity: Math.floor(Math.random() * 2) + 1 },
        ],
        delivery_location: randomDeliveryNear(restaurantCoords),
      });
      setOrder(created);
      setAssignedRiderId(created.rider_id);
      persistDemo(actors, created);
      setBannerSuccess(`Order ${created.id.slice(0, 8)} placed (total ${created.total}).`);
    } catch (err) {
      setBannerError(formatErr(err));
    } finally {
      setBusy(null);
    }
  }

  async function handlePay() {
    const customer = actors?.customers[0];
    if (!customer || !order) return;
    setBusy('pay');
    setBannerError(null);
    setBannerSuccess(null);
    try {
      await triggerDevMockPayment(customer.token, order.id);
      const fresh = await getOrder(customer.token, order.id);
      setOrder(fresh);
      persistDemo(actors, fresh);
      setBannerSuccess('Signed payment webhook verified — order is PAID & ACCEPTED.');
    } catch (err) {
      setBannerError(formatErr(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleRestaurantStatus(target: 'ACCEPTED' | 'READY') {
    const restaurant = actors?.restaurants[0];
    if (!restaurant || !order) return;
    setBusy(`rest-${target}`);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const updated = await updateOrderStatus(restaurant.token, order.id, target);
      setOrder(updated);
      persistDemo(actors, updated);
      setBannerSuccess(`Restaurant transitioned order to ${updated.status}.`);
    } catch (err) {
      setBannerError(formatErr(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleAcceptOffer(riderId: string, token: string, offerId: string) {
    setBusy(`accept-${offerId}`);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      await acceptRiderOffer(token, riderId, offerId);
      setAssignedRiderId(riderId);
      const customerToken = actors?.customers[0]?.token;
      if (customerToken && order) {
        const fresh = await getOrder(customerToken, order.id);
        setOrder(fresh);
        persistDemo(actors, fresh);
      }
      setBannerSuccess(`Rider ${riderId.slice(0, 8)} accepted the offer.`);
    } catch (err) {
      setBannerError(formatErr(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleRiderStatus(riderId: string, token: string, target: 'PICKED_UP' | 'DELIVERED') {
    if (!order) return;
    setBusy(`rider-${target}`);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const updated = await updateOrderStatus(token, order.id, target);
      setOrder(updated);
      persistDemo(actors, updated);
      setBannerSuccess(`Rider ${riderId.slice(0, 8)} marked order ${updated.status}.`);
    } catch (err) {
      setBannerError(formatErr(err));
    } finally {
      setBusy(null);
    }
  }

  const customer = actors?.customers[0];
  const restaurant = actors?.restaurants[0];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Demo Console</h1>
          <p className="text-sm text-slate-400">
            Drive the full order lifecycle client-side against the live Tomato Live API.
          </p>
        </div>
        <button
          type="button"
          onClick={handleCreateActors}
          disabled={busy === 'actors'}
          className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
        >
          {busy === 'actors' ? 'Creating...' : 'Create demo actors'}
        </button>
      </div>

      {bannerError && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/60 px-4 py-2.5 text-sm text-rose-200">
          {bannerError}
        </div>
      )}
      {bannerSuccess && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/50 px-4 py-2.5 text-sm text-emerald-200">
          {bannerSuccess}
        </div>
      )}

      {/* Setup Summary */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-300">
          Setup Actors
        </h2>
        {!actors ? (
          <p className="text-sm text-slate-400">
            Click &ldquo;Create demo actors&rdquo; to provision 1 restaurant, 1 customer, and 3
            ONLINE riders near Bengaluru (12.9716, 77.5946).
          </p>
        ) : (
          <div className="grid gap-3 text-xs md:grid-cols-3">
            <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
              <div className="font-semibold text-amber-400">Restaurant</div>
              <div className="mt-1 font-mono text-slate-300">{restaurant?.id}</div>
              <div className="mt-1 font-mono text-slate-500">
                {restaurant ? truncateToken(restaurant.token) : ''}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
              <div className="font-semibold text-emerald-400">Customer</div>
              <div className="mt-1 font-mono text-slate-300">{customer?.id}</div>
              <div className="mt-1 font-mono text-slate-500">
                {customer ? truncateToken(customer.token) : ''}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
              <div className="font-semibold text-rose-400">Riders ({actors.riders.length})</div>
              <div className="mt-1 text-slate-300">Capacity: {actors.riders[0]?.capacity ?? 2}</div>
              <div className="mt-1 text-slate-500">All created ONLINE with 24h JWTs</div>
            </div>
          </div>
        )}
      </section>

      <div className="grid gap-6 md:grid-cols-2">
        {/* Customer Panel */}
        <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-emerald-400">
            Customer Panel
          </h2>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!actors || busy !== null}
              onClick={handlePlaceOrder}
              className="rounded-lg bg-emerald-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
            >
              Place order
            </button>
            <button
              type="button"
              disabled={!order || busy !== null}
              onClick={handlePay}
              className="rounded-lg bg-sky-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-40"
            >
              Pay (dev mock webhook)
            </button>
          </div>
          {order && (
            <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs">
              <div>
                <span className="text-slate-400">Order ID:</span>{' '}
                <span className="font-mono text-white">{order.id}</span>
              </div>
              <div>
                <span className="text-slate-400">Status:</span>{' '}
                <span className="font-semibold text-rose-300">{order.status}</span>{' '}
                <span className="text-slate-400">| Payment:</span>{' '}
                <span className="font-semibold text-emerald-300">{order.payment_status}</span>
              </div>
              <div>
                <span className="text-slate-400">Total:</span>{' '}
                <span className="font-semibold text-white">{order.total.toFixed(2)}</span>
              </div>
              <div className="pt-1">
                <Link
                  href={`/track/${order.id}`}
                  className="inline-block font-medium text-rose-400 underline hover:text-rose-300"
                >
                  Open Live Tracking Map →
                </Link>
              </div>
            </div>
          )}
        </section>

        {/* Restaurant Panel */}
        <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-amber-400">
            Restaurant Panel
          </h2>
          <p className="text-xs text-slate-400">
            Try clicking Accept before Pay to verify <code className="text-slate-200">409 PAYMENT_REQUIRED</code>.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!order || busy !== null}
              onClick={() => handleRestaurantStatus('ACCEPTED')}
              className="rounded-lg bg-amber-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-amber-500 disabled:opacity-40"
            >
              Accept order
            </button>
            <button
              type="button"
              disabled={!order || busy !== null}
              onClick={() => handleRestaurantStatus('READY')}
              className="rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              Mark READY (dispatch)
            </button>
          </div>
        </section>
      </div>

      {/* Riders Panel */}
      <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-rose-400">
          Riders Panel (polls offers every 2s)
        </h2>
        {!actors ? (
          <p className="text-sm text-slate-400">Create demo actors to see riders.</p>
        ) : (
          <div className="grid gap-4 md:grid-cols-3">
            {actors.riders.map((rider, idx) => {
              const offers = offersByRider[rider.id] ?? [];
              const isAssigned = order && (order.rider_id === rider.id || assignedRiderId === rider.id);
              const moving = Boolean(movingRiders[rider.id]);
              const pos = riderCoords[rider.id] ?? CENTER;

              return (
                <div
                  key={rider.id}
                  className="flex flex-col gap-3 rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-white">Rider {idx + 1}</span>
                    <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                      ONLINE · cap {rider.capacity}
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-slate-400">
                    {rider.id.slice(0, 12)}… · {truncateToken(rider.token)}
                  </div>
                  <div className="font-mono text-[11px] text-slate-500">
                    {pos.lat.toFixed(4)}, {pos.lng.toFixed(4)}
                  </div>

                  <label className="flex cursor-pointer items-center gap-2 text-slate-300">
                    <input
                      type="checkbox"
                      checked={moving}
                      onChange={(e) =>
                        setMovingRiders((prev) => ({ ...prev, [rider.id]: e.target.checked }))
                      }
                      className="rounded border-slate-600 bg-slate-900 accent-rose-600"
                    />
                    Simulate movement (2s)
                  </label>

                  <div className="space-y-1.5 border-t border-slate-800 pt-2">
                    <div className="font-medium text-slate-400">Offers ({offers.length})</div>
                    {offers.length === 0 ? (
                      <div className="text-slate-600">No active offers</div>
                    ) : (
                      offers.map((offer) => (
                        <div
                          key={offer.offer_id}
                          className="flex items-center justify-between gap-2 rounded border border-rose-500/30 bg-rose-950/30 p-2"
                        >
                          <span className="font-mono text-[10px] text-rose-200">
                            {offer.order_id.slice(0, 8)}…
                          </span>
                          <button
                            type="button"
                            onClick={() => handleAcceptOffer(rider.id, rider.token, offer.offer_id)}
                            className="rounded bg-rose-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-rose-500"
                          >
                            Accept
                          </button>
                        </div>
                      ))
                    )}
                  </div>

                  {isAssigned && (
                    <div className="flex gap-2 border-t border-slate-800 pt-2">
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => handleRiderStatus(rider.id, rider.token, 'PICKED_UP')}
                        className="flex-1 rounded bg-sky-600 py-1.5 text-[11px] font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
                      >
                        Picked up
                      </button>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => handleRiderStatus(rider.id, rider.token, 'DELIVERED')}
                        className="flex-1 rounded bg-emerald-600 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                      >
                        Delivered
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <EventLog entries={logs} onClear={() => setLogs([])} />
    </div>
  );
}

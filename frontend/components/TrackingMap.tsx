'use client';

import { useEffect } from 'react';
import L from 'leaflet';
import { MapContainer, Marker, Popup, TileLayer, useMap } from 'react-leaflet';
import type { LatLng } from '@/lib/types';

export interface TrackingMapProps {
  restaurant?: LatLng | null;
  customer?: LatLng | null;
  rider?: LatLng | null;
}

function makeBadgeIcon(label: string, colorClass: string, extraClass?: string): L.DivIcon {
  return L.divIcon({
    className: extraClass ?? '',
    html: `<div style="display:flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:9999px;background:${colorClass};color:white;font-weight:700;font-size:12px;border:2px solid white;box-shadow:0 2px 8px rgba(0,0,0,0.45);">${label}</div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
  });
}

const restaurantIcon = makeBadgeIcon('R', '#f59e0b');
const customerIcon = makeBadgeIcon('C', '#10b981');
const riderIcon = makeBadgeIcon('🛵', '#e11d48', 'tomato-rider-marker');

function FitBounds({ points }: { points: LatLng[] }) {
  const map = useMap();

  useEffect(() => {
    if (points.length === 0) return;
    if (points.length === 1) {
      map.setView([points[0]!.lat, points[0]!.lng], 14);
      return;
    }
    const bounds = L.latLngBounds(points.map((p) => [p.lat, p.lng] as [number, number]));
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 15 });
  }, [map, points]);

  return null;
}

export default function TrackingMap({ restaurant, customer, rider }: TrackingMapProps) {
  const points: LatLng[] = [];
  if (restaurant) points.push(restaurant);
  if (customer) points.push(customer);
  if (rider) points.push(rider);

  const center: [number, number] = points[0]
    ? [points[0].lat, points[0].lng]
    : [12.9716, 77.5946];

  return (
    <div className="h-[360px] w-full overflow-hidden rounded-xl border border-slate-800 bg-slate-900">
      <MapContainer center={center} zoom={14} scrollWheelZoom className="h-full w-full">
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />
        <FitBounds points={points} />
        {restaurant && (
          <Marker position={[restaurant.lat, restaurant.lng]} icon={restaurantIcon}>
            <Popup>Restaurant</Popup>
          </Marker>
        )}
        {customer && (
          <Marker position={[customer.lat, customer.lng]} icon={customerIcon}>
            <Popup>Customer Delivery Location</Popup>
          </Marker>
        )}
        {rider && (
          <Marker position={[rider.lat, rider.lng]} icon={riderIcon}>
            <Popup>Assigned Rider (Live)</Popup>
          </Marker>
        )}
      </MapContainer>
    </div>
  );
}

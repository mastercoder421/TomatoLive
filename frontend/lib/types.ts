export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export interface PublicUser {
  id: string;
  role: UserRole;
  name: string;
  email: string;
}

export interface AuthResponse {
  user: PublicUser;
  token: string;
}

export interface OrderItem {
  menu_item_id?: string;
  name: string;
  price: number;
  quantity: number;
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
}

export interface EvalRiderActor {
  id: string;
  token: string;
  capacity: number;
}

export interface EvalActor {
  id: string;
  token: string;
}

export interface EvalActorsResponse {
  riders: EvalRiderActor[];
  restaurants: EvalActor[];
  customers: EvalActor[];
}

export interface RiderOfferItem {
  offer_id: string;
  order_id: string;
}

export interface RiderOffersResponse {
  offers: RiderOfferItem[];
}

export interface AcceptOfferResponse {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: 'ACCEPTED';
  order_status: string;
  idempotent: boolean;
}

export interface MockPaymentResponse {
  duplicate: boolean;
  order_id?: string;
  payment_status?: string;
  status?: OrderStatus;
}

export interface LocationPingResponse {
  accepted: boolean;
  rider_id: string;
  lat: number;
  lng: number;
  timestamp: string;
}

export interface TrackingSnapshotEvent {
  order_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  rider_location: LatLng | null;
  eta_seconds: number | null;
  timestamp: string;
}

export interface TrackingStatusChangedEvent {
  order_id: string;
  from_status: OrderStatus;
  to_status: OrderStatus;
  actor_role: string;
  timestamp: string;
}

export interface TrackingRiderLocationEvent {
  order_id: string;
  rider_id: string;
  lat: number;
  lng: number;
  timestamp: string;
}

export interface TrackingEtaUpdatedEvent {
  order_id: string;
  eta_seconds: number;
  distance_meters: number;
  next_stop: 'restaurant' | 'customer';
  timestamp: string;
}

export interface ApiLogEntry {
  id: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  errorCode?: string;
  timestamp: string;
}

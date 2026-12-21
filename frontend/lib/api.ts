import type {
  AcceptOfferResponse,
  ApiErrorEnvelope,
  ApiLogEntry,
  AuthResponse,
  EvalActorsResponse,
  LatLng,
  LocationPingResponse,
  MockPaymentResponse,
  OrderItem,
  OrderResponse,
  OrderStatus,
  RiderOffersResponse,
} from './types';

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL?.trim() || 'http://localhost:3000'
).replace(/\/+$/, '');

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export type ApiLogListener = (entry: ApiLogEntry) => void;

let globalLogListener: ApiLogListener | null = null;

export function setApiLogListener(listener: ApiLogListener | null): void {
  globalLogListener = listener;
}

function isErrorEnvelope(value: unknown): value is ApiErrorEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const err = record['error'];
  if (typeof err !== 'object' || err === null) return false;
  const errRec = err as Record<string, unknown>;
  return typeof errRec['code'] === 'string' && typeof errRec['message'] === 'string';
}

export interface RequestOptions {
  method?: 'GET' | 'POST';
  path: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export async function apiRequest<T>(options: RequestOptions): Promise<T> {
  const method = options.method ?? 'GET';
  const url = `${API_BASE_URL}${options.path}`;
  const startedAt = performance.now();

  const headers: Record<string, string> = {
    ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers ?? {}),
  };

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (err) {
    const durationMs = Math.round(performance.now() - startedAt);
    globalLogListener?.({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      method,
      path: options.path,
      status: 0,
      durationMs,
      errorCode: 'NETWORK_ERROR',
      timestamp: new Date().toISOString(),
    });
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      err instanceof Error ? err.message : 'Unable to reach backend API',
    );
  }

  const durationMs = Math.round(performance.now() - startedAt);
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }

  if (!res.ok) {
    const envelope = isErrorEnvelope(json) ? json.error : null;
    const code = envelope?.code ?? `HTTP_${res.status}`;
    const message = envelope?.message ?? res.statusText ?? 'Request failed';
    globalLogListener?.({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      method,
      path: options.path,
      status: res.status,
      durationMs,
      errorCode: code,
      timestamp: new Date().toISOString(),
    });
    throw new ApiError(res.status, code, message, envelope?.details ?? {});
  }

  globalLogListener?.({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    method,
    path: options.path,
    status: res.status,
    durationMs,
    timestamp: new Date().toISOString(),
  });

  return json as T;
}

export function registerCustomer(input: {
  name: string;
  email: string;
  password: string;
}): Promise<AuthResponse> {
  return apiRequest<AuthResponse>({
    method: 'POST',
    path: '/api/auth/register',
    body: input,
  });
}

export function loginUser(input: { email: string; password: string }): Promise<AuthResponse> {
  return apiRequest<AuthResponse>({
    method: 'POST',
    path: '/api/auth/login',
    body: input,
  });
}

export function createEvalActors(input: {
  riders: number;
  restaurants: number;
  customers: number;
  near: LatLng;
  rider_capacity: number;
}): Promise<EvalActorsResponse> {
  return apiRequest<EvalActorsResponse>({
    method: 'POST',
    path: '/api/eval/actors',
    body: input,
  });
}

export function createOrder(
  token: string,
  idempotencyKey: string,
  input: {
    restaurant_id: string;
    items: OrderItem[];
    delivery_location: LatLng;
  },
): Promise<OrderResponse> {
  return apiRequest<OrderResponse>({
    method: 'POST',
    path: '/api/orders',
    token,
    headers: { 'Idempotency-Key': idempotencyKey },
    body: input,
  });
}

export function getOrder(token: string, orderId: string): Promise<OrderResponse> {
  return apiRequest<OrderResponse>({
    method: 'GET',
    path: `/api/orders/${orderId}`,
    token,
  });
}

export function updateOrderStatus(
  token: string,
  orderId: string,
  status: OrderStatus,
): Promise<OrderResponse> {
  return apiRequest<OrderResponse>({
    method: 'POST',
    path: `/api/orders/${orderId}/status`,
    token,
    body: { status },
  });
}

export function triggerDevMockPayment(
  token: string,
  orderId: string,
): Promise<MockPaymentResponse> {
  return apiRequest<MockPaymentResponse>({
    method: 'POST',
    path: '/api/dev/mock-payment',
    token,
    body: { order_id: orderId },
  });
}

export function getRiderOffers(token: string, riderId: string): Promise<RiderOffersResponse> {
  return apiRequest<RiderOffersResponse>({
    method: 'GET',
    path: `/api/riders/${riderId}/offers`,
    token,
  });
}

export function acceptRiderOffer(
  token: string,
  riderId: string,
  offerId: string,
): Promise<AcceptOfferResponse> {
  return apiRequest<AcceptOfferResponse>({
    method: 'POST',
    path: `/api/riders/${riderId}/offers/${offerId}/accept`,
    token,
  });
}

export function postRiderLocation(
  token: string,
  riderId: string,
  coords: LatLng,
): Promise<LocationPingResponse> {
  return apiRequest<LocationPingResponse>({
    method: 'POST',
    path: `/api/riders/${riderId}/location`,
    token,
    body: coords,
  });
}

export function truncateToken(token: string): string {
  if (token.length <= 20) return token;
  return `${token.slice(0, 10)}...${token.slice(-8)}`;
}

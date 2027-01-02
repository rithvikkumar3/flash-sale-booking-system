export interface User {
  id: string;
  email: string;
  role: 'user' | 'admin';
  createdAt: string;
}

export interface EventSummary {
  id: string;
  title: string;
  description: string;
  startsAt: string;
  createdAt: string;
  totalSeats: number;
  availableSeats: number;
}

export interface SeatItem {
  id: string;
  section: string;
  row: string;
  number: number;
  priceCents: number;
  status: 'AVAILABLE' | 'HELD' | 'BOOKED';
  version: number;
  expiresAt: string | null;
}

export interface BookingView {
  id: string;
  eventId: string;
  eventTitle: string;
  eventStartsAt: string;
  seatId: string;
  section: string;
  row: string;
  number: number;
  priceCents: number;
  status: 'PENDING' | 'CONFIRMED' | 'EXPIRED' | 'FAILED';
  expiresAt: string;
  createdAt: string;
  serverTime: string;
}

export interface ApiErrorPayload {
  error?: {
    code?: string;
    message?: string;
  };
}

export async function apiRequest<T>(
  url: string,
  options: RequestInit & { token?: string | null } = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (options.token) {
    headers.set('Authorization', `Bearer ${options.token}`);
  }

  const res = await fetch(url, {
    ...options,
    headers,
    credentials: 'include',
  });

  if (res.status === 204) {
    return undefined as T;
  }

  const data = (await res.json().catch(() => ({}))) as T & ApiErrorPayload;
  if (!res.ok) {
    throw new Error(data.error?.message ?? `Request failed (${res.status})`);
  }
  return data;
}

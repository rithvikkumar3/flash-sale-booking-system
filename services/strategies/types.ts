import type { PoolClient } from 'pg';

export type BookingStrategyName = 'conditional' | 'pessimistic' | 'optimistic' | 'naive';

export interface AcquireSeatParams {
  userId: string;
  eventId: string;
  seatId: string;
  newBookingId: string;
  holdTtlSeconds: number;
}

export interface AcquiredSeatResult {
  id: string;
  eventId: string;
  section: string;
  row: string;
  number: number;
  priceCents: number;
  status: 'HELD';
  version: number;
  heldUntil: Date;
}

export interface BookingStrategy {
  readonly name: BookingStrategyName;
  acquireSeatForHold: (
    client: PoolClient,
    params: AcquireSeatParams,
  ) => Promise<AcquiredSeatResult>;
}

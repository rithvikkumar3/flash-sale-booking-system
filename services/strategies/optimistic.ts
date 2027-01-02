import type { PoolClient } from 'pg';
import { ConflictError, NotFoundError } from '../../http/errors.js';
import { assertSeatTransition, type SeatStatus } from '../state-machine.js';
import { expireStalePendingBookings, mapAcquiredSeat, type SeatRowReturning } from './shared.js';
import type { AcquiredSeatResult, AcquireSeatParams, BookingStrategy } from './types.js';

export class OptimisticBookingStrategy implements BookingStrategy {
  public readonly name = 'optimistic' as const;

  async acquireSeatForHold(
    client: PoolClient,
    params: AcquireSeatParams,
  ): Promise<AcquiredSeatResult> {
    const { userId, eventId, seatId, newBookingId, holdTtlSeconds } = params;

    const readRes = await client.query<{
      id: string;
      status: SeatStatus;
      version: number;
      is_expired: boolean;
    }>(
      `SELECT id, status, version,
              (held_until IS NOT NULL AND held_until <= now()) AS is_expired
       FROM seats
       WHERE id = $1 AND event_id = $2`,
      [seatId, eventId],
    );

    const existing = readRes.rows[0];
    if (!existing) {
      throw new NotFoundError('Seat not found for this event', 'SEAT_NOT_FOUND');
    }

    const canAcquire =
      existing.status === 'AVAILABLE' || (existing.status === 'HELD' && existing.is_expired);
    if (!canAcquire) {
      throw new ConflictError('Seat is currently held or booked', 'SEAT_UNAVAILABLE');
    }

    assertSeatTransition(existing.status, 'HELD');

    const updateRes = await client.query<SeatRowReturning>(
      `UPDATE seats
       SET status = 'HELD'::"SeatStatus",
           held_by_user_id = $3,
           held_by_booking_id = $4,
           held_until = now() + ($5 * interval '1 second'),
           version = version + 1,
           updated_at = now()
       WHERE id = $1 AND event_id = $2 AND version = $6
       RETURNING id, event_id, section, row, number, price_cents, status, version, held_until`,
      [seatId, eventId, userId, newBookingId, holdTtlSeconds, existing.version],
    );

    const updated = updateRes.rows[0];
    if (!updated) {
      throw new ConflictError(
        'Seat was modified concurrently; retry hold',
        'SEAT_VERSION_CONFLICT',
      );
    }

    await expireStalePendingBookings(client, seatId, true);
    return mapAcquiredSeat(updated);
  }
}

import type { PoolClient } from 'pg';
import { ConflictError, NotFoundError } from '../../http/errors.js';
import { assertSeatTransition } from '../state-machine.js';
import { expireStalePendingBookings, mapAcquiredSeat, type SeatRowReturning } from './shared.js';
import type { AcquiredSeatResult, AcquireSeatParams, BookingStrategy } from './types.js';

export class ConditionalBookingStrategy implements BookingStrategy {
  public readonly name = 'conditional' as const;

  async acquireSeatForHold(
    client: PoolClient,
    params: AcquireSeatParams,
  ): Promise<AcquiredSeatResult> {
    const { userId, eventId, seatId, newBookingId, holdTtlSeconds } = params;

    const updateRes = await client.query<SeatRowReturning>(
      `UPDATE seats
       SET status = 'HELD'::"SeatStatus",
           held_by_user_id = $3,
           held_by_booking_id = $4,
           held_until = now() + ($5 * interval '1 second'),
           version = version + 1,
           updated_at = now()
       WHERE id = $1
         AND event_id = $2
         AND (
           status = 'AVAILABLE'
           OR (status = 'HELD' AND held_until <= now())
         )
       RETURNING id, event_id, section, row, number, price_cents, status, version, held_until`,
      [seatId, eventId, userId, newBookingId, holdTtlSeconds],
    );

    const row = updateRes.rows[0];
    if (!row) {
      const existsRes = await client.query<{ id: string }>(
        `SELECT id FROM seats WHERE id = $1 AND event_id = $2`,
        [seatId, eventId],
      );
      if (!existsRes.rows[0]) {
        throw new NotFoundError('Seat not found for this event', 'SEAT_NOT_FOUND');
      }
      throw new ConflictError('Seat is currently held or booked', 'SEAT_UNAVAILABLE');
    }

    const expiredCount = await expireStalePendingBookings(client, seatId, true);
    assertSeatTransition(expiredCount > 0 ? 'HELD' : 'AVAILABLE', row.status);

    return mapAcquiredSeat(row);
  }
}

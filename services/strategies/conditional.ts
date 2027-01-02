import type { PoolClient } from 'pg';
import { ConflictError, NotFoundError } from '../../http/errors.js';
import { assertBookingTransition, assertSeatTransition } from '../state-machine.js';
import type { AcquiredSeatResult, AcquireSeatParams, BookingStrategy } from './types.js';

export class ConditionalBookingStrategy implements BookingStrategy {
  public readonly name = 'conditional' as const;

  async acquireSeatForHold(
    client: PoolClient,
    params: AcquireSeatParams,
  ): Promise<AcquiredSeatResult> {
    const { userId, eventId, seatId, newBookingId, holdTtlSeconds } = params;

    const updateRes = await client.query<{
      id: string;
      event_id: string;
      section: string;
      row: string;
      number: number;
      price_cents: number;
      status: 'HELD';
      version: number;
      held_until: Date;
    }>(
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

    // If seat was previously held and expired, expire its prior PENDING booking in canonical order (user -> seat -> booking)
    const expiredBookingRes = await client.query<{ id: string; status: 'PENDING' }>(
      `SELECT id, status
       FROM bookings
       WHERE seat_id = $1 AND status = 'PENDING' AND expires_at <= now()
       FOR UPDATE`,
      [seatId],
    );

    assertSeatTransition(expiredBookingRes.rows.length > 0 ? 'HELD' : 'AVAILABLE', row.status);

    for (const oldBooking of expiredBookingRes.rows) {
      assertBookingTransition(oldBooking.status, 'EXPIRED');
      await client.query(
        `UPDATE bookings
         SET status = 'EXPIRED'::"BookingStatus", updated_at = now()
         WHERE id = $1`,
        [oldBooking.id],
      );
    }

    return {
      id: row.id,
      eventId: row.event_id,
      section: row.section,
      row: row.row,
      number: row.number,
      priceCents: row.price_cents,
      status: row.status,
      version: row.version,
      heldUntil: row.held_until,
    };
  }
}

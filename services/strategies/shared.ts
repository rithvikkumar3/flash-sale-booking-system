import type { PoolClient } from 'pg';
import { assertBookingTransition } from '../state-machine.js';
import type { AcquiredSeatResult } from './types.js';

export interface SeatRowReturning {
  id: string;
  event_id: string;
  section: string;
  row: string;
  number: number;
  price_cents: number;
  status: 'HELD';
  version: number;
  held_until: Date;
}

export function mapAcquiredSeat(row: SeatRowReturning): AcquiredSeatResult {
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

export async function expireStalePendingBookings(
  client: PoolClient,
  seatId: string,
  lockRows: boolean,
): Promise<number> {
  const lockClause = lockRows ? 'FOR UPDATE' : '';
  const expiredBookingRes = await client.query<{ id: string; status: 'PENDING' }>(
    `SELECT id, status
     FROM bookings
     WHERE seat_id = $1 AND status = 'PENDING' AND expires_at <= now()
     ${lockClause}`,
    [seatId],
  );

  for (const oldBooking of expiredBookingRes.rows) {
    assertBookingTransition(oldBooking.status, 'EXPIRED');
    await client.query(
      `UPDATE bookings
       SET status = 'EXPIRED'::"BookingStatus", updated_at = now()
       WHERE id = $1`,
      [oldBooking.id],
    );
  }

  return expiredBookingRes.rows.length;
}

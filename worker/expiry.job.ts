import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { EventsCache } from '../providers/cache/events-cache.js';
import type { SeatPubSub } from '../providers/cache/seat-pubsub.js';
import { withTxRetry } from '../services/db-retry.js';
import {
  assertBookingTransition,
  assertSeatTransition,
  type BookingStatus,
  type SeatStatus,
} from '../services/state-machine.js';

export async function runExpiryCleanupOnce(deps: {
  pool: Pool;
  eventsCache: EventsCache;
  seatPubSub: SeatPubSub;
  logger: Logger;
  batchSize?: number;
}): Promise<number> {
  const { pool, eventsCache, seatPubSub, logger, batchSize = 50 } = deps;

  const candidates = await pool.query<{
    id: string;
    held_by_user_id: string | null;
    held_by_booking_id: string | null;
  }>(
    `SELECT id, held_by_user_id, held_by_booking_id
     FROM seats
     WHERE status = 'HELD' AND held_until <= now()
     ORDER BY held_until ASC
     LIMIT $1`,
    [batchSize],
  );

  let cleaned = 0;
  for (const candidate of candidates.rows) {
    try {
      const releaseInfo = await withTxRetry(pool, async (client) => {
        // Canonical lock order: 1. user -> 2. seat -> 3. booking
        if (candidate.held_by_user_id) {
          await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [
            candidate.held_by_user_id,
          ]);
        }

        const seatRes = await client.query<{
          id: string;
          event_id: string;
          status: SeatStatus;
          held_by_booking_id: string | null;
          is_expired: boolean;
        }>(
          `SELECT id, event_id, status, held_by_booking_id,
                  (held_until IS NOT NULL AND held_until <= now()) AS is_expired
           FROM seats
           WHERE id = $1
           FOR UPDATE`,
          [candidate.id],
        );

        const seat = seatRes.rows[0];
        if (!seat || seat.status !== 'HELD' || !seat.is_expired) {
          return null;
        }

        if (seat.held_by_booking_id) {
          const bookingRes = await client.query<{ id: string; status: BookingStatus }>(
            `SELECT id, status FROM bookings WHERE id = $1 FOR UPDATE`,
            [seat.held_by_booking_id],
          );
          const booking = bookingRes.rows[0];
          if (booking && booking.status === 'PENDING') {
            assertBookingTransition(booking.status, 'EXPIRED');
            await client.query(
              `UPDATE bookings SET status = 'EXPIRED'::"BookingStatus", updated_at = now() WHERE id = $1`,
              [booking.id],
            );
          }
        }

        assertSeatTransition(seat.status, 'AVAILABLE');
        const updatedSeat = await client.query<{ version: number }>(
          `UPDATE seats
           SET status = 'AVAILABLE'::"SeatStatus",
               held_by_user_id = NULL,
               held_by_booking_id = NULL,
               held_until = NULL,
               version = version + 1,
               updated_at = now()
           WHERE id = $1
           RETURNING version`,
          [seat.id],
        );

        return {
          eventId: seat.event_id,
          seatId: seat.id,
          version: updatedSeat.rows[0]!.version,
        };
      });

      if (releaseInfo) {
        cleaned += 1;
        await eventsCache.invalidateEventList();
        await seatPubSub.publishSeatChange(releaseInfo.eventId, {
          seatId: releaseInfo.seatId,
          status: 'AVAILABLE',
          version: releaseInfo.version,
          expiresAt: null,
        });
      }
    } catch (err) {
      logger.warn({ err, seatId: candidate.id }, 'Expiry cleanup failed for seat');
    }
  }

  return cleaned;
}

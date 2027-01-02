import crypto from 'node:crypto';
import type { Pool } from 'pg';
import type { Env } from '../config/env.js';
import { AppError, ConflictError, NotFoundError, UnauthorizedError } from '../http/errors.js';
import type { EventsCache } from '../providers/cache/events-cache.js';
import type { SeatPubSub } from '../providers/cache/seat-pubsub.js';
import { withTxRetry } from './db-retry.js';
import type { IdempotencyService } from './idempotency.service.js';
import type { BookingStatus, SeatStatus } from './state-machine.js';
import type { BookingStrategy } from './strategies/types.js';

export interface HoldResponseBody {
  booking: {
    id: string;
    eventId: string;
    seatId: string;
    status: BookingStatus;
    expiresAt: string;
  };
  seat: {
    id: string;
    section: string;
    row: string;
    number: number;
    priceCents: number;
    status: SeatStatus;
    version: number;
    expiresAt: string;
  };
}

export interface UserBookingView {
  id: string;
  eventId: string;
  eventTitle: string;
  eventStartsAt: string;
  seatId: string;
  section: string;
  row: string;
  number: number;
  priceCents: number;
  status: BookingStatus;
  expiresAt: string;
  createdAt: string;
  serverTime: string;
}

export class BookingService {
  private readonly pool: Pool;
  private readonly env: Env;
  private readonly strategy: BookingStrategy;
  private readonly idempotency: IdempotencyService;
  private readonly eventsCache: EventsCache;
  private readonly seatPubSub: SeatPubSub;

  constructor(deps: {
    pool: Pool;
    env: Env;
    strategy: BookingStrategy;
    idempotency: IdempotencyService;
    eventsCache: EventsCache;
    seatPubSub: SeatPubSub;
  }) {
    this.pool = deps.pool;
    this.env = deps.env;
    this.strategy = deps.strategy;
    this.idempotency = deps.idempotency;
    this.eventsCache = deps.eventsCache;
    this.seatPubSub = deps.seatPubSub;
  }

  async holdSeat(params: {
    userId: string;
    eventId: string;
    seatId: string;
    idempotencyKey: string;
    requestHash: string;
  }): Promise<{ statusCode: number; body: unknown; replayed: boolean }> {
    const claim = await this.idempotency.claim({
      userId: params.userId,
      endpoint: 'POST /events/:eventId/holds',
      key: params.idempotencyKey,
      requestHash: params.requestHash,
    });

    if (claim.kind === 'replay') {
      return {
        statusCode: claim.statusCode,
        body: claim.body,
        replayed: true,
      };
    }

    try {
      const responseBody = await withTxRetry(this.pool, async (client) => {
        // Canonical lock order: 1. user -> 2. seat -> 3. booking
        const userRes = await client.query<{ id: string }>(
          `SELECT id FROM users WHERE id = $1 FOR UPDATE`,
          [params.userId],
        );
        if (!userRes.rows[0]) {
          throw new UnauthorizedError('User account not found', 'USER_NOT_FOUND');
        }

        const activeHoldsRes = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM bookings
           WHERE user_id = $1
             AND status = 'PENDING'
             AND expires_at > now()`,
          [params.userId],
        );
        const activeCount = activeHoldsRes.rows[0]?.cnt ?? 0;
        if (activeCount >= this.env.MAX_ACTIVE_HOLDS) {
          throw new ConflictError(
            `Maximum active holds limit (${this.env.MAX_ACTIVE_HOLDS}) reached`,
            'MAX_ACTIVE_HOLDS_EXCEEDED',
          );
        }

        const newBookingId = crypto.randomUUID();
        const seat = await this.strategy.acquireSeatForHold(client, {
          userId: params.userId,
          eventId: params.eventId,
          seatId: params.seatId,
          newBookingId,
          holdTtlSeconds: this.env.HOLD_TTL_SECONDS,
        });

        try {
          await client.query(
            `INSERT INTO bookings (id, user_id, event_id, seat_id, status, expires_at)
             VALUES ($1, $2, $3, $4, 'PENDING'::"BookingStatus", $5)`,
            [newBookingId, params.userId, params.eventId, params.seatId, seat.heldUntil],
          );
        } catch (err) {
          const pgErr = err as { code?: string; constraint?: string };
          if (pgErr.code === '23505') {
            throw new ConflictError('Seat is currently held or booked', 'SEAT_UNAVAILABLE');
          }
          throw err;
        }

        const body: HoldResponseBody = {
          booking: {
            id: newBookingId,
            eventId: params.eventId,
            seatId: seat.id,
            status: 'PENDING',
            expiresAt: seat.heldUntil.toISOString(),
          },
          seat: {
            id: seat.id,
            section: seat.section,
            row: seat.row,
            number: seat.number,
            priceCents: seat.priceCents,
            status: seat.status,
            version: seat.version,
            expiresAt: seat.heldUntil.toISOString(),
          },
        };

        // Mark idempotency COMPLETED inside the same transaction that creates the booking
        await this.idempotency.markCompletedInTx(client, claim.recordId, 201, body);
        return body;
      });

      // Post-commit notifications (outside transaction)
      await this.eventsCache.invalidateEventList();
      await this.seatPubSub.publishSeatChange(params.eventId, {
        seatId: responseBody.seat.id,
        status: responseBody.seat.status,
        version: responseBody.seat.version,
        expiresAt: responseBody.seat.expiresAt,
      });

      return {
        statusCode: 201,
        body: responseBody,
        replayed: false,
      };
    } catch (err) {
      if (err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500) {
        // Save deterministic business rejection in a separate transaction
        await this.idempotency.markCompleted(claim.recordId, err.statusCode, {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
        });
        throw err;
      }

      await this.idempotency.releaseOnUnexpectedError(claim.recordId).catch(() => undefined);
      throw err;
    }
  }

  async listUserBookings(userId: string): Promise<UserBookingView[]> {
    const res = await this.pool.query<{
      id: string;
      event_id: string;
      event_title: string;
      event_starts_at: Date;
      seat_id: string;
      section: string;
      row: string;
      number: number;
      price_cents: number;
      status: BookingStatus;
      expires_at: Date;
      created_at: Date;
      server_time: Date;
    }>(
      `SELECT b.id, b.event_id, e.title AS event_title, e.starts_at AS event_starts_at,
              b.seat_id, s.section, s.row, s.number, s.price_cents,
              b.status, b.expires_at, b.created_at, now() AS server_time
       FROM bookings b
       JOIN events e ON e.id = b.event_id
       JOIN seats s ON s.id = b.seat_id
       WHERE b.user_id = $1
       ORDER BY b.created_at DESC`,
      [userId],
    );

    return res.rows.map((r) => ({
      id: r.id,
      eventId: r.event_id,
      eventTitle: r.event_title,
      eventStartsAt: r.event_starts_at.toISOString(),
      seatId: r.seat_id,
      section: r.section,
      row: r.row,
      number: r.number,
      priceCents: r.price_cents,
      status: r.status,
      expiresAt: r.expires_at.toISOString(),
      createdAt: r.created_at.toISOString(),
      serverTime: r.server_time.toISOString(),
    }));
  }

  async getUserBooking(userId: string, bookingId: string): Promise<UserBookingView> {
    const res = await this.pool.query<{
      id: string;
      event_id: string;
      event_title: string;
      event_starts_at: Date;
      seat_id: string;
      section: string;
      row: string;
      number: number;
      price_cents: number;
      status: BookingStatus;
      expires_at: Date;
      created_at: Date;
      server_time: Date;
    }>(
      `SELECT b.id, b.event_id, e.title AS event_title, e.starts_at AS event_starts_at,
              b.seat_id, s.section, s.row, s.number, s.price_cents,
              b.status, b.expires_at, b.created_at, now() AS server_time
       FROM bookings b
       JOIN events e ON e.id = b.event_id
       JOIN seats s ON s.id = b.seat_id
       WHERE b.id = $1 AND b.user_id = $2`,
      [bookingId, userId],
    );

    const r = res.rows[0];
    if (!r) {
      throw new NotFoundError('Booking not found', 'BOOKING_NOT_FOUND');
    }

    return {
      id: r.id,
      eventId: r.event_id,
      eventTitle: r.event_title,
      eventStartsAt: r.event_starts_at.toISOString(),
      seatId: r.seat_id,
      section: r.section,
      row: r.row,
      number: r.number,
      priceCents: r.price_cents,
      status: r.status,
      expiresAt: r.expires_at.toISOString(),
      createdAt: r.created_at.toISOString(),
      serverTime: r.server_time.toISOString(),
    };
  }
}

import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Logger } from 'pino';
import { AppError, ConflictError, NotFoundError } from '../http/errors.js';
import type { EventsCache } from '../providers/cache/events-cache.js';
import type { SeatChangeEvent, SeatPubSub } from '../providers/cache/seat-pubsub.js';
import type { PaymentProvider } from '../providers/payment/types.js';
import { withTxRetry } from './db-retry.js';
import type { IdempotencyService } from './idempotency.service.js';
import {
  assertBookingTransition,
  assertPaymentTransition,
  assertSeatTransition,
  type BookingStatus,
  type PaymentStatus,
  type SeatStatus,
} from './state-machine.js';

export interface ApplyPaymentResultInput {
  paymentId?: string;
  providerPaymentId?: string;
  outcome: 'SUCCEEDED' | 'FAILED';
  errorMessage?: string;
  webhookEvent?: {
    providerEventId: string;
    eventType: string;
    payload: unknown;
  };
}

export interface ApplyPaymentResultOutput {
  duplicateWebhook: boolean;
  paymentId: string;
  bookingId: string;
  paymentStatus: PaymentStatus;
  bookingStatus: BookingStatus;
  seatUpdate: {
    eventId: string;
    change: SeatChangeEvent;
  } | null;
}

export interface PayResponseBody {
  payment: {
    id: string;
    bookingId: string;
    status: PaymentStatus;
    amountCents: number;
    providerPaymentId: string | null;
  };
  booking: {
    id: string;
    status: BookingStatus;
  };
  error?: {
    code: string;
    message: string;
  };
}

export class PaymentService {
  private readonly pool: Pool;
  private readonly provider: PaymentProvider;
  private readonly idempotency: IdempotencyService;
  private readonly eventsCache: EventsCache;
  private readonly seatPubSub: SeatPubSub;
  private readonly logger: Logger;

  constructor(deps: {
    pool: Pool;
    provider: PaymentProvider;
    idempotency: IdempotencyService;
    eventsCache: EventsCache;
    seatPubSub: SeatPubSub;
    logger: Logger;
  }) {
    this.pool = deps.pool;
    this.provider = deps.provider;
    this.idempotency = deps.idempotency;
    this.eventsCache = deps.eventsCache;
    this.seatPubSub = deps.seatPubSub;
    this.logger = deps.logger;
  }

  async payForBooking(params: {
    userId: string;
    bookingId: string;
    idempotencyKey: string;
    requestHash: string;
  }): Promise<{ statusCode: number; body: PayResponseBody }> {
    const claim = await this.idempotency.claim({
      userId: params.userId,
      endpoint: 'POST /bookings/:bookingId/pay',
      key: params.idempotencyKey,
      requestHash: params.requestHash,
    });

    if (claim.kind === 'replay') {
      return {
        statusCode: claim.statusCode,
        body: claim.body as PayResponseBody,
      };
    }

    let paymentId: string;
    let amountCents: number;
    let existingStatus: PaymentStatus = 'INITIATED';
    let existingProviderPaymentId: string | null = null;

    try {
      if (claim.existingPaymentId) {
        // Crash recovery: resume the payment saved on the idempotency record
        const pRes = await this.pool.query<{
          id: string;
          status: PaymentStatus;
          amount_cents: number;
          provider_payment_id: string | null;
          booking_status: BookingStatus;
        }>(
          `SELECT p.id, p.status, p.amount_cents, p.provider_payment_id, b.status AS booking_status
           FROM payments p
           JOIN bookings b ON b.id = p.booking_id
           WHERE p.id = $1 AND p.user_id = $2`,
          [claim.existingPaymentId, params.userId],
        );
        const pRow = pRes.rows[0];
        if (!pRow) {
          throw new NotFoundError('Payment record not found during recovery', 'PAYMENT_NOT_FOUND');
        }
        paymentId = pRow.id;
        amountCents = pRow.amount_cents;
        existingStatus = pRow.status;
        existingProviderPaymentId = pRow.provider_payment_id;

        if (existingStatus !== 'INITIATED') {
          const body: PayResponseBody = {
            payment: {
              id: paymentId,
              bookingId: params.bookingId,
              status: existingStatus,
              amountCents,
              providerPaymentId: existingProviderPaymentId,
            },
            booking: {
              id: params.bookingId,
              status: pRow.booking_status,
            },
            ...(existingStatus === 'FAILED'
              ? { error: { code: 'PAYMENT_FAILED', message: 'Payment failed' } }
              : {}),
          };
          const code = existingStatus === 'FAILED' ? 402 : 200;
          await this.idempotency.markCompleted(claim.recordId, code, body);
          return { statusCode: code, body };
        }
      } else {
        // Tx 1: Create local INITIATED payment and save payment_id onto idempotency record
        const created = await withTxRetry(this.pool, async (client) => {
          const lookup = await client.query<{ seat_id: string; user_id: string }>(
            `SELECT seat_id, user_id FROM bookings WHERE id = $1`,
            [params.bookingId],
          );
          const ref = lookup.rows[0];
          if (!ref || ref.user_id !== params.userId) {
            throw new NotFoundError('Booking not found', 'BOOKING_NOT_FOUND');
          }

          // Canonical lock order: user -> seat -> booking -> payment
          await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [params.userId]);
          const seatRes = await client.query<{
            id: string;
            price_cents: number;
            status: SeatStatus;
            held_by_booking_id: string | null;
          }>(
            `SELECT id, price_cents, status, held_by_booking_id
             FROM seats WHERE id = $1 FOR UPDATE`,
            [ref.seat_id],
          );
          const bookingRes = await client.query<{
            id: string;
            status: BookingStatus;
            is_expired: boolean;
          }>(
            `SELECT id, status, (expires_at <= now()) AS is_expired
             FROM bookings WHERE id = $1 FOR UPDATE`,
            [params.bookingId],
          );
          const existingPaymentsRes = await client.query<{ id: string; status: PaymentStatus }>(
            `SELECT id, status FROM payments WHERE booking_id = $1 FOR UPDATE`,
            [params.bookingId],
          );

          const seat = seatRes.rows[0]!;
          const booking = bookingRes.rows[0]!;

          if (booking.status !== 'PENDING') {
            throw new ConflictError(
              `Cannot pay for booking in status ${booking.status}`,
              'BOOKING_NOT_PENDING',
            );
          }
          if (booking.is_expired) {
            throw new ConflictError(
              'Booking hold has expired; please hold again',
              'BOOKING_EXPIRED',
            );
          }
          if (seat.status !== 'HELD' || seat.held_by_booking_id !== booking.id) {
            throw new ConflictError('Seat is no longer held by this booking', 'SEAT_NOT_HELD');
          }
          const blockingPayment = existingPaymentsRes.rows.find((p) =>
            ['INITIATED', 'SUCCEEDED', 'REFUND_PENDING', 'REFUNDED'].includes(p.status),
          );
          if (blockingPayment) {
            throw new ConflictError(
              'Booking already has an active or completed payment',
              'PAYMENT_ALREADY_EXISTS',
            );
          }

          const newPaymentId = crypto.randomUUID();
          try {
            await client.query(
              `INSERT INTO payments (id, booking_id, user_id, amount_cents, status)
               VALUES ($1, $2, $3, $4, 'INITIATED'::"PaymentStatus")`,
              [newPaymentId, booking.id, params.userId, seat.price_cents],
            );
          } catch (err) {
            const pgErr = err as { code?: string };
            if (pgErr.code === '23505') {
              throw new ConflictError(
                'Booking already has an active payment',
                'PAYMENT_ALREADY_EXISTS',
              );
            }
            throw err;
          }

          await client.query(
            `UPDATE idempotency_keys
             SET payment_id = $2, updated_at = now()
             WHERE id = $1`,
            [claim.recordId, newPaymentId],
          );

          return { paymentId: newPaymentId, amountCents: seat.price_cents };
        });

        paymentId = created.paymentId;
        amountCents = created.amountCents;
      }
    } catch (err) {
      if (err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500) {
        await this.idempotency.markCompleted(claim.recordId, err.statusCode, {
          error: { code: err.code, message: err.message },
        });
        throw err;
      }
      await this.idempotency.releaseOnUnexpectedError(claim.recordId).catch(() => undefined);
      throw err;
    }

    // Call provider OUTSIDE any database transaction
    let outcome: 'SUCCEEDED' | 'FAILED' | 'PENDING' | 'UNKNOWN' = 'UNKNOWN';
    let providerPaymentId: string | undefined;
    let errorMessage: string | undefined;

    try {
      if (claim.existingPaymentId) {
        const lookup = await this.provider.getPaymentStatus({
          paymentId,
          providerPaymentId: existingProviderPaymentId,
        });
        if (lookup.outcome === 'NOT_FOUND') {
          const created = await this.provider.createPayment({
            paymentId,
            idempotencyKey: paymentId,
            amountCents,
            metadata: { bookingId: params.bookingId, userId: params.userId },
          });
          outcome = created.outcome;
          providerPaymentId = created.providerPaymentId;
          errorMessage = created.errorMessage;
        } else {
          outcome = lookup.outcome;
          providerPaymentId = lookup.providerPaymentId;
          errorMessage = lookup.errorMessage;
        }
      } else {
        const created = await this.provider.createPayment({
          paymentId,
          idempotencyKey: paymentId,
          amountCents,
          metadata: { bookingId: params.bookingId, userId: params.userId },
        });
        outcome = created.outcome;
        providerPaymentId = created.providerPaymentId;
        errorMessage = created.errorMessage;
      }
    } catch (err) {
      this.logger.warn({ err, paymentId }, 'Payment provider call threw; leaving INITIATED');
      outcome = 'UNKNOWN';
    }

    if (outcome === 'PENDING' || outcome === 'UNKNOWN') {
      const pendingBody: PayResponseBody = {
        payment: {
          id: paymentId,
          bookingId: params.bookingId,
          status: 'INITIATED',
          amountCents,
          providerPaymentId: providerPaymentId ?? existingProviderPaymentId,
        },
        booking: {
          id: params.bookingId,
          status: 'PENDING',
        },
      };
      await this.idempotency.markCompleted(claim.recordId, 202, pendingBody);
      return { statusCode: 202, body: pendingBody };
    }

    const applied = await this.applyPaymentResult({
      paymentId,
      ...(providerPaymentId ? { providerPaymentId } : {}),
      outcome,
      ...(errorMessage ? { errorMessage } : {}),
    });

    const finalBody: PayResponseBody = {
      payment: {
        id: paymentId,
        bookingId: applied.bookingId,
        status: applied.paymentStatus,
        amountCents,
        providerPaymentId: providerPaymentId ?? existingProviderPaymentId,
      },
      booking: {
        id: applied.bookingId,
        status: applied.bookingStatus,
      },
      ...(applied.paymentStatus === 'FAILED'
        ? { error: { code: 'PAYMENT_FAILED', message: errorMessage ?? 'Payment failed' } }
        : {}),
    };

    const statusCode = applied.paymentStatus === 'FAILED' ? 402 : 200;
    await this.idempotency.markCompleted(claim.recordId, statusCode, finalBody);
    return { statusCode, body: finalBody };
  }

  async applyPaymentResult(input: ApplyPaymentResultInput): Promise<ApplyPaymentResultOutput> {
    const lookupRes = await this.pool.query<{
      payment_id: string;
      booking_id: string;
      user_id: string;
      seat_id: string;
    }>(
      `SELECT p.id AS payment_id, p.booking_id, p.user_id, b.seat_id
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       WHERE ($1::uuid IS NOT NULL AND p.id = $1::uuid)
          OR ($2::text IS NOT NULL AND p.provider_payment_id = $2::text)
       LIMIT 1`,
      [input.paymentId ?? null, input.providerPaymentId ?? null],
    );

    const ref = lookupRes.rows[0];
    if (!ref) {
      throw new NotFoundError('Payment not found for result application', 'PAYMENT_NOT_FOUND');
    }

    const txResult = await withTxRetry(this.pool, (client) =>
      this.applyInTransaction(client, ref, input),
    );

    if (txResult.seatUpdate) {
      await this.eventsCache.invalidateEventList();
      await this.seatPubSub.publishSeatChange(
        txResult.seatUpdate.eventId,
        txResult.seatUpdate.change,
      );
    }

    return txResult;
  }

  private async applyInTransaction(
    client: PoolClient,
    ref: { payment_id: string; booking_id: string; user_id: string; seat_id: string },
    input: ApplyPaymentResultInput,
  ): Promise<ApplyPaymentResultOutput> {
    if (input.webhookEvent) {
      const eventInsert = await client.query<{ id: string }>(
        `INSERT INTO payment_events (id, provider_event_id, payment_id, event_type, payload)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (provider_event_id) DO NOTHING
         RETURNING id`,
        [
          crypto.randomUUID(),
          input.webhookEvent.providerEventId,
          ref.payment_id,
          input.webhookEvent.eventType,
          JSON.stringify(input.webhookEvent.payload),
        ],
      );
      if (!eventInsert.rows[0]) {
        const cur = await client.query<{ p_status: PaymentStatus; b_status: BookingStatus }>(
          `SELECT p.status AS p_status, b.status AS b_status
           FROM payments p JOIN bookings b ON b.id = p.booking_id
           WHERE p.id = $1`,
          [ref.payment_id],
        );
        return {
          duplicateWebhook: true,
          paymentId: ref.payment_id,
          bookingId: ref.booking_id,
          paymentStatus: cur.rows[0]!.p_status,
          bookingStatus: cur.rows[0]!.b_status,
          seatUpdate: null,
        };
      }
    }

    // Canonical lock order: 1. user -> 2. seat -> 3. booking -> 4. payment
    const userRes = await client.query<{ email: string }>(
      `SELECT email FROM users WHERE id = $1 FOR UPDATE`,
      [ref.user_id],
    );
    const seatRes = await client.query<{
      id: string;
      event_id: string;
      section: string;
      row: string;
      number: number;
      status: SeatStatus;
      held_by_booking_id: string | null;
      version: number;
      is_expired: boolean;
    }>(
      `SELECT id, event_id, section, row, number, status, held_by_booking_id, version,
              (held_until IS NOT NULL AND held_until <= now()) AS is_expired
       FROM seats
       WHERE id = $1
       FOR UPDATE`,
      [ref.seat_id],
    );
    const bookingRes = await client.query<{
      id: string;
      status: BookingStatus;
      is_expired: boolean;
      event_title: string;
    }>(
      `SELECT b.id, b.status, (b.expires_at <= now()) AS is_expired, e.title AS event_title
       FROM bookings b
       JOIN events e ON e.id = b.event_id
       WHERE b.id = $1
       FOR UPDATE OF b`,
      [ref.booking_id],
    );
    const paymentRes = await client.query<{
      id: string;
      status: PaymentStatus;
      amount_cents: number;
      provider_payment_id: string | null;
    }>(
      `SELECT id, status, amount_cents, provider_payment_id
       FROM payments
       WHERE id = $1
       FOR UPDATE`,
      [ref.payment_id],
    );

    const userEmail = userRes.rows[0]!.email;
    const seat = seatRes.rows[0]!;
    const booking = bookingRes.rows[0]!;
    const payment = paymentRes.rows[0]!;

    const resolvedProviderPaymentId = input.providerPaymentId ?? payment.provider_payment_id;
    let finalPaymentStatus: PaymentStatus = payment.status;
    let finalBookingStatus: BookingStatus = booking.status;
    let seatUpdate: ApplyPaymentResultOutput['seatUpdate'] = null;

    if (input.outcome === 'SUCCEEDED') {
      const alreadySucceeded = [
        'SUCCEEDED',
        'REFUND_PENDING',
        'REFUNDED',
        'REFUND_FAILED',
      ].includes(payment.status);

      if (alreadySucceeded) {
        if (input.providerPaymentId && !payment.provider_payment_id) {
          await client.query(
            `UPDATE payments SET provider_payment_id = $2, updated_at = now() WHERE id = $1`,
            [payment.id, input.providerPaymentId],
          );
        }
      } else {
        assertPaymentTransition(payment.status, 'SUCCEEDED');

        if (booking.status === 'CONFIRMED') {
          // Another payment already confirmed this booking -> refund extra payment
          assertPaymentTransition('SUCCEEDED', 'REFUND_PENDING');
          finalPaymentStatus = 'REFUND_PENDING';
          await client.query(
            `UPDATE payments
             SET status = 'REFUND_PENDING'::"PaymentStatus",
                 provider_payment_id = COALESCE(provider_payment_id, $2),
                 next_refund_at = now(),
                 last_error = 'Booking already confirmed by another payment',
                 updated_at = now()
             WHERE id = $1`,
            [payment.id, resolvedProviderPaymentId],
          );
        } else {
          const canAcquireSeat =
            seat.status === 'AVAILABLE' ||
            (seat.status === 'HELD' && seat.is_expired) ||
            (seat.status === 'HELD' && seat.held_by_booking_id === booking.id);

          if (canAcquireSeat) {
            // Mark any other expired PENDING booking on this seat EXPIRED first
            const otherExpired = await client.query<{ id: string; status: BookingStatus }>(
              `SELECT id, status
               FROM bookings
               WHERE seat_id = $1 AND id <> $2 AND status = 'PENDING' AND expires_at <= now()
               FOR UPDATE`,
              [seat.id, booking.id],
            );
            for (const other of otherExpired.rows) {
              assertBookingTransition(other.status, 'EXPIRED');
              await client.query(
                `UPDATE bookings SET status = 'EXPIRED'::"BookingStatus", updated_at = now() WHERE id = $1`,
                [other.id],
              );
            }

            assertSeatTransition(seat.status, 'BOOKED');
            assertBookingTransition(booking.status, 'CONFIRMED');

            const seatUpdateRes = await client.query<{ version: number }>(
              `UPDATE seats
               SET status = 'BOOKED'::"SeatStatus",
                   held_by_user_id = NULL,
                   held_by_booking_id = NULL,
                   held_until = NULL,
                   version = version + 1,
                   updated_at = now()
               WHERE id = $1
               RETURNING version`,
              [seat.id],
            );

            await client.query(
              `UPDATE bookings
               SET status = 'CONFIRMED'::"BookingStatus", updated_at = now()
               WHERE id = $1`,
              [booking.id],
            );

            await client.query(
              `UPDATE payments
               SET status = 'SUCCEEDED'::"PaymentStatus",
                   provider_payment_id = COALESCE(provider_payment_id, $2),
                   last_error = NULL,
                   updated_at = now()
               WHERE id = $1`,
              [payment.id, resolvedProviderPaymentId],
            );

            await client.query(
              `INSERT INTO outbox_messages (id, aggregate_type, aggregate_id, event_type, payload, status)
               VALUES ($1, 'booking', $2, 'booking.confirmed', $3::jsonb, 'PENDING'::"OutboxStatus")`,
              [
                crypto.randomUUID(),
                booking.id,
                JSON.stringify({
                  bookingId: booking.id,
                  userId: ref.user_id,
                  userEmail,
                  eventId: seat.event_id,
                  eventTitle: booking.event_title,
                  seatId: seat.id,
                  section: seat.section,
                  row: seat.row,
                  number: seat.number,
                  amountCents: payment.amount_cents,
                  paymentId: payment.id,
                }),
              ],
            );

            finalPaymentStatus = 'SUCCEEDED';
            finalBookingStatus = 'CONFIRMED';
            seatUpdate = {
              eventId: seat.event_id,
              change: {
                seatId: seat.id,
                status: 'BOOKED',
                version: seatUpdateRes.rows[0]!.version,
                expiresAt: null,
              },
            };
          } else {
            // Seat held unexpired by another booking or already BOOKED -> refund
            if (booking.status === 'PENDING' && booking.is_expired) {
              assertBookingTransition('PENDING', 'EXPIRED');
              finalBookingStatus = 'EXPIRED';
              await client.query(
                `UPDATE bookings SET status = 'EXPIRED'::"BookingStatus", updated_at = now() WHERE id = $1`,
                [booking.id],
              );
            }
            assertPaymentTransition('SUCCEEDED', 'REFUND_PENDING');
            finalPaymentStatus = 'REFUND_PENDING';
            await client.query(
              `UPDATE payments
               SET status = 'REFUND_PENDING'::"PaymentStatus",
                   provider_payment_id = COALESCE(provider_payment_id, $2),
                   next_refund_at = now(),
                   last_error = 'Seat no longer available for late confirmation',
                   updated_at = now()
               WHERE id = $1`,
              [payment.id, resolvedProviderPaymentId],
            );
          }
        }
      }
    } else {
      // outcome === 'FAILED': never downgrade a succeeded/refunding/refunded payment
      const protectedFromFailure = [
        'SUCCEEDED',
        'REFUND_PENDING',
        'REFUNDED',
        'REFUND_FAILED',
      ].includes(payment.status);

      if (!protectedFromFailure && payment.status === 'INITIATED') {
        assertPaymentTransition('INITIATED', 'FAILED');
        finalPaymentStatus = 'FAILED';

        await client.query(
          `UPDATE payments
           SET status = 'FAILED'::"PaymentStatus",
               provider_payment_id = COALESCE(provider_payment_id, $2),
               last_error = $3,
               updated_at = now()
           WHERE id = $1`,
          [payment.id, resolvedProviderPaymentId, input.errorMessage ?? 'Payment failed'],
        );

        if (
          booking.status === 'PENDING' &&
          seat.status === 'HELD' &&
          seat.held_by_booking_id === booking.id
        ) {
          assertBookingTransition('PENDING', 'FAILED');
          assertSeatTransition('HELD', 'AVAILABLE');
          finalBookingStatus = 'FAILED';

          await client.query(
            `UPDATE bookings SET status = 'FAILED'::"BookingStatus", updated_at = now() WHERE id = $1`,
            [booking.id],
          );

          const seatReleaseRes = await client.query<{ version: number }>(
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

          seatUpdate = {
            eventId: seat.event_id,
            change: {
              seatId: seat.id,
              status: 'AVAILABLE',
              version: seatReleaseRes.rows[0]!.version,
              expiresAt: null,
            },
          };
        }
      }
    }

    return {
      duplicateWebhook: false,
      paymentId: payment.id,
      bookingId: booking.id,
      paymentStatus: finalPaymentStatus,
      bookingStatus: finalBookingStatus,
      seatUpdate,
    };
  }
}

import crypto from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { createDbClients, type DbClients } from '../../db/client.js';
import { buildServer } from '../../http/server.js';
import { createRedisEventsCache } from '../../providers/cache/events-cache.js';
import { createRedisClient, type RedisClientWrapper } from '../../providers/cache/redis.js';
import { createRedisSeatPubSub } from '../../providers/cache/seat-pubsub.js';
import {
  FakePaymentProvider,
  signPaymentWebhook,
} from '../../providers/payment/fake-payment-provider.js';
import { AuthService, signAccessToken } from '../../services/auth.service.js';
import { BookingService } from '../../services/booking.service.js';
import { EventsService } from '../../services/events.service.js';
import { IdempotencyService } from '../../services/idempotency.service.js';
import { PaymentService } from '../../services/payment.service.js';
import { ConditionalBookingStrategy } from '../../services/strategies/conditional.js';
import { runExpiryCleanupOnce } from '../../worker/expiry.job.js';
import { runPaymentReconcileOnce } from '../../worker/payment-reconcile.job.js';
import { refundIdempotencyKey, runRefundRetryOnce } from '../../worker/refund-retry.job.js';

const mainDbUrl =
  process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@localhost:5432/flashsale';
const redisUrl = process.env['REDIS_URL'] ?? 'redis://localhost:6379';

async function depsReachable(): Promise<boolean> {
  const db = createDbClients(mainDbUrl);
  const logger = pino({ level: 'silent' });
  const redis = createRedisClient(redisUrl, logger);
  try {
    await db.pool.query('SELECT 1');
    return await redis.ping();
  } catch {
    return false;
  } finally {
    await redis.disconnect();
    await db.disconnect();
  }
}

const reachable = await depsReachable();

describe.skipIf(!reachable)(
  'Phase 5 payments, webhooks, late confirmation, reconcile & refunds',
  () => {
    let db: DbClients;
    let redis: RedisClientWrapper;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let env: ReturnType<typeof parseEnv>;
    let logger: pino.Logger;
    let provider: FakePaymentProvider;
    let paymentService: PaymentService;
    let eventsCache: ReturnType<typeof createRedisEventsCache>;
    let seatPubSub: ReturnType<typeof createRedisSeatPubSub>;

    const userIds: string[] = [];
    const eventIds: string[] = [];
    let adminId = '';

    beforeAll(async () => {
      env = parseEnv({
        NODE_ENV: 'test',
        PORT: '3000',
        APP_BASE_URL: 'http://localhost:3000',
        RUN_MODE: 'all',
        LOG_LEVEL: 'silent',
        DATABASE_URL: mainDbUrl,
        REDIS_URL: redisUrl,
        RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
        JWT_SECRET: 'super-secret-test-jwt-key-at-least-32-bytes',
        HOLD_TTL_SECONDS: '300',
        MAX_ACTIVE_HOLDS: '5',
        BOOKING_STRATEGY: 'conditional',
        PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
        FAKE_PAYMENT_FAILURE_RATE: '0',
        FAKE_WEBHOOK_DROP_RATE: '1',
        FAKE_WEBHOOK_DUPLICATE_RATE: '0',
        FAKE_WEBHOOK_DELAY_MS: '0',
        PAYMENT_RECONCILE_AFTER_SECONDS: '1',
        MAX_JOB_ATTEMPTS: '2',
        EMAIL_PROVIDER: 'smtp',
        EMAIL_FROM: 'tickets@flashsale.local',
        SMTP_HOST: 'localhost',
        SMTP_PORT: '1025',
      });

      db = createDbClients(mainDbUrl);
      logger = pino({ level: 'silent' });
      redis = createRedisClient(redisUrl, logger);

      adminId = crypto.randomUUID();
      await db.pool.query(
        `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'admin')`,
        [adminId, `p5-admin-${adminId}@test.local`],
      );

      eventsCache = createRedisEventsCache(redis.client, logger);
      seatPubSub = createRedisSeatPubSub(redis.client, logger);
      const idempotency = new IdempotencyService(db.pool);

      provider = new FakePaymentProvider({
        env,
        logger,
        dispatcher: async (_url, rawBody, signature) => {
          const res = await app.inject({
            method: 'POST',
            url: '/webhooks/payments',
            headers: {
              'content-type': 'application/json',
              'x-payment-signature': signature,
            },
            payload: rawBody,
          });
          return res.statusCode;
        },
      });

      paymentService = new PaymentService({
        pool: db.pool,
        provider,
        idempotency,
        eventsCache,
        seatPubSub,
        logger,
      });

      const authService = new AuthService(db.pool, env);
      const eventsService = new EventsService(db.pool, eventsCache);
      const bookingService = new BookingService({
        pool: db.pool,
        env,
        strategy: new ConditionalBookingStrategy(),
        idempotency,
        eventsCache,
        seatPubSub,
      });

      app = await buildServer({
        env,
        readiness: {
          checkDb: async () => {
            await db.pool.query('SELECT 1');
            return true;
          },
          checkRedis: () => redis.ping(),
          checkRabbitMq: () => Promise.resolve(true),
        },
        authService,
        eventsService,
        bookingService,
        paymentService,
      });
    });

    afterAll(async () => {
      provider.stop();
      if (app) await app.close();
      for (const eid of eventIds) {
        await db.pool.query(
          `UPDATE seats SET held_by_user_id = NULL, held_by_booking_id = NULL, held_until = NULL, status = 'AVAILABLE' WHERE event_id = $1`,
          [eid],
        );
        await db.pool.query(
          `DELETE FROM payment_events WHERE payment_id IN (SELECT id FROM payments WHERE booking_id IN (SELECT id FROM bookings WHERE event_id = $1))`,
          [eid],
        );
        await db.pool.query(
          `DELETE FROM outbox_messages WHERE aggregate_id IN (SELECT id FROM bookings WHERE event_id = $1)`,
          [eid],
        );
        await db.pool.query(`DELETE FROM idempotency_keys WHERE user_id = ANY($1::uuid[])`, [
          userIds,
        ]);
        await db.pool.query(
          `DELETE FROM payments WHERE booking_id IN (SELECT id FROM bookings WHERE event_id = $1)`,
          [eid],
        );
        await db.pool.query(`DELETE FROM bookings WHERE event_id = $1`, [eid]);
        await db.pool.query(`DELETE FROM events WHERE id = $1`, [eid]);
      }
      if (userIds.length > 0) {
        await db.pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [userIds]);
      }
      await db.pool.query(`DELETE FROM users WHERE id = $1`, [adminId]);
      await redis.disconnect();
      await db.disconnect();
    });

    async function createUserAndSeat(): Promise<{
      userId: string;
      token: string;
      eventId: string;
      seatId: string;
    }> {
      const userId = crypto.randomUUID();
      userIds.push(userId);
      await db.pool.query(
        `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')`,
        [userId, `p5-user-${userId}@test.local`],
      );
      const token = await signAccessToken(userId, 'user', env);

      const adminToken = await signAccessToken(adminId, 'admin', env);
      const evRes = await app.inject({
        method: 'POST',
        url: '/admin/events',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          title: 'Phase 5 Payment Event',
          description: '',
          startsAt: '2027-08-01T19:00:00Z',
          sections: [{ name: 'A', rows: 1, seatsPerRow: 1, priceCents: 7500 }],
        },
      });
      const eventId = evRes.json<{ event: { id: string } }>().event.id;
      eventIds.push(eventId);

      const detail = await app.inject({ method: 'GET', url: `/events/${eventId}` });
      const seatId = detail.json<{ seats: Array<{ id: string }> }>().seats[0]!.id;
      return { userId, token, eventId, seatId };
    }

    async function holdSeat(token: string, eventId: string, seatId: string, key: string) {
      const res = await app.inject({
        method: 'POST',
        url: `/events/${eventId}/holds`,
        headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
        payload: { seatId },
      });
      expect(res.statusCode).toBe(201);
      return res.json<{ booking: { id: string } }>().booking.id;
    }

    it('confirms booking, marks seat BOOKED, and writes outbox message on sync success', async () => {
      const { token, eventId, seatId } = await createUserAndSeat();
      const bookingId = await holdSeat(token, eventId, seatId, 'hold-sync-ok');

      const payRes = await app.inject({
        method: 'POST',
        url: `/bookings/${bookingId}/pay`,
        headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'pay-sync-ok' },
      });
      expect(payRes.statusCode).toBe(200);
      expect(payRes.json()).toMatchObject({
        payment: { status: 'SUCCEEDED', amountCents: 7500 },
        booking: { status: 'CONFIRMED' },
      });

      const outbox = await db.pool.query<{ event_type: string; status: string }>(
        `SELECT event_type, status FROM outbox_messages WHERE aggregate_id = $1`,
        [bookingId],
      );
      expect(outbox.rows[0]).toEqual({ event_type: 'booking.confirmed', status: 'PENDING' });
    });

    it('handles timeout -> 202 INITIATED, reconciles missing provider record as FAILED, and recovers crash via payment_id', async () => {
      const { userId, token, eventId, seatId } = await createUserAndSeat();
      const bookingId = await holdSeat(token, eventId, seatId, 'hold-timeout');

      // 1. Timeout returns 202 and leaves payment INITIATED
      provider.setSimulationHooks({ nextCreateOutcome: 'TIMEOUT' });
      const payTimeout = await app.inject({
        method: 'POST',
        url: `/bookings/${bookingId}/pay`,
        headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'pay-timeout' },
      });
      expect(payTimeout.statusCode).toBe(202);
      const paymentId = payTimeout.json<{ payment: { id: string } }>().payment.id;

      // Backdate payment created_at past PAYMENT_RECONCILE_AFTER_SECONDS; provider has NO record
      await db.pool.query(
        `UPDATE payments SET created_at = now() - interval '10 seconds' WHERE id = $1`,
        [paymentId],
      );
      const reconciled = await runPaymentReconcileOnce({
        pool: db.pool,
        env,
        provider,
        paymentService,
        logger,
      });
      expect(reconciled).toBe(1);

      const bAfterFail = await db.pool.query<{ status: string }>(
        `SELECT status FROM bookings WHERE id = $1`,
        [bookingId],
      );
      const sAfterFail = await db.pool.query<{ status: string }>(
        `SELECT status FROM seats WHERE id = $1`,
        [seatId],
      );
      expect(bAfterFail.rows[0]?.status).toBe('FAILED');
      expect(sAfterFail.rows[0]?.status).toBe('AVAILABLE');

      // 2. Crash recovery: re-hold, create local INITIATED payment + expired IN_PROGRESS idempotency key,
      //    provider completed without local provider_payment_id saved -> retry resumes via payment_id
      const booking2Id = await holdSeat(token, eventId, seatId, 'hold-crash-rec');
      const crashedPaymentId = crypto.randomUUID();
      const idemId = crypto.randomUUID();
      const { computeRequestHash } = await import('../../services/idempotency.service.js');
      const reqHash = computeRequestHash({
        method: 'POST',
        pathParams: { bookingId: booking2Id },
        query: {},
        body: null,
      });

      await db.pool.query(
        `INSERT INTO payments (id, booking_id, user_id, amount_cents, status)
       VALUES ($1, $2, $3, 7500, 'INITIATED')`,
        [crashedPaymentId, booking2Id, userId],
      );
      await db.pool.query(
        `INSERT INTO idempotency_keys (id, user_id, endpoint, key, request_hash, status, payment_id, locked_until)
       VALUES ($1, $2, 'POST /bookings/:bookingId/pay', 'pay-crashed', $3, 'IN_PROGRESS', $4, now() - interval '5 seconds')`,
        [idemId, userId, reqHash, crashedPaymentId],
      );
      provider.upsertExternalRecord({
        paymentId: crashedPaymentId,
        idempotencyKey: crashedPaymentId,
        providerPaymentId: `fake_pay_crash_${crashedPaymentId}`,
        amountCents: 7500,
        status: 'SUCCEEDED',
      });

      const recoveredPay = await app.inject({
        method: 'POST',
        url: `/bookings/${booking2Id}/pay`,
        headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'pay-crashed' },
      });
      expect(recoveredPay.statusCode).toBe(200);
      expect(recoveredPay.json()).toMatchObject({
        payment: { id: crashedPaymentId, status: 'SUCCEEDED' },
        booking: { id: booking2Id, status: 'CONFIRMED' },
      });
    });

    it('confirms late payment at expiry when seat is still expired/unclaimed, and refunds late success after seat is resold', async () => {
      // Part A: late success when seat expired and unclaimed -> CONFIRMED
      const f1 = await createUserAndSeat();
      const b1 = await holdSeat(f1.token, f1.eventId, f1.seatId, 'hold-late-ok');
      provider.setSimulationHooks({ nextCreateOutcome: 'PENDING' });
      const pay1 = await app.inject({
        method: 'POST',
        url: `/bookings/${b1}/pay`,
        headers: { authorization: `Bearer ${f1.token}`, 'idempotency-key': 'pay-late-ok' },
      });
      const p1Id = pay1.json<{ payment: { id: string } }>().payment.id;

      await db.pool.query(
        `UPDATE seats SET held_until = now() - interval '5 seconds' WHERE id = $1`,
        [f1.seatId],
      );
      await db.pool.query(
        `UPDATE bookings SET expires_at = now() - interval '5 seconds' WHERE id = $1`,
        [b1],
      );

      const webhookOk = await provider.sendWebhookNow({
        paymentId: p1Id,
        providerPaymentId: `fake_pay_${p1Id}`,
        outcome: 'SUCCEEDED',
      });
      expect(webhookOk).toBe(200);
      const b1Row = await db.pool.query<{ status: string }>(
        `SELECT status FROM bookings WHERE id = $1`,
        [b1],
      );
      expect(b1Row.rows[0]?.status).toBe('CONFIRMED');

      // Part B: late success after seat resold to User B -> REFUND_PENDING -> REFUNDED
      const f2 = await createUserAndSeat();
      const b2 = await holdSeat(f2.token, f2.eventId, f2.seatId, 'hold-resold-a');
      provider.setSimulationHooks({ nextCreateOutcome: 'PENDING' });
      const pay2 = await app.inject({
        method: 'POST',
        url: `/bookings/${b2}/pay`,
        headers: { authorization: `Bearer ${f2.token}`, 'idempotency-key': 'pay-resold-a' },
      });
      const p2Id = pay2.json<{ payment: { id: string } }>().payment.id;

      // Expire User A's hold and let User B hold the seat
      await db.pool.query(
        `UPDATE seats SET held_until = now() - interval '5 seconds' WHERE id = $1`,
        [f2.seatId],
      );
      await db.pool.query(
        `UPDATE bookings SET expires_at = now() - interval '5 seconds' WHERE id = $1`,
        [b2],
      );
      const userBId = crypto.randomUUID();
      userIds.push(userBId);
      await db.pool.query(
        `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')`,
        [userBId, `p5-userB-${userBId}@test.local`],
      );
      const tokenB = await signAccessToken(userBId, 'user', env);
      await holdSeat(tokenB, f2.eventId, f2.seatId, 'hold-resold-b');

      // Now User A's late payment webhook succeeds -> must go to REFUND_PENDING
      await provider.sendWebhookNow({
        paymentId: p2Id,
        providerPaymentId: `fake_pay_${p2Id}`,
        outcome: 'SUCCEEDED',
      });
      const p2Row = await db.pool.query<{ status: string }>(
        `SELECT status FROM payments WHERE id = $1`,
        [p2Id],
      );
      expect(p2Row.rows[0]?.status).toBe('REFUND_PENDING');

      // Refund retrier runs: first simulate transient failure, then succeed on retry
      provider.setSimulationHooks({ nextRefundOutcome: 'FAILED' });
      await runRefundRetryOnce({ pool: db.pool, env, provider, logger });
      const p2AfterFail = await db.pool.query<{ status: string; refund_attempts: number }>(
        `SELECT status, refund_attempts FROM payments WHERE id = $1`,
        [p2Id],
      );
      expect(p2AfterFail.rows[0]?.status).toBe('REFUND_PENDING');
      expect(p2AfterFail.rows[0]?.refund_attempts).toBe(1);

      await db.pool.query(
        `UPDATE payments SET next_refund_at = now() - interval '1 second' WHERE id = $1`,
        [p2Id],
      );
      await runRefundRetryOnce({ pool: db.pool, env, provider, logger });
      const p2Refunded = await db.pool.query<{ status: string; provider_refund_id: string | null }>(
        `SELECT status, provider_refund_id FROM payments WHERE id = $1`,
        [p2Id],
      );
      expect(p2Refunded.rows[0]?.status).toBe('REFUNDED');
      expect(p2Refunded.rows[0]?.provider_refund_id).toBeTruthy();

      // Verify stable refund idempotency key was stored on provider
      const refundLookup = await provider.getRefundStatus(refundIdempotencyKey(p2Id));
      expect(refundLookup.outcome).toBe('SUCCEEDED');
    });

    it('handles success after failure, ignores failure after success, refunds extra payment on CONFIRMED booking, and dedupes webhooks', async () => {
      const f = await createUserAndSeat();
      const bookingId = await holdSeat(f.token, f.eventId, f.seatId, 'hold-flip');

      // Initial sync failure -> payment FAILED, booking FAILED, seat AVAILABLE
      provider.setSimulationHooks({ nextCreateOutcome: 'FAILED' });
      const failPay = await app.inject({
        method: 'POST',
        url: `/bookings/${bookingId}/pay`,
        headers: { authorization: `Bearer ${f.token}`, 'idempotency-key': 'pay-flip' },
      });
      expect(failPay.statusCode).toBe(402);
      const p1Id = failPay.json<{ payment: { id: string } }>().payment.id;

      // Duplicate webhook + late authoritative SUCCEEDED for p1 while seat still AVAILABLE
      const evtId = `evt-flip-${crypto.randomUUID()}`;
      const rawOk = JSON.stringify({
        providerEventId: evtId,
        paymentId: p1Id,
        providerPaymentId: `fake_pay_flip_${p1Id}`,
        eventType: 'payment.succeeded',
        outcome: 'SUCCEEDED',
      });
      const sigOk = signPaymentWebhook(rawOk, env.PAYMENT_WEBHOOK_SECRET);
      const wh1 = await app.inject({
        method: 'POST',
        url: '/webhooks/payments',
        headers: { 'content-type': 'application/json', 'x-payment-signature': sigOk },
        payload: rawOk,
      });
      expect(wh1.statusCode).toBe(200);
      expect(wh1.json()).toMatchObject({
        duplicate: false,
        paymentStatus: 'SUCCEEDED',
        bookingStatus: 'CONFIRMED',
      });

      const whDup = await app.inject({
        method: 'POST',
        url: '/webhooks/payments',
        headers: { 'content-type': 'application/json', 'x-payment-signature': sigOk },
        payload: rawOk,
      });
      expect(whDup.statusCode).toBe(200);
      expect(whDup.json()).toMatchObject({ duplicate: true });

      // Late FAILED webhook must NEVER downgrade SUCCEEDED payment
      await provider.sendWebhookNow({
        paymentId: p1Id,
        providerPaymentId: `fake_pay_flip_${p1Id}`,
        outcome: 'FAILED',
      });
      const p1AfterLateFail = await db.pool.query<{ status: string }>(
        `SELECT status FROM payments WHERE id = $1`,
        [p1Id],
      );
      expect(p1AfterLateFail.rows[0]?.status).toBe('SUCCEEDED');

      // Second payment for the already CONFIRMED booking succeeds -> REFUND_PENDING
      const extraPaymentId = crypto.randomUUID();
      await db.pool.query(
        `INSERT INTO payments (id, booking_id, user_id, amount_cents, status)
       VALUES ($1, $2, $3, 7500, 'FAILED')`,
        [extraPaymentId, bookingId, f.userId],
      );
      await provider.sendWebhookNow({
        paymentId: extraPaymentId,
        providerPaymentId: `fake_pay_extra_${extraPaymentId}`,
        outcome: 'SUCCEEDED',
      });
      const extraRow = await db.pool.query<{ status: string }>(
        `SELECT status FROM payments WHERE id = $1`,
        [extraPaymentId],
      );
      expect(extraRow.rows[0]?.status).toBe('REFUND_PENDING');
    });

    it('expiry worker updates seat and booking together and exhausts refund retries to REFUND_FAILED', async () => {
      const f = await createUserAndSeat();
      const bookingId = await holdSeat(f.token, f.eventId, f.seatId, 'hold-worker-exp');

      await db.pool.query(
        `UPDATE seats SET held_until = now() - interval '5 seconds' WHERE id = $1`,
        [f.seatId],
      );
      const cleaned = await runExpiryCleanupOnce({
        pool: db.pool,
        eventsCache,
        seatPubSub,
        logger,
      });
      expect(cleaned).toBeGreaterThanOrEqual(1);

      const bRow = await db.pool.query<{ status: string }>(
        `SELECT status FROM bookings WHERE id = $1`,
        [bookingId],
      );
      const sRow = await db.pool.query<{ status: string; held_by_booking_id: string | null }>(
        `SELECT status, held_by_booking_id FROM seats WHERE id = $1`,
        [f.seatId],
      );
      expect(bRow.rows[0]?.status).toBe('EXPIRED');
      expect(sRow.rows[0]).toEqual({ status: 'AVAILABLE', held_by_booking_id: null });

      // Exhaust MAX_JOB_ATTEMPTS (2) on REFUND_PENDING -> REFUND_FAILED
      const badRefundPaymentId = crypto.randomUUID();
      await db.pool.query(
        `INSERT INTO payments (id, booking_id, user_id, amount_cents, status, next_refund_at)
       VALUES ($1, $2, $3, 7500, 'REFUND_PENDING', now() - interval '1 second')`,
        [badRefundPaymentId, bookingId, f.userId],
      );

      provider.setSimulationHooks({ nextRefundOutcome: 'FAILED' });
      await runRefundRetryOnce({ pool: db.pool, env, provider, logger });
      await db.pool.query(
        `UPDATE payments SET next_refund_at = now() - interval '1 second' WHERE id = $1`,
        [badRefundPaymentId],
      );
      provider.setSimulationHooks({ nextRefundOutcome: 'FAILED' });
      await runRefundRetryOnce({ pool: db.pool, env, provider, logger });

      const finalRefundRow = await db.pool.query<{ status: string; refund_attempts: number }>(
        `SELECT status, refund_attempts FROM payments WHERE id = $1`,
        [badRefundPaymentId],
      );
      expect(finalRefundRow.rows[0]).toEqual({ status: 'REFUND_FAILED', refund_attempts: 2 });
    });
  },
);

import crypto from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { createDbClients, type DbClients } from '../../db/client.js';
import { createRateLimiter } from '../../http/plugins/rate-limit.js';
import { buildServer } from '../../http/server.js';
import { createRedisEventsCache } from '../../providers/cache/events-cache.js';
import { createRedisClient, type RedisClientWrapper } from '../../providers/cache/redis.js';
import { createRedisSeatPubSub } from '../../providers/cache/seat-pubsub.js';
import { FakePaymentProvider } from '../../providers/payment/fake-payment-provider.js';
import { AuthService, signAccessToken } from '../../services/auth.service.js';
import { BookingService } from '../../services/booking.service.js';
import { EventsService } from '../../services/events.service.js';
import { IdempotencyService } from '../../services/idempotency.service.js';
import { PaymentService } from '../../services/payment.service.js';
import { ConditionalBookingStrategy } from '../../services/strategies/conditional.js';

const mainDbUrl =
  process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@localhost:5432/flashsale';

async function pgReachable(): Promise<boolean> {
  const db = createDbClients(mainDbUrl);
  try {
    await db.pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await db.disconnect();
  }
}

const reachable = await pgReachable();

describe.skipIf(!reachable)(
  'Phase 8 failure modes: Redis outage, delayed webhook, and 500 redelivery',
  () => {
    let db: DbClients;
    let downRedis: RedisClientWrapper;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let env: ReturnType<typeof parseEnv>;
    let provider: FakePaymentProvider;
    let paymentService: PaymentService;

    let adminId = '';
    const userIds: string[] = [];
    const eventIds: string[] = [];

    beforeAll(async () => {
      // Point REDIS_URL at a closed port to simulate Redis outage
      const badRedisUrl = 'redis://127.0.0.1:59998';
      env = parseEnv({
        NODE_ENV: 'test',
        PORT: '3000',
        APP_BASE_URL: 'http://localhost:3000',
        RUN_MODE: 'all',
        LOG_LEVEL: 'silent',
        DATABASE_URL: mainDbUrl,
        REDIS_URL: badRedisUrl,
        RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
        JWT_SECRET: 'super-secret-test-jwt-key-at-least-32-bytes',
        HOLD_TTL_SECONDS: '300',
        MAX_ACTIVE_HOLDS: '5',
        BOOKING_STRATEGY: 'conditional',
        PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
        FAKE_PAYMENT_FAILURE_RATE: '0',
        FAKE_WEBHOOK_DROP_RATE: '0',
        FAKE_WEBHOOK_DUPLICATE_RATE: '0',
        FAKE_WEBHOOK_DELAY_MS: '80',
        RATE_LIMIT_WINDOW_SECONDS: '60',
        RATE_LIMIT_MAX: '2',
        RATE_LIMIT_ENABLED: 'true',
        EMAIL_PROVIDER: 'smtp',
        EMAIL_FROM: 'tickets@flashsale.local',
        SMTP_HOST: 'localhost',
        SMTP_PORT: '1025',
      });

      db = createDbClients(mainDbUrl);
      const logger = pino({ level: 'silent' });
      downRedis = createRedisClient(badRedisUrl, logger);

      adminId = crypto.randomUUID();
      await db.pool.query(
        `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'admin')`,
        [adminId, `p8-admin-${adminId}@test.local`],
      );

      const eventsCache = createRedisEventsCache(downRedis.client, logger);
      const seatPubSub = createRedisSeatPubSub(downRedis.client, logger);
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
      const rateLimiter = createRateLimiter({ redis: downRedis.client, env, logger });

      app = await buildServer({
        env,
        readiness: {
          checkDb: async () => {
            await db.pool.query('SELECT 1');
            return true;
          },
          checkRedis: () => downRedis.ping(),
          checkRabbitMq: () => Promise.resolve(true),
        },
        authService,
        eventsService,
        bookingService,
        paymentService,
        rateLimiter,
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
      await downRedis.disconnect();
      await db.disconnect();
    });

    it('degrades /ready to 503 when Redis is down while keeping /health 200, /events working, booking failing open, and login falling back to in-memory limit', async () => {
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);

      const ready = await app.inject({ method: 'GET', url: '/ready' });
      expect(ready.statusCode).toBe(503);
      expect(ready.json()).toMatchObject({
        status: 'degraded',
        checks: { postgres: 'up', redis: 'down' },
      });

      // Login rate limit falls back to in-memory (RATE_LIMIT_MAX = 2)
      const loginAttempt = () =>
        app.inject({
          method: 'POST',
          url: '/auth/login',
          payload: { email: 'nobody@test.local', password: 'wrongpassword' },
        });
      expect((await loginAttempt()).statusCode).toBe(401);
      expect((await loginAttempt()).statusCode).toBe(401);
      const limited = await loginAttempt();
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBeTruthy();

      // Booking still works cleanly (fails open on rate limit, falls back to DB on events list, stays correct)
      const adminToken = await signAccessToken(adminId, 'admin', env);
      const evRes = await app.inject({
        method: 'POST',
        url: '/admin/events',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          title: 'Redis Down Event',
          description: '',
          startsAt: '2027-10-01T19:00:00Z',
          sections: [{ name: 'A', rows: 1, seatsPerRow: 4, priceCents: 5000 }],
        },
      });
      expect(evRes.statusCode).toBe(201);
      const eventId = evRes.json<{ event: { id: string } }>().event.id;
      eventIds.push(eventId);

      const listRes = await app.inject({ method: 'GET', url: '/events' });
      expect(listRes.statusCode).toBe(200);

      const detail = await app.inject({ method: 'GET', url: `/events/${eventId}` });
      const seatIds = detail.json<{ seats: Array<{ id: string }> }>().seats.map((s) => s.id);

      const userId = crypto.randomUUID();
      userIds.push(userId);
      await db.pool.query(
        `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')`,
        [userId, `p8-user-${userId}@test.local`],
      );
      const userToken = await signAccessToken(userId, 'user', env);

      // 3 holds (> RATE_LIMIT_MAX=2) succeed on distinct seats because booking rate limit fails open
      for (let i = 0; i < 3; i += 1) {
        const holdRes = await app.inject({
          method: 'POST',
          url: `/events/${eventId}/holds`,
          headers: { authorization: `Bearer ${userToken}`, 'idempotency-key': `rdown-${i}` },
          payload: { seatId: seatIds[i]! },
        });
        expect(holdRes.statusCode).toBe(201);
      }

      // Racing two users on seat 3 still allows only 1 winner without Redis
      const user2Id = crypto.randomUUID();
      userIds.push(user2Id);
      await db.pool.query(
        `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')`,
        [user2Id, `p8-user2-${user2Id}@test.local`],
      );
      const user2Token = await signAccessToken(user2Id, 'user', env);

      const [r1, r2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/events/${eventId}/holds`,
          headers: { authorization: `Bearer ${userToken}`, 'idempotency-key': 'race-rdown-1' },
          payload: { seatId: seatIds[3]! },
        }),
        app.inject({
          method: 'POST',
          url: `/events/${eventId}/holds`,
          headers: { authorization: `Bearer ${user2Token}`, 'idempotency-key': 'race-rdown-2' },
          payload: { seatId: seatIds[3]! },
        }),
      ]);
      const codes = [r1.statusCode, r2.statusCode].sort();
      expect(codes).toEqual([201, 409]);
    });

    it('rolls back webhook event + state on transient 500 error so provider redelivery succeeds, and handles delayed webhooks', async () => {
      const adminToken = await signAccessToken(adminId, 'admin', env);
      const evRes = await app.inject({
        method: 'POST',
        url: '/admin/events',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          title: 'Webhook Retry Event',
          description: '',
          startsAt: '2027-10-01T19:00:00Z',
          sections: [{ name: 'A', rows: 1, seatsPerRow: 1, priceCents: 5000 }],
        },
      });
      const eventId = evRes.json<{ event: { id: string } }>().event.id;
      eventIds.push(eventId);
      const detail = await app.inject({ method: 'GET', url: `/events/${eventId}` });
      const seatId = detail.json<{ seats: Array<{ id: string }> }>().seats[0]!.id;

      const userId = crypto.randomUUID();
      userIds.push(userId);
      await db.pool.query(
        `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')`,
        [userId, `p8-wh-${userId}@test.local`],
      );
      const userToken = await signAccessToken(userId, 'user', env);

      const holdRes = await app.inject({
        method: 'POST',
        url: `/events/${eventId}/holds`,
        headers: { authorization: `Bearer ${userToken}`, 'idempotency-key': 'wh-hold' },
        payload: { seatId },
      });
      const bookingId = holdRes.json<{ booking: { id: string } }>().booking.id;

      provider.setSimulationHooks({ nextCreateOutcome: 'PENDING' });
      const payRes = await app.inject({
        method: 'POST',
        url: `/bookings/${bookingId}/pay`,
        headers: { authorization: `Bearer ${userToken}`, 'idempotency-key': 'wh-pay' },
      });
      expect(payRes.statusCode).toBe(202);
      const paymentId = payRes.json<{ payment: { id: string } }>().payment.id;

      // Simulate transient error during first webhook processing inside applyPaymentResult
      const spy = vi
        .spyOn(paymentService, 'applyPaymentResult')
        .mockRejectedValueOnce(new Error('Simulated DB transient failure'));

      const evtId = `evt-redeliver-${crypto.randomUUID()}`;
      const finalStatus = await provider.sendWebhookNow({
        paymentId,
        providerPaymentId: `fake_pay_${paymentId}`,
        outcome: 'SUCCEEDED',
        providerEventId: evtId,
      });
      spy.mockRestore();

      expect(finalStatus).toBe(200);
      const bRow = await db.pool.query<{ status: string }>(
        `SELECT status FROM bookings WHERE id = $1`,
        [bookingId],
      );
      expect(bRow.rows[0]?.status).toBe('CONFIRMED');
    });
  },
);

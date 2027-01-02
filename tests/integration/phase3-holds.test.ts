import crypto from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { createDbClients, type DbClients } from '../../db/client.js';
import { buildServer } from '../../http/server.js';
import { createRedisEventsCache } from '../../providers/cache/events-cache.js';
import { createRedisClient, type RedisClientWrapper } from '../../providers/cache/redis.js';
import { createRedisSeatPubSub } from '../../providers/cache/seat-pubsub.js';
import { AuthService, hashPassword, signAccessToken } from '../../services/auth.service.js';
import { BookingService } from '../../services/booking.service.js';
import { EventsService } from '../../services/events.service.js';
import { IdempotencyService } from '../../services/idempotency.service.js';
import { ConditionalBookingStrategy } from '../../services/strategies/conditional.js';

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
  'Phase 3 holds, lazy expiry, hold limit & idempotency integration',
  () => {
    let db: DbClients;
    let redis: RedisClientWrapper;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let env: ReturnType<typeof parseEnv>;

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
        MAX_ACTIVE_HOLDS: '3',
        BOOKING_STRATEGY: 'conditional',
        PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
        EMAIL_PROVIDER: 'smtp',
        EMAIL_FROM: 'tickets@flashsale.local',
        SMTP_HOST: 'localhost',
        SMTP_PORT: '1025',
      });

      db = createDbClients(mainDbUrl);
      const logger = pino({ level: 'silent' });
      redis = createRedisClient(redisUrl, logger);

      adminId = crypto.randomUUID();
      const passHash = await hashPassword('TestPass123!');
      await db.pool.query(
        `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, $3, 'admin')`,
        [adminId, `p3-admin-${adminId}@test.local`, passHash],
      );

      const authService = new AuthService(db.pool, env);
      const eventsCache = createRedisEventsCache(redis.client, logger);
      const eventsService = new EventsService(db.pool, eventsCache);
      const seatPubSub = createRedisSeatPubSub(redis.client, logger);
      const idempotency = new IdempotencyService(db.pool);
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
      });
    });

    afterAll(async () => {
      if (app) await app.close();
      for (const eid of eventIds) {
        await db.pool.query(
          `UPDATE seats SET held_by_user_id = NULL, held_by_booking_id = NULL, held_until = NULL, status = 'AVAILABLE' WHERE event_id = $1`,
          [eid],
        );
        await db.pool.query(`DELETE FROM bookings WHERE event_id = $1`, [eid]);
        await db.pool.query(`DELETE FROM events WHERE id = $1`, [eid]);
      }
      if (userIds.length > 0) {
        await db.pool.query(`DELETE FROM idempotency_keys WHERE user_id = ANY($1::uuid[])`, [
          userIds,
        ]);
        await db.pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [userIds]);
      }
      await db.pool.query(`DELETE FROM users WHERE id = $1`, [adminId]);
      await redis.disconnect();
      await db.disconnect();
    });

    async function createTestUser(): Promise<{ id: string; token: string }> {
      const id = crypto.randomUUID();
      userIds.push(id);
      await db.pool.query(
        `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')`,
        [id, `p3-user-${id}@test.local`],
      );
      const token = await signAccessToken(id, 'user', env);
      return { id, token };
    }

    async function createTestEvent(seatsPerRow: number): Promise<{
      eventId: string;
      seatIds: string[];
    }> {
      const adminToken = await signAccessToken(adminId, 'admin', env);
      const res = await app.inject({
        method: 'POST',
        url: '/admin/events',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          title: 'Phase 3 Event',
          description: '',
          startsAt: '2027-07-01T19:00:00Z',
          sections: [{ name: 'A', rows: 1, seatsPerRow, priceCents: 5000 }],
        },
      });
      const eventId = res.json<{ event: { id: string } }>().event.id;
      eventIds.push(eventId);

      const detail = await app.inject({ method: 'GET', url: `/events/${eventId}` });
      const seatIds = detail.json<{ seats: Array<{ id: string }> }>().seats.map((s) => s.id);
      return { eventId, seatIds };
    }

    it('allows only 1 winner when 20 users race for 1 seat', async () => {
      const { eventId, seatIds } = await createTestEvent(1);
      const seatId = seatIds[0]!;
      const users = await Promise.all(Array.from({ length: 20 }, () => createTestUser()));

      const results = await Promise.all(
        users.map((u, idx) =>
          app.inject({
            method: 'POST',
            url: `/events/${eventId}/holds`,
            headers: {
              authorization: `Bearer ${u.token}`,
              'idempotency-key': `race-${idx}`,
            },
            payload: { seatId },
          }),
        ),
      );

      const successes = results.filter((r) => r.statusCode === 201);
      const conflicts = results.filter((r) => r.statusCode === 409);
      expect(successes).toHaveLength(1);
      expect(conflicts).toHaveLength(19);
    });

    it('enforces MAX_ACTIVE_HOLDS under concurrency and caches business rejection on idempotency key', async () => {
      const { eventId, seatIds } = await createTestEvent(6);
      const user = await createTestUser();

      const results = await Promise.all(
        seatIds.map((seatId, idx) =>
          app.inject({
            method: 'POST',
            url: `/events/${eventId}/holds`,
            headers: {
              authorization: `Bearer ${user.token}`,
              'idempotency-key': `limit-${idx}`,
            },
            payload: { seatId },
          }),
        ),
      );

      const created = results.filter((r) => r.statusCode === 201);
      const rejected = results.filter((r) => r.statusCode === 409);
      expect(created).toHaveLength(3);
      expect(rejected).toHaveLength(3);

      // Retry one rejected idempotency key -> returns exact stored 409 rejection
      const rejectedIdx = results.findIndex((r) => r.statusCode === 409);
      const retryRejected = await app.inject({
        method: 'POST',
        url: `/events/${eventId}/holds`,
        headers: {
          authorization: `Bearer ${user.token}`,
          'idempotency-key': `limit-${rejectedIdx}`,
        },
        payload: { seatId: seatIds[rejectedIdx]! },
      });
      expect(retryRejected.statusCode).toBe(409);
      expect(retryRejected.json()).toMatchObject({
        error: { code: 'MAX_ACTIVE_HOLDS_EXCEEDED' },
      });
    });

    it('replays double click, rejects mismatched body/path, and returns 409 Retry-After if in progress', async () => {
      const { eventId, seatIds } = await createTestEvent(2);
      const user = await createTestUser();

      const first = await app.inject({
        method: 'POST',
        url: `/events/${eventId}/holds`,
        headers: { authorization: `Bearer ${user.token}`, 'idempotency-key': 'double-click-1' },
        payload: { seatId: seatIds[0]! },
      });
      expect(first.statusCode).toBe(201);

      const replay = await app.inject({
        method: 'POST',
        url: `/events/${eventId}/holds`,
        headers: { authorization: `Bearer ${user.token}`, 'idempotency-key': 'double-click-1' },
        payload: { seatId: seatIds[0]! },
      });
      expect(replay.statusCode).toBe(201);
      expect(replay.json()).toEqual(first.json());

      const mismatchBody = await app.inject({
        method: 'POST',
        url: `/events/${eventId}/holds`,
        headers: { authorization: `Bearer ${user.token}`, 'idempotency-key': 'double-click-1' },
        payload: { seatId: seatIds[1]! },
      });
      expect(mismatchBody.statusCode).toBe(422);

      // Simulate an active IN_PROGRESS key directly in DB
      const inProgKey = 'in-progress-key';
      const inProgHash = (await import('../../services/idempotency.service.js')).computeRequestHash(
        {
          method: 'POST',
          pathParams: { eventId },
          query: {},
          body: { seatId: seatIds[1]! },
        },
      );
      await db.pool.query(
        `INSERT INTO idempotency_keys (id, user_id, endpoint, key, request_hash, status, locked_until)
       VALUES ($1, $2, 'POST /events/:eventId/holds', $3, $4, 'IN_PROGRESS', now() + interval '20 seconds')`,
        [crypto.randomUUID(), user.id, inProgKey, inProgHash],
      );

      const inProgressRes = await app.inject({
        method: 'POST',
        url: `/events/${eventId}/holds`,
        headers: { authorization: `Bearer ${user.token}`, 'idempotency-key': inProgKey },
        payload: { seatId: seatIds[1]! },
      });
      expect(inProgressRes.statusCode).toBe(409);
      expect(inProgressRes.headers['retry-after']).toBeTruthy();
    });

    it('reclaims an expired hold atomically with worker stopped (lazy expiry) and isolates bookings per user', async () => {
      const { eventId, seatIds } = await createTestEvent(1);
      const seatId = seatIds[0]!;
      const userA = await createTestUser();
      const userB = await createTestUser();

      const holdA = await app.inject({
        method: 'POST',
        url: `/events/${eventId}/holds`,
        headers: { authorization: `Bearer ${userA.token}`, 'idempotency-key': 'lazy-a' },
        payload: { seatId },
      });
      expect(holdA.statusCode).toBe(201);
      const bookingAId = holdA.json<{ booking: { id: string } }>().booking.id;

      // User B cannot see User A's booking
      const spyB = await app.inject({
        method: 'GET',
        url: `/bookings/${bookingAId}`,
        headers: { authorization: `Bearer ${userB.token}` },
      });
      expect(spyB.statusCode).toBe(404);

      // Expire User A's hold in DB time without running any worker
      await db.pool.query(
        `UPDATE seats SET held_until = now() - interval '5 seconds' WHERE id = $1`,
        [seatId],
      );
      await db.pool.query(
        `UPDATE bookings SET expires_at = now() - interval '5 seconds' WHERE id = $1`,
        [bookingAId],
      );

      const holdB = await app.inject({
        method: 'POST',
        url: `/events/${eventId}/holds`,
        headers: { authorization: `Bearer ${userB.token}`, 'idempotency-key': 'lazy-b' },
        payload: { seatId },
      });
      expect(holdB.statusCode).toBe(201);
      const bookingBId = holdB.json<{ booking: { id: string } }>().booking.id;

      const bookingARow = await db.pool.query<{ status: string }>(
        `SELECT status FROM bookings WHERE id = $1`,
        [bookingAId],
      );
      expect(bookingARow.rows[0]?.status).toBe('EXPIRED');

      const seatRow = await db.pool.query<{ held_by_booking_id: string; version: number }>(
        `SELECT held_by_booking_id, version FROM seats WHERE id = $1`,
        [seatId],
      );
      expect(seatRow.rows[0]?.held_by_booking_id).toBe(bookingBId);
      expect(seatRow.rows[0]?.version).toBe(3);
    });
  },
);

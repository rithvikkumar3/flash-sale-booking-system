import crypto from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { createDbClients, validateDatabaseSafety, type DbClients } from '../../db/client.js';
import { createRedisEventsCache } from '../../providers/cache/events-cache.js';
import { createRedisClient, type RedisClientWrapper } from '../../providers/cache/redis.js';
import { createRedisSeatPubSub } from '../../providers/cache/seat-pubsub.js';
import { BookingService } from '../../services/booking.service.js';
import { IdempotencyService } from '../../services/idempotency.service.js';
import { createBookingStrategy } from '../../services/strategies/index.js';
import type { BookingStrategyName } from '../../services/strategies/types.js';

const experimentDbUrl =
  process.env['EXPERIMENT_DATABASE_URL'] ??
  'postgresql://postgres:postgres@localhost:5432/flashsale_experiment';
const redisUrl = process.env['REDIS_URL'] ?? 'redis://localhost:6379';

async function experimentEnvReady(): Promise<boolean> {
  const db = createDbClients(experimentDbUrl);
  const logger = pino({ level: 'silent' });
  const redis = createRedisClient(redisUrl, logger);
  try {
    await db.pool.query('SELECT 1');
    const marker = await db.pool.query<{ exists: boolean }>(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'experiment_markers'
      ) AS "exists"`,
    );
    if (!marker.rows[0]?.exists) return false;
    return await redis.ping();
  } catch {
    return false;
  } finally {
    await redis.disconnect();
    await db.disconnect();
  }
}

const ready = await experimentEnvReady();

describe.skipIf(!ready)(
  'Phase 4 locking strategies concurrency tests (experiment DB without partial unique index)',
  () => {
    let db: DbClients;
    let redis: RedisClientWrapper;
    let logger: pino.Logger;
    const createdEventIds: string[] = [];
    const createdUserIds: string[] = [];

    beforeAll(() => {
      db = createDbClients(experimentDbUrl);
      logger = pino({ level: 'silent' });
      redis = createRedisClient(redisUrl, logger);
    });

    afterAll(async () => {
      for (const eid of createdEventIds) {
        await db.pool.query(
          `UPDATE seats SET held_by_user_id = NULL, held_by_booking_id = NULL, held_until = NULL, status = 'AVAILABLE' WHERE event_id = $1`,
          [eid],
        );
        await db.pool.query(`DELETE FROM bookings WHERE event_id = $1`, [eid]);
        await db.pool.query(`DELETE FROM events WHERE id = $1`, [eid]);
      }
      if (createdUserIds.length > 0) {
        await db.pool.query(`DELETE FROM idempotency_keys WHERE user_id = ANY($1::uuid[])`, [
          createdUserIds,
        ]);
        await db.pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
      }
      await redis.disconnect();
      await db.disconnect();
    });

    function buildEnvForStrategy(strategy: BookingStrategyName) {
      return parseEnv({
        NODE_ENV: 'test',
        PORT: '3000',
        APP_BASE_URL: 'http://localhost:3000',
        RUN_MODE: 'all',
        LOG_LEVEL: 'silent',
        DATABASE_URL: experimentDbUrl,
        EXPERIMENT_DATABASE_URL: experimentDbUrl,
        REDIS_URL: redisUrl,
        RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
        JWT_SECRET: 'super-secret-test-jwt-key-at-least-32-bytes',
        HOLD_TTL_SECONDS: '300',
        MAX_ACTIVE_HOLDS: '5',
        BOOKING_STRATEGY: strategy,
        NAIVE_DELAY_MS: '30',
        RATE_LIMIT_ENABLED: 'false',
        PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
        EMAIL_PROVIDER: 'smtp',
        EMAIL_FROM: 'tickets@flashsale.local',
        SMTP_HOST: 'localhost',
        SMTP_PORT: '1025',
      });
    }

    async function setupRaceFixture(userCount: number): Promise<{
      eventId: string;
      seatId: string;
      userIds: string[];
    }> {
      const adminId = crypto.randomUUID();
      const eventId = crypto.randomUUID();
      const seatId = crypto.randomUUID();
      createdUserIds.push(adminId);
      createdEventIds.push(eventId);

      await db.pool.query(
        `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'admin')`,
        [adminId, `p4-admin-${adminId}@exp.local`],
      );
      await db.pool.query(
        `INSERT INTO events (id, title, description, starts_at, created_by)
         VALUES ($1, 'Phase 4 Strategy Race', '', now() + interval '1 day', $2)`,
        [eventId, adminId],
      );
      await db.pool.query(
        `INSERT INTO seats (id, event_id, section, row, number, price_cents)
         VALUES ($1, $2, 'MAIN', '1', 1, 5000)`,
        [seatId, eventId],
      );

      const userIds: string[] = [];
      for (let i = 0; i < userCount; i += 1) {
        const uid = crypto.randomUUID();
        userIds.push(uid);
        createdUserIds.push(uid);
        await db.pool.query(
          `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')`,
          [uid, `p4-user-${uid}@exp.local`],
        );
      }
      return { eventId, seatId, userIds };
    }

    async function runConcurrentRace(strategyName: BookingStrategyName, userCount: number) {
      const env = buildEnvForStrategy(strategyName);
      await validateDatabaseSafety(db.pool, env);

      const bookingService = new BookingService({
        pool: db.pool,
        env,
        strategy: createBookingStrategy(env),
        idempotency: new IdempotencyService(db.pool),
        eventsCache: createRedisEventsCache(redis.client, logger),
        seatPubSub: createRedisSeatPubSub(redis.client, logger),
      });

      const { eventId, seatId, userIds } = await setupRaceFixture(userCount);
      const settled = await Promise.allSettled(
        userIds.map((uid, idx) =>
          bookingService.holdSeat({
            userId: uid,
            eventId,
            seatId,
            idempotencyKey: `${strategyName}-${idx}`,
            requestHash: `hash-${strategyName}-${idx}`,
          }),
        ),
      );

      const activeBookings = await db.pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM bookings
         WHERE seat_id = $1 AND status IN ('PENDING', 'CONFIRMED')`,
        [seatId],
      );

      return {
        settled,
        activeBookingCount: activeBookings.rows[0]?.cnt ?? 0,
      };
    }

    it('proves naive strategy oversells when concurrent requests race on the same seat', async () => {
      const { settled, activeBookingCount } = await runConcurrentRace('naive', 10);
      const successes = settled.filter(
        (r) => r.status === 'fulfilled' && r.value.statusCode === 201,
      );
      expect(successes.length).toBeGreaterThan(1);
      expect(activeBookingCount).toBeGreaterThan(1);
    });

    it.each<BookingStrategyName>(['pessimistic', 'optimistic', 'conditional'])(
      'proves %s strategy never oversells even without uq_active_booking_per_seat',
      async (strategyName) => {
        const { settled, activeBookingCount } = await runConcurrentRace(strategyName, 20);
        const successes = settled.filter(
          (r) => r.status === 'fulfilled' && r.value.statusCode === 201,
        );
        expect(successes).toHaveLength(1);
        expect(activeBookingCount).toBe(1);
      },
    );
  },
);

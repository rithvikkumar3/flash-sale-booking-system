import crypto from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { createDbClients, type DbClients } from '../../db/client.js';
import { buildServer } from '../../http/server.js';
import { createRedisEventsCache } from '../../providers/cache/events-cache.js';
import { createRedisClient, type RedisClientWrapper } from '../../providers/cache/redis.js';
import { createRedisSeatPubSub, createSeatStreamHub } from '../../providers/cache/seat-pubsub.js';
import { AuthService, signAccessToken } from '../../services/auth.service.js';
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

describe.skipIf(!reachable)('Phase 7 SSE live seat updates integration', () => {
  let db: DbClients;
  let redis: RedisClientWrapper;
  let seatStreamHub: ReturnType<typeof createSeatStreamHub>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let env: ReturnType<typeof parseEnv>;
  let baseUrl = '';
  let adminId = '';
  const userIds: string[] = [];
  const eventIds: string[] = [];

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
      PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
      EMAIL_PROVIDER: 'smtp',
      EMAIL_FROM: 'tickets@flashsale.local',
      SMTP_HOST: 'localhost',
      SMTP_PORT: '1025',
    });

    db = createDbClients(mainDbUrl);
    const logger = pino({ level: 'silent' });
    redis = createRedisClient(redisUrl, logger);
    seatStreamHub = createSeatStreamHub(redis.client, logger);

    adminId = crypto.randomUUID();
    await db.pool.query(
      `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'admin')`,
      [adminId, `p7-admin-${adminId}@test.local`],
    );

    const eventsCache = createRedisEventsCache(redis.client, logger);
    const seatPubSub = createRedisSeatPubSub(redis.client, logger);
    const idempotency = new IdempotencyService(db.pool);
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
      seatStreamHub,
    });

    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    if (app) await app.close();
    await seatStreamHub.close();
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

  it('streams initial snapshot and live seat change event when a seat is held', async () => {
    const adminToken = await signAccessToken(adminId, 'admin', env);
    const createRes = await app.inject({
      method: 'POST',
      url: '/admin/events',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        title: 'Live SSE Show',
        description: '',
        startsAt: '2027-09-01T19:00:00Z',
        sections: [{ name: 'A', rows: 1, seatsPerRow: 2, priceCents: 5000 }],
      },
    });
    const eventId = createRes.json<{ event: { id: string } }>().event.id;
    eventIds.push(eventId);

    const detail = await app.inject({ method: 'GET', url: `/events/${eventId}` });
    const seatId = detail.json<{ seats: Array<{ id: string }> }>().seats[0]!.id;

    const controller = new AbortController();
    const streamRes = await fetch(`${baseUrl}/events/${eventId}/stream`, {
      signal: controller.signal,
    });
    expect(streamRes.status).toBe(200);

    const reader = streamRes.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const decoder = new TextDecoder();
    let buffer = '';

    // Wait for initial snapshot
    while (!buffer.includes('event: snapshot')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }

    // Hold seat as user -> should trigger Redis pub/sub -> live SSE event
    const userId = crypto.randomUUID();
    userIds.push(userId);
    await db.pool.query(
      `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')`,
      [userId, `p7-user-${userId}@test.local`],
    );
    const userToken = await signAccessToken(userId, 'user', env);

    const holdRes = await app.inject({
      method: 'POST',
      url: `/events/${eventId}/holds`,
      headers: { authorization: `Bearer ${userToken}`, 'idempotency-key': 'sse-hold-1' },
      payload: { seatId },
    });
    expect(holdRes.statusCode).toBe(201);

    while (!buffer.includes('event: seat')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();

    expect(buffer).toContain(`"seatId":"${seatId}"`);
    expect(buffer).toContain('"status":"HELD"');
    expect(buffer).toContain('"version":2');
  });
});

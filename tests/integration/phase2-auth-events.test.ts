import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pino from 'pino';
import { parseEnv } from '../../config/env.js';
import { createDbClients, type DbClients } from '../../db/client.js';
import { buildServer } from '../../http/server.js';
import { createRedisEventsCache } from '../../providers/cache/events-cache.js';
import { createRedisClient, type RedisClientWrapper } from '../../providers/cache/redis.js';
import { AuthService, hashPassword } from '../../services/auth.service.js';
import { EventsService } from '../../services/events.service.js';

const mainDbUrl =
  process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@localhost:5432/flashsale';
const redisUrl = process.env['REDIS_URL'] ?? 'redis://localhost:6379';

async function depsReachable(): Promise<boolean> {
  const db = createDbClients(mainDbUrl);
  const logger = pino({ level: 'silent' });
  const redis = createRedisClient(redisUrl, logger);
  try {
    await db.pool.query('SELECT 1');
    const pong = await redis.ping();
    return pong;
  } catch {
    return false;
  } finally {
    await redis.disconnect();
    await db.disconnect();
  }
}

const reachable = await depsReachable();

function extractCookie(setCookieHeader: string | string[] | undefined): string | undefined {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const line = list.find((c) => c.startsWith('refresh_token='));
  return line?.split(';')[0];
}

describe.skipIf(!reachable)('Phase 2 auth rotation & events integration', () => {
  let db: DbClients;
  let redis: RedisClientWrapper;
  let app: Awaited<ReturnType<typeof buildServer>>;

  const userEmail = `phase2-user-${crypto.randomUUID()}@test.local`;
  const adminEmail = `phase2-admin-${crypto.randomUUID()}@test.local`;
  const adminPassword = 'AdminPassword123!';
  const createdEventIds: string[] = [];

  beforeAll(async () => {
    const env = parseEnv({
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

    const adminHash = await hashPassword(adminPassword);
    await db.pool.query(
      `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, $3, 'admin')`,
      [crypto.randomUUID(), adminEmail, adminHash],
    );

    const authService = new AuthService(db.pool, env);
    const eventsCache = createRedisEventsCache(redis.client, logger);
    const eventsService = new EventsService(db.pool, eventsCache);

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
    });
  });

  afterAll(async () => {
    if (app) await app.close();
    for (const eid of createdEventIds) {
      await db.pool.query(`DELETE FROM events WHERE id = $1`, [eid]);
    }
    await db.pool.query(`DELETE FROM users WHERE email IN ($1, $2)`, [userEmail, adminEmail]);
    await redis.disconnect();
    await db.disconnect();
  });

  it('signs up, logs in, rotates refresh tokens, revokes family on reuse, and logs out', async () => {
    const signup = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: userEmail, password: 'UserPassword123!' },
    });
    expect(signup.statusCode).toBe(201);
    const cookie1 = extractCookie(signup.headers['set-cookie']);
    expect(cookie1).toBeTruthy();

    // Rotate once -> cookie2
    const refresh1 = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      headers: { cookie: cookie1! },
    });
    expect(refresh1.statusCode).toBe(200);
    const cookie2 = extractCookie(refresh1.headers['set-cookie']);
    expect(cookie2).toBeTruthy();
    expect(cookie2).not.toBe(cookie1);

    // Reusing cookie1 must fail AND revoke cookie2's family
    const reuseAttempt = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      headers: { cookie: cookie1! },
    });
    expect(reuseAttempt.statusCode).toBe(401);

    const afterReuse = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      headers: { cookie: cookie2! },
    });
    expect(afterReuse.statusCode).toBe(401);

    // Fresh login + logout revokes new family
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: userEmail, password: 'UserPassword123!' },
    });
    expect(login.statusCode).toBe(200);
    const cookie3 = extractCookie(login.headers['set-cookie']);
    expect(cookie3).toBeTruthy();

    const logout = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { cookie: cookie3! },
    });
    expect(logout.statusCode).toBe(204);

    const afterLogout = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      headers: { cookie: cookie3! },
    });
    expect(afterLogout.statusCode).toBe(401);
  });

  it('creates events and seats as admin, enforces RBAC, and serves cached list + detail', async () => {
    const userLogin = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: userEmail, password: 'UserPassword123!' },
    });
    const userToken = userLogin.json<{ accessToken: string }>().accessToken;

    const adminLogin = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: adminEmail, password: adminPassword },
    });
    const adminToken = adminLogin.json<{ accessToken: string }>().accessToken;

    const createPayload = {
      title: 'Flash Concert',
      description: 'Front row seats',
      startsAt: '2027-06-01T19:00:00Z',
      sections: [
        { name: 'VIP', rows: 2, seatsPerRow: 3, priceCents: 15000 },
        { name: 'GA', rows: 2, seatsPerRow: 4, priceCents: 5000 },
      ],
    };

    const userAttempt = await app.inject({
      method: 'POST',
      url: '/admin/events',
      headers: { authorization: `Bearer ${userToken}` },
      payload: createPayload,
    });
    expect(userAttempt.statusCode).toBe(403);

    const adminCreate = await app.inject({
      method: 'POST',
      url: '/admin/events',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: createPayload,
    });
    expect(adminCreate.statusCode).toBe(201);
    const created = adminCreate.json<{ event: { id: string }; seatCount: number }>();
    expect(created.seatCount).toBe(14);
    createdEventIds.push(created.event.id);

    const listRes = await app.inject({ method: 'GET', url: '/events' });
    expect(listRes.statusCode).toBe(200);
    const found = listRes
      .json<{ events: Array<{ id: string; totalSeats: number; availableSeats: number }> }>()
      .events.find((e) => e.id === created.event.id);
    expect(found).toMatchObject({ totalSeats: 14, availableSeats: 14 });

    const detailRes = await app.inject({
      method: 'GET',
      url: `/events/${created.event.id}`,
    });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json<{ seats: unknown[]; serverTime: string }>();
    expect(detail.seats).toHaveLength(14);
    expect(detail.serverTime).toBeTruthy();
  });
});

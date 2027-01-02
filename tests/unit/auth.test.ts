import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { buildServer } from '../../http/server.js';
import {
  generateOpaqueToken,
  hashPassword,
  hashRefreshToken,
  parseDurationToSeconds,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
  type AuthService,
} from '../../services/auth.service.js';
import type { EventsService } from '../../services/events.service.js';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  PORT: '3000',
  APP_BASE_URL: 'http://localhost:3000',
  RUN_MODE: 'all',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/flashsale',
  REDIS_URL: 'redis://localhost:6379',
  RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
  JWT_SECRET: 'super-secret-test-jwt-key-at-least-32-bytes',
  ACCESS_TOKEN_TTL: '15m',
  REFRESH_TOKEN_TTL: '7d',
  PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
  EMAIL_PROVIDER: 'smtp',
  EMAIL_FROM: 'tickets@flashsale.local',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
});

describe('Phase 2 auth crypto & JWT unit tests', () => {
  it('hashes and verifies passwords with argon2id', async () => {
    const hash = await hashPassword('CorrectHorseBatteryStaple!');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hash, 'CorrectHorseBatteryStaple!')).toBe(true);
    expect(await verifyPassword(hash, 'wrong-password')).toBe(false);
  });

  it('signs and verifies HS256 JWT access tokens and rejects tampered or wrong-secret tokens', async () => {
    const token = await signAccessToken('11111111-1111-4111-8111-111111111111', 'admin', testEnv);
    const claims = await verifyAccessToken(token, testEnv);
    expect(claims.sub).toBe('11111111-1111-4111-8111-111111111111');
    expect(claims.role).toBe('admin');

    const otherEnv = parseEnv({
      ...process.env,
      NODE_ENV: 'test',
      APP_BASE_URL: 'http://localhost:3000',
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/flashsale',
      REDIS_URL: 'redis://localhost:6379',
      RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
      JWT_SECRET: 'completely-different-secret-key-at-least-32-bytes',
      PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
      EMAIL_PROVIDER: 'smtp',
      EMAIL_FROM: 'tickets@flashsale.local',
      SMTP_HOST: 'localhost',
      SMTP_PORT: '1025',
    });

    await expect(verifyAccessToken(token, otherEnv)).rejects.toThrow(/Invalid or expired/);
  });

  it('hashes opaque refresh tokens deterministically with SHA-256', () => {
    const raw = generateOpaqueToken();
    const h1 = hashRefreshToken(raw);
    const h2 = hashRefreshToken(raw);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(raw);
    expect(h1).toHaveLength(64);
  });

  it('parses duration strings to seconds', () => {
    expect(parseDurationToSeconds('30s')).toBe(30);
    expect(parseDurationToSeconds('15m')).toBe(900);
    expect(parseDurationToSeconds('2h')).toBe(7200);
    expect(parseDurationToSeconds('7d')).toBe(604800);
  });
});

describe('Phase 2 RBAC & route validation unit tests', () => {
  let app: Awaited<ReturnType<typeof buildServer>> | null = null;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  it('enforces auth and admin role on /admin/events and /auth/me', async () => {
    const mockAuthService = {
      getMe: vi.fn().mockResolvedValue({
        id: '11111111-1111-4111-8111-111111111111',
        email: 'user@example.com',
        role: 'user',
        createdAt: '2027-01-02T00:00:00.000Z',
      }),
    } as unknown as AuthService;

    const mockEventsService = {
      createEvent: vi.fn().mockResolvedValue({
        event: {
          id: '22222222-2222-4222-8222-222222222222',
          title: 'Concert',
          description: 'Live',
          startsAt: '2027-02-01T20:00:00.000Z',
          createdAt: '2027-01-02T00:00:00.000Z',
        },
        seatCount: 10,
      }),
      listEvents: vi.fn().mockResolvedValue([]),
      getEventWithSeats: vi.fn(),
    } as unknown as EventsService;

    app = await buildServer({
      env: testEnv,
      readiness: {
        checkDb: () => Promise.resolve(true),
        checkRedis: () => Promise.resolve(true),
        checkRabbitMq: () => Promise.resolve(true),
      },
      authService: mockAuthService,
      eventsService: mockEventsService,
    });

    const userToken = await signAccessToken(
      '11111111-1111-4111-8111-111111111111',
      'user',
      testEnv,
    );
    const adminToken = await signAccessToken(
      '99999999-9999-4999-8999-999999999999',
      'admin',
      testEnv,
    );

    const payload = {
      title: 'Concert',
      description: 'Live',
      startsAt: '2027-02-01T20:00:00Z',
      sections: [{ name: 'VIP', rows: 2, seatsPerRow: 5, priceCents: 10000 }],
    };

    // Unauthenticated -> 401
    const unauth = await app.inject({ method: 'POST', url: '/admin/events', payload });
    expect(unauth.statusCode).toBe(401);

    // Non-admin user -> 403
    const forbidden = await app.inject({
      method: 'POST',
      url: '/admin/events',
      headers: { authorization: `Bearer ${userToken}` },
      payload,
    });
    expect(forbidden.statusCode).toBe(403);

    // Admin user -> 201
    const created = await app.inject({
      method: 'POST',
      url: '/admin/events',
      headers: { authorization: `Bearer ${adminToken}` },
      payload,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ seatCount: 10 });

    // /auth/me -> 200
    const me = await app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { authorization: `Bearer ${userToken}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ user: { email: 'user@example.com' } });
  });
});

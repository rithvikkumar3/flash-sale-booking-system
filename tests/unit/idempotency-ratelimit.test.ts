import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { TooManyRequestsError } from '../../http/errors.js';
import { createRateLimiter } from '../../http/plugins/rate-limit.js';
import { computeRequestHash } from '../../services/idempotency.service.js';

function makeEnv(rateLimitEnabled = 'true') {
  return parseEnv({
    NODE_ENV: 'test',
    PORT: '3000',
    APP_BASE_URL: 'http://localhost:3000',
    RUN_MODE: 'all',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/flashsale',
    REDIS_URL: 'redis://localhost:6379',
    RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
    JWT_SECRET: 'super-secret-test-jwt-key-at-least-32-bytes',
    PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
    EMAIL_PROVIDER: 'smtp',
    EMAIL_FROM: 'tickets@flashsale.local',
    SMTP_HOST: 'localhost',
    SMTP_PORT: '1025',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    RATE_LIMIT_MAX: '2',
    RATE_LIMIT_ENABLED: rateLimitEnabled,
  });
}

function makeFakeReq(ip = '127.0.0.1', userId?: string): FastifyRequest {
  return {
    ip,
    ...(userId ? { authUser: { id: userId, role: 'user' as const } } : {}),
  } as unknown as FastifyRequest;
}

function makeFakeReply(): FastifyReply {
  return {
    header: vi.fn(),
  } as unknown as FastifyReply;
}

describe('Phase 3 idempotency request hashing & rate limiter fallbacks', () => {
  it('computes canonical request hash including path parameters', () => {
    const h1 = computeRequestHash({
      method: 'POST',
      pathParams: { eventId: 'event-1' },
      query: {},
      body: { seatId: 'seat-1', meta: { b: 2, a: 1 } },
    });
    const h2 = computeRequestHash({
      method: 'post',
      pathParams: { eventId: 'event-1' },
      query: {},
      body: { meta: { a: 1, b: 2 }, seatId: 'seat-1' },
    });
    const hDifferentPath = computeRequestHash({
      method: 'POST',
      pathParams: { eventId: 'event-2' },
      query: {},
      body: { seatId: 'seat-1', meta: { a: 1, b: 2 } },
    });

    expect(h1).toBe(h2);
    expect(h1).not.toBe(hDifferentPath);
  });

  it('falls back to per-instance in-memory limit on auth when Redis is down', async () => {
    const brokenRedis = {
      eval: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    } as unknown as Redis;
    const limiter = createRateLimiter({
      redis: brokenRedis,
      env: makeEnv('true'),
      logger: pino({ level: 'silent' }),
    });

    const pre = limiter.authPreHandler('login');
    const req = makeFakeReq('10.0.0.1');
    const reply = makeFakeReply();

    await expect(pre(req, reply)).resolves.toBeUndefined();
    await expect(pre(req, reply)).resolves.toBeUndefined();
    await expect(pre(req, reply)).rejects.toThrow(TooManyRequestsError);
  });

  it('fails open on booking endpoints when Redis is down', async () => {
    const brokenRedis = {
      eval: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    } as unknown as Redis;
    const limiter = createRateLimiter({
      redis: brokenRedis,
      env: makeEnv('true'),
      logger: pino({ level: 'silent' }),
    });

    const pre = limiter.bookingPreHandler('hold');
    const req = makeFakeReq('10.0.0.1', 'user-1');
    const reply = makeFakeReply();

    for (let i = 0; i < 5; i += 1) {
      await expect(pre(req, reply)).resolves.toBeUndefined();
    }
  });

  it('skips rate limiting when RATE_LIMIT_ENABLED=false', async () => {
    const evalMock = vi.fn();
    const redis = {
      eval: evalMock,
    } as unknown as Redis;
    const limiter = createRateLimiter({
      redis,
      env: makeEnv('false'),
      logger: pino({ level: 'silent' }),
    });

    await limiter.bookingPreHandler('hold')(makeFakeReq('10.0.0.1', 'user-1'), makeFakeReply());
    expect(evalMock).not.toHaveBeenCalled();
  });
});

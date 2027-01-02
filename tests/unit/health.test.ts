import { afterEach, describe, expect, it } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { buildServer } from '../../http/server.js';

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
  PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
  EMAIL_PROVIDER: 'smtp',
  EMAIL_FROM: 'tickets@flashsale.local',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
});

describe('http/server health & readiness', () => {
  let app: Awaited<ReturnType<typeof buildServer>> | null = null;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  it('returns 200 on /health with security and request-id headers', async () => {
    app = await buildServer({
      env: testEnv,
      readiness: {
        checkDb: () => Promise.resolve(true),
        checkRedis: () => Promise.resolve(true),
        checkRabbitMq: () => Promise.resolve(true),
      },
    });

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.json()).toMatchObject({
      status: 'ok',
      mode: 'all',
      strategy: 'conditional',
    });
  });

  it('returns 200 on /ready when all dependencies are up', async () => {
    app = await buildServer({
      env: testEnv,
      readiness: {
        checkDb: () => Promise.resolve(true),
        checkRedis: () => Promise.resolve(true),
        checkRabbitMq: () => Promise.resolve(true),
      },
    });

    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ready',
      checks: { postgres: 'up', redis: 'up', rabbitmq: 'up' },
    });
  });

  it('returns 503 on /ready when any dependency is down', async () => {
    app = await buildServer({
      env: testEnv,
      readiness: {
        checkDb: () => Promise.resolve(true),
        checkRedis: () => Promise.resolve(false),
        checkRabbitMq: () => Promise.resolve(true),
      },
    });

    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'degraded',
      checks: { postgres: 'up', redis: 'down', rabbitmq: 'up' },
    });
  });
});

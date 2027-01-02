import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../config/env.js';

const baseValidEnv: Record<string, string> = {
  NODE_ENV: 'development',
  PORT: '3000',
  APP_BASE_URL: 'http://localhost:3000',
  RUN_MODE: 'all',
  LOG_LEVEL: 'info',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/flashsale',
  EXPERIMENT_DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/flashsale_experiment',
  REDIS_URL: 'redis://localhost:6379',
  RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
  JWT_SECRET: 'super-secret-dev-jwt-key-at-least-32-bytes',
  ACCESS_TOKEN_TTL: '15m',
  REFRESH_TOKEN_TTL: '7d',
  HOLD_TTL_SECONDS: '300',
  MAX_ACTIVE_HOLDS: '5',
  BOOKING_STRATEGY: 'conditional',
  NAIVE_DELAY_MS: '25',
  PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
  FAKE_PAYMENT_FAILURE_RATE: '0',
  FAKE_WEBHOOK_DROP_RATE: '0',
  FAKE_WEBHOOK_DUPLICATE_RATE: '0',
  FAKE_WEBHOOK_DELAY_MS: '100',
  PAYMENT_RECONCILE_AFTER_SECONDS: '60',
  OUTBOX_LEASE_SECONDS: '30',
  MAX_JOB_ATTEMPTS: '5',
  EMAIL_PROVIDER: 'smtp',
  EMAIL_FROM: 'tickets@flashsale.local',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  RATE_LIMIT_WINDOW_SECONDS: '60',
  RATE_LIMIT_MAX: '30',
  RATE_LIMIT_ENABLED: 'true',
};

describe('config/env', () => {
  it('parses a valid development configuration and disables secure cookie on http', () => {
    const parsed = parseEnv(baseValidEnv);
    expect(parsed.PORT).toBe(3000);
    expect(parsed.RATE_LIMIT_ENABLED).toBe(true);
    expect(parsed.COOKIE_SECURE).toBe(false);
  });

  it('enables secure cookie when APP_BASE_URL uses https in development', () => {
    const parsed = parseEnv({
      ...baseValidEnv,
      APP_BASE_URL: 'https://flashsale.local',
    });
    expect(parsed.COOKIE_SECURE).toBe(true);
  });

  it('fails naming the invalid or missing variable', () => {
    expect(() =>
      parseEnv({
        ...baseValidEnv,
        JWT_SECRET: 'short',
      }),
    ).toThrow(/JWT_SECRET/);

    const withoutDb = { ...baseValidEnv };
    delete withoutDb.DATABASE_URL;
    expect(() => parseEnv(withoutDb)).toThrow(/DATABASE_URL/);
  });

  it('parses RATE_LIMIT_ENABLED=false as boolean false (not truthy string)', () => {
    const parsed = parseEnv({
      ...baseValidEnv,
      RATE_LIMIT_ENABLED: 'false',
    });
    expect(parsed.RATE_LIMIT_ENABLED).toBe(false);
  });

  it('refuses http APP_BASE_URL, naive strategy, and disabled rate limit in production', () => {
    expect(() =>
      parseEnv({
        ...baseValidEnv,
        NODE_ENV: 'production',
        APP_BASE_URL: 'http://example.com',
      }),
    ).toThrow(/APP_BASE_URL/);

    expect(() =>
      parseEnv({
        ...baseValidEnv,
        NODE_ENV: 'production',
        APP_BASE_URL: 'https://example.com',
        BOOKING_STRATEGY: 'naive',
      }),
    ).toThrow(/BOOKING_STRATEGY/);

    expect(() =>
      parseEnv({
        ...baseValidEnv,
        NODE_ENV: 'production',
        APP_BASE_URL: 'https://example.com',
        RATE_LIMIT_ENABLED: 'false',
      }),
    ).toThrow(/RATE_LIMIT_ENABLED/);
  });

  it('requires EMAIL_API_URL and EMAIL_API_KEY when EMAIL_PROVIDER=http', () => {
    expect(() =>
      parseEnv({
        ...baseValidEnv,
        EMAIL_PROVIDER: 'http',
      }),
    ).toThrow(/EMAIL_API_URL.*EMAIL_API_KEY/);
  });
});

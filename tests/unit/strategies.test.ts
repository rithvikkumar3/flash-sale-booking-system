import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { ConflictError, NotFoundError } from '../../http/errors.js';
import { createBookingStrategy } from '../../services/strategies/index.js';
import { NaiveBookingStrategy } from '../../services/strategies/naive.js';
import { OptimisticBookingStrategy } from '../../services/strategies/optimistic.js';
import { PessimisticBookingStrategy } from '../../services/strategies/pessimistic.js';

function makeEnv(strategy: 'conditional' | 'pessimistic' | 'optimistic' | 'naive') {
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
    BOOKING_STRATEGY: strategy,
    NAIVE_DELAY_MS: '5',
    PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
    EMAIL_PROVIDER: 'smtp',
    EMAIL_FROM: 'tickets@flashsale.local',
    SMTP_HOST: 'localhost',
    SMTP_PORT: '1025',
  });
}

const baseParams = {
  userId: '11111111-1111-4111-8111-111111111111',
  eventId: '22222222-2222-4222-8222-222222222222',
  seatId: '33333333-3333-4333-8333-333333333333',
  newBookingId: '44444444-4444-4444-8444-444444444444',
  holdTtlSeconds: 300,
};

describe('Phase 4 locking strategies unit tests', () => {
  it('selects the configured strategy via createBookingStrategy', () => {
    expect(createBookingStrategy(makeEnv('conditional')).name).toBe('conditional');
    expect(createBookingStrategy(makeEnv('pessimistic')).name).toBe('pessimistic');
    expect(createBookingStrategy(makeEnv('optimistic')).name).toBe('optimistic');
    expect(createBookingStrategy(makeEnv('naive')).name).toBe('naive');
  });

  it('pessimistic strategy locks seat FOR UPDATE and rejects active holds', async () => {
    const query = vi.fn().mockResolvedValueOnce({
      rows: [{ id: baseParams.seatId, status: 'HELD', is_expired: false }],
    });
    const strategy = new PessimisticBookingStrategy();

    await expect(
      strategy.acquireSeatForHold({ query } as unknown as PoolClient, baseParams),
    ).rejects.toThrow(ConflictError);
    expect(String(query.mock.calls[0]?.[0])).toContain('FOR UPDATE');
  });

  it('optimistic strategy checks version in UPDATE and throws SEAT_VERSION_CONFLICT on race', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ id: baseParams.seatId, status: 'AVAILABLE', version: 3, is_expired: false }],
      })
      .mockResolvedValueOnce({ rows: [] });
    const strategy = new OptimisticBookingStrategy();

    await expect(
      strategy.acquireSeatForHold({ query } as unknown as PoolClient, baseParams),
    ).rejects.toMatchObject({ code: 'SEAT_VERSION_CONFLICT', statusCode: 409 });

    expect(String(query.mock.calls[1]?.[0])).toContain('AND version = $6');
    expect(query.mock.calls[1]?.[1]).toContain(3);
  });

  it('naive strategy throws NotFoundError if seat is missing and delays before unprotected write', async () => {
    const queryMissing = vi.fn().mockResolvedValueOnce({ rows: [] });
    const strategy = new NaiveBookingStrategy(15);

    await expect(
      strategy.acquireSeatForHold({ query: queryMissing } as unknown as PoolClient, baseParams),
    ).rejects.toThrow(NotFoundError);

    const queryRace = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ id: baseParams.seatId, status: 'AVAILABLE', is_expired: false }],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: baseParams.seatId,
            event_id: baseParams.eventId,
            section: 'A',
            row: '1',
            number: 1,
            price_cents: 5000,
            status: 'HELD',
            version: 2,
            held_until: new Date(),
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const start = Date.now();
    const res = await strategy.acquireSeatForHold(
      { query: queryRace } as unknown as PoolClient,
      baseParams,
    );
    expect(Date.now() - start).toBeGreaterThanOrEqual(10);
    expect(res.version).toBe(2);
    expect(String(queryRace.mock.calls[0]?.[0])).not.toContain('FOR UPDATE');
    expect(String(queryRace.mock.calls[1]?.[0])).not.toContain('AND version =');
  });
});

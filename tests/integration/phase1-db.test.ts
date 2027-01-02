import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { createDbClients, validateDatabaseSafety, type DbClients } from '../../db/client.js';

const mainDbUrl =
  process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@localhost:5432/flashsale';
const experimentDbUrl =
  process.env['EXPERIMENT_DATABASE_URL'] ??
  'postgresql://postgres:postgres@localhost:5432/flashsale_experiment';

async function canConnect(url: string): Promise<boolean> {
  const db = createDbClients(url);
  try {
    await db.pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await db.disconnect();
  }
}

const mainReachable = await canConnect(mainDbUrl);

describe.skipIf(!mainReachable)('Phase 1 Postgres constraints & safety', () => {
  let db: DbClients;
  const testUserId = crypto.randomUUID();
  const testEventId = crypto.randomUUID();
  const testSeatId = crypto.randomUUID();

  beforeAll(async () => {
    db = createDbClients(mainDbUrl);
    await db.pool.query(
      `INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')`,
      [testUserId, `phase1-${testUserId}@test.local`],
    );
    await db.pool.query(
      `INSERT INTO events (id, title, description, starts_at, created_by)
       VALUES ($1, 'Phase 1 Test Event', '', now() + interval '1 day', $2)`,
      [testEventId, testUserId],
    );
    await db.pool.query(
      `INSERT INTO seats (id, event_id, section, row, number, price_cents)
       VALUES ($1, $2, 'A', '1', 1, 5000)`,
      [testSeatId, testEventId],
    );
  });

  afterAll(async () => {
    await db.pool.query(`DELETE FROM payments WHERE user_id = $1`, [testUserId]);
    await db.pool.query(
      `UPDATE seats SET status = 'AVAILABLE', held_by_user_id = NULL, held_by_booking_id = NULL, held_until = NULL WHERE id = $1`,
      [testSeatId],
    );
    await db.pool.query(`DELETE FROM bookings WHERE user_id = $1`, [testUserId]);
    await db.pool.query(`DELETE FROM events WHERE id = $1`, [testEventId]);
    await db.pool.query(`DELETE FROM users WHERE id = $1`, [testUserId]);
    await db.disconnect();
  });

  it('rejects HELD seat without held_by_user_id, held_by_booking_id, or held_until', async () => {
    await expect(
      db.pool.query(`UPDATE seats SET status = 'HELD' WHERE id = $1`, [testSeatId]),
    ).rejects.toThrow(/seats_held_fields_check/);
  });

  it('enforces one PENDING or CONFIRMED booking per seat via partial unique index', async () => {
    const b1 = crypto.randomUUID();
    const b2 = crypto.randomUUID();

    await db.pool.query(
      `INSERT INTO bookings (id, user_id, event_id, seat_id, status, expires_at)
       VALUES ($1, $2, $3, $4, 'PENDING', now() + interval '5 minutes')`,
      [b1, testUserId, testEventId, testSeatId],
    );

    await expect(
      db.pool.query(
        `INSERT INTO bookings (id, user_id, event_id, seat_id, status, expires_at)
         VALUES ($1, $2, $3, $4, 'PENDING', now() + interval '5 minutes')`,
        [b2, testUserId, testEventId, testSeatId],
      ),
    ).rejects.toThrow(/uq_active_booking_per_seat/);

    await db.pool.query(`DELETE FROM bookings WHERE id = $1`, [b1]);
  });

  it('enforces at most one INITIATED payment per booking', async () => {
    const b1 = crypto.randomUUID();
    const p1 = crypto.randomUUID();
    const p2 = crypto.randomUUID();

    await db.pool.query(
      `INSERT INTO bookings (id, user_id, event_id, seat_id, status, expires_at)
       VALUES ($1, $2, $3, $4, 'PENDING', now() + interval '5 minutes')`,
      [b1, testUserId, testEventId, testSeatId],
    );
    await db.pool.query(
      `INSERT INTO payments (id, booking_id, user_id, amount_cents, status)
       VALUES ($1, $2, $3, 5000, 'INITIATED')`,
      [p1, b1, testUserId],
    );

    await expect(
      db.pool.query(
        `INSERT INTO payments (id, booking_id, user_id, amount_cents, status)
         VALUES ($1, $2, $3, 5000, 'INITIATED')`,
        [p2, b1, testUserId],
      ),
    ).rejects.toThrow(/uq_active_payment_per_booking/);

    await db.pool.query(`DELETE FROM payments WHERE id = $1`, [p1]);
    await db.pool.query(`DELETE FROM bookings WHERE id = $1`, [b1]);
  });

  it('refuses naive strategy and disabled rate limit against the main database', async () => {
    const naiveEnv = parseEnv({
      NODE_ENV: 'development',
      PORT: '3000',
      APP_BASE_URL: 'http://localhost:3000',
      RUN_MODE: 'all',
      LOG_LEVEL: 'silent',
      DATABASE_URL: mainDbUrl,
      REDIS_URL: 'redis://localhost:6379',
      RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
      JWT_SECRET: 'super-secret-test-jwt-key-at-least-32-bytes',
      BOOKING_STRATEGY: 'naive',
      PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
      EMAIL_PROVIDER: 'smtp',
      EMAIL_FROM: 'tickets@flashsale.local',
      SMTP_HOST: 'localhost',
      SMTP_PORT: '1025',
    });

    await expect(validateDatabaseSafety(db.pool, naiveEnv)).rejects.toThrow(/experiment_markers/);
  });

  it('accepts naive strategy only on the experiment database with marker and no partial unique index', async () => {
    const expReachable = await canConnect(experimentDbUrl);
    if (!expReachable) return;

    const expDb = createDbClients(experimentDbUrl);
    try {
      const markerTable = await expDb.pool.query<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'experiment_markers') AS "exists"`,
      );
      if (!markerTable.rows[0]?.exists) return;

      const idx = await expDb.pool.query<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'uq_active_booking_per_seat') AS "exists"`,
      );
      expect(idx.rows[0]?.exists).toBe(false);

      const naiveEnv = parseEnv({
        NODE_ENV: 'development',
        PORT: '3000',
        APP_BASE_URL: 'http://localhost:3000',
        RUN_MODE: 'all',
        LOG_LEVEL: 'silent',
        DATABASE_URL: experimentDbUrl,
        REDIS_URL: 'redis://localhost:6379',
        RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
        JWT_SECRET: 'super-secret-test-jwt-key-at-least-32-bytes',
        BOOKING_STRATEGY: 'naive',
        RATE_LIMIT_ENABLED: 'false',
        PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
        EMAIL_PROVIDER: 'smtp',
        EMAIL_FROM: 'tickets@flashsale.local',
        SMTP_HOST: 'localhost',
        SMTP_PORT: '1025',
      });

      await expect(validateDatabaseSafety(expDb.pool, naiveEnv)).resolves.toBeUndefined();
    } finally {
      await expDb.disconnect();
    }
  });
});

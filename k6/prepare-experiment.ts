import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import { initEnv } from '../config/env.js';
import { signAccessToken } from '../services/auth.service.js';

const USER_COUNT = 1000;
const ROWS = 10;
const SEATS_PER_ROW = 10;

async function prepareExperiment(): Promise<void> {
  const env = initEnv();
  if (!env.EXPERIMENT_DATABASE_URL) {
    throw new Error('EXPERIMENT_DATABASE_URL must be set');
  }
  if (env.EXPERIMENT_DATABASE_URL === env.DATABASE_URL) {
    throw new Error('EXPERIMENT_DATABASE_URL must differ from DATABASE_URL');
  }

  const pool = new Pool({ connectionString: env.EXPERIMENT_DATABASE_URL });
  try {
    const markerCheck = await pool.query<{ exists: boolean }>(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'experiment_markers'
      ) AS "exists"`,
    );
    if (!markerCheck.rows[0]?.exists) {
      throw new Error(
        'Experiment database is not initialized. Run `npm run db:experiment:setup` first.',
      );
    }

    await pool.query('BEGIN');
    await pool.query(
      `TRUNCATE TABLE payment_events, payments, idempotency_keys, outbox_messages,
                      processed_messages, bookings, seats, events, refresh_tokens, users
       RESTART IDENTITY CASCADE`,
    );

    const adminId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO users (id, email, password_hash, role)
       VALUES ($1, 'experiment-admin@exp.local', 'not-used-for-login', 'admin')`,
      [adminId],
    );

    const eventId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO events (id, title, description, starts_at, created_by)
       VALUES ($1, 'Locking Strategy Benchmark (100 Seats)', 'Experiment event', now() + interval '7 days', $2)`,
      [eventId, adminId],
    );

    const seatIds: string[] = [];
    const seatSections: string[] = [];
    const seatRows: string[] = [];
    const seatNumbers: number[] = [];
    const seatPrices: number[] = [];

    for (let r = 1; r <= ROWS; r += 1) {
      for (let n = 1; n <= SEATS_PER_ROW; n += 1) {
        seatIds.push(crypto.randomUUID());
        seatSections.push('MAIN');
        seatRows.push(String(r));
        seatNumbers.push(n);
        seatPrices.push(5000);
      }
    }

    await pool.query(
      `INSERT INTO seats (id, event_id, section, row, number, price_cents, status, version)
       SELECT s_id, $1::uuid, s_sec, s_row, s_num, s_price, 'AVAILABLE'::"SeatStatus", 1
       FROM UNNEST($2::uuid[], $3::text[], $4::text[], $5::int4[], $6::int4[])
         AS t(s_id, s_sec, s_row, s_num, s_price)`,
      [eventId, seatIds, seatSections, seatRows, seatNumbers, seatPrices],
    );

    const userIds: string[] = [];
    const userEmails: string[] = [];
    for (let i = 1; i <= USER_COUNT; i += 1) {
      userIds.push(crypto.randomUUID());
      userEmails.push(`loadtest-${String(i).padStart(4, '0')}@exp.local`);
    }

    await pool.query(
      `INSERT INTO users (id, email, password_hash, role)
       SELECT u_id, u_email, 'not-used-for-login', 'user'::"UserRole"
       FROM UNNEST($1::uuid[], $2::text[]) AS t(u_id, u_email)`,
      [userIds, userEmails],
    );

    await pool.query('COMMIT');

    const tokens = await Promise.all(userIds.map((uid) => signAccessToken(uid, 'user', env)));

    const fixturePath = path.resolve(import.meta.dirname, 'generated-fixture.json');
    await fs.writeFile(fixturePath, JSON.stringify({ eventId, seatIds, tokens }, null, 2), 'utf8');

    console.log(
      `Prepared experiment fixture: eventId=${eventId}, seats=${seatIds.length}, users=${tokens.length} -> ${fixturePath}`,
    );
  } catch (err) {
    await pool.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await pool.end();
  }
}

prepareExperiment().catch((err: unknown) => {
  console.error('Failed to prepare experiment:', err);
  process.exit(1);
});

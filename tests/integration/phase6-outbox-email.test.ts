import crypto from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { createDbClients, type DbClients } from '../../db/client.js';
import type { EmailProvider } from '../../providers/email/types.js';
import {
  BOOKING_CONFIRMATIONS_DLQ,
  createRabbitMQClient,
  type RabbitMQClientWrapper,
} from '../../providers/queue/rabbitmq.js';
import { startEmailConsumer } from '../../worker/email-consumer.js';
import { claimOutboxBatch, runOutboxPublishOnce } from '../../worker/outbox-publisher.job.js';

const mainDbUrl =
  process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@localhost:5432/flashsale';
const rabbitmqUrl = process.env['RABBITMQ_URL'] ?? 'amqp://guest:guest@localhost:5672';

async function depsReachable(): Promise<boolean> {
  const db = createDbClients(mainDbUrl);
  const logger = pino({ level: 'silent' });
  const rmq = createRabbitMQClient(rabbitmqUrl, logger);
  try {
    await db.pool.query('SELECT 1');
    return await rmq.ping();
  } catch {
    return false;
  } finally {
    await rmq.disconnect();
    await db.disconnect();
  }
}

const reachable = await depsReachable();

describe.skipIf(!reachable)('Phase 6 outbox, RabbitMQ & email consumer integration', () => {
  let db: DbClients;
  let rabbitmq: RabbitMQClientWrapper;
  let logger: pino.Logger;
  let env: ReturnType<typeof parseEnv>;

  const createdOutboxIds: string[] = [];

  beforeAll(() => {
    env = parseEnv({
      NODE_ENV: 'test',
      PORT: '3000',
      APP_BASE_URL: 'http://localhost:3000',
      RUN_MODE: 'all',
      LOG_LEVEL: 'silent',
      DATABASE_URL: mainDbUrl,
      REDIS_URL: 'redis://localhost:6379',
      RABBITMQ_URL: rabbitmqUrl,
      JWT_SECRET: 'super-secret-test-jwt-key-at-least-32-bytes',
      PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
      OUTBOX_LEASE_SECONDS: '30',
      MAX_JOB_ATTEMPTS: '2',
      EMAIL_PROVIDER: 'smtp',
      EMAIL_FROM: 'tickets@flashsale.local',
      SMTP_HOST: 'localhost',
      SMTP_PORT: '1025',
    });
    db = createDbClients(mainDbUrl);
    logger = pino({ level: 'silent' });
    rabbitmq = createRabbitMQClient(rabbitmqUrl, logger);
  });

  afterAll(async () => {
    if (createdOutboxIds.length > 0) {
      await db.pool.query(`DELETE FROM processed_messages WHERE message_id = ANY($1::text[])`, [
        createdOutboxIds,
      ]);
      await db.pool.query(`DELETE FROM outbox_messages WHERE id = ANY($1::uuid[])`, [
        createdOutboxIds,
      ]);
    }
    await rabbitmq.disconnect();
    await db.disconnect();
  });

  function makePayload(email = 'buyer@example.com') {
    return {
      bookingId: crypto.randomUUID(),
      userId: crypto.randomUUID(),
      userEmail: email,
      eventId: crypto.randomUUID(),
      eventTitle: 'Phase 6 Concert',
      seatId: crypto.randomUUID(),
      section: 'A',
      row: '1',
      number: 1,
      amountCents: 5000,
      paymentId: crypto.randomUUID(),
    };
  }

  async function insertOutbox(payload: ReturnType<typeof makePayload>): Promise<string> {
    const id = crypto.randomUUID();
    createdOutboxIds.push(id);
    await db.pool.query(
      `INSERT INTO outbox_messages (id, aggregate_type, aggregate_id, event_type, payload, status)
       VALUES ($1, 'booking', $2, 'booking.confirmed', $3::jsonb, 'PENDING'::"OutboxStatus")`,
      [id, payload.bookingId, JSON.stringify(payload)],
    );
    return id;
  }

  it('prevents two concurrent publishers from claiming the same outbox row via SKIP LOCKED', async () => {
    const id1 = await insertOutbox(makePayload());
    const id2 = await insertOutbox(makePayload());

    const [batchA, batchB] = await Promise.all([
      claimOutboxBatch(db.pool, 30, 50),
      claimOutboxBatch(db.pool, 30, 50),
    ]);

    const idsA = new Set(batchA.map((r) => r.id));
    const idsB = new Set(batchB.map((r) => r.id));
    expect(idsA.has(id1) && idsB.has(id1)).toBe(false);
    expect(idsA.has(id2) && idsB.has(id2)).toBe(false);
    expect(idsA.has(id1) || idsB.has(id1)).toBe(true);
    expect(idsA.has(id2) || idsB.has(id2)).toBe(true);

    // Mark sent to clean up pending rows
    await db.pool.query(
      `UPDATE outbox_messages SET status = 'SENT', lease_until = NULL, sent_at = now() WHERE id = ANY($1::uuid[])`,
      [[id1, id2]],
    );
  });

  it('recovers when broker was down during booking, and deduplicates crash after publish before SENT', async () => {
    const payload = makePayload('recover@example.com');
    const outboxId = await insertOutbox(payload);

    // 1. Simulate broker down during first publish attempt
    const downRabbit = createRabbitMQClient('amqp://guest:guest@127.0.0.1:59999', logger);
    const failedRun = await runOutboxPublishOnce({
      pool: db.pool,
      env,
      rabbitmq: downRabbit,
      logger,
    });
    await downRabbit.disconnect();
    expect(failedRun.published).toBe(0);

    // Expire lease so next publisher reclaims immediately
    await db.pool.query(
      `UPDATE outbox_messages SET lease_until = now() - interval '1 second' WHERE id = $1`,
      [outboxId],
    );

    // 2. Simulate crash AFTER publishing to RabbitMQ but BEFORE marking SENT:
    await rabbitmq.publishConfirmed({
      messageId: outboxId,
      eventType: 'booking.confirmed',
      payload,
    });

    // Now lease expires and publisher publishes the same outboxId a second time and marks SENT
    const okRun = await runOutboxPublishOnce({
      pool: db.pool,
      env,
      rabbitmq,
      logger,
    });
    expect(okRun.published).toBeGreaterThanOrEqual(1);

    // Start consumer and verify email is sent AT MOST ONCE despite 2 deliveries of same messageId
    const sentEmails: string[] = [];
    const mockEmailProvider: EmailProvider = {
      send: (input) => {
        sentEmails.push(input.idempotencyKey);
        return Promise.resolve({ providerMessageId: `mock-${input.idempotencyKey}` });
      },
    };

    const consumer = await startEmailConsumer({
      pool: db.pool,
      env,
      rabbitmq,
      emailProvider: mockEmailProvider,
      logger,
    });

    try {
      await vi.waitFor(
        async () => {
          const row = await db.pool.query<{ status: string }>(
            `SELECT status FROM processed_messages WHERE message_id = $1`,
            [outboxId],
          );
          expect(row.rows[0]?.status).toBe('SENT');
        },
        { timeout: 10000, interval: 100 },
      );

      // Give duplicate delivery time to hit consumer
      await new Promise((r) => setTimeout(r, 300));
      expect(sentEmails.filter((k) => k === outboxId)).toHaveLength(1);
    } finally {
      await consumer.stop();
    }
  });

  it('retries failed email deliveries and dead-letters after MAX_JOB_ATTEMPTS', async () => {
    const payload = makePayload('dlq@example.com');
    const outboxId = await insertOutbox(payload);

    await runOutboxPublishOnce({ pool: db.pool, env, rabbitmq, logger });

    const alwaysFailProvider: EmailProvider = {
      send: () => Promise.reject(new Error('Persistent email failure')),
    };

    const consumer = await startEmailConsumer({
      pool: db.pool,
      env,
      rabbitmq,
      emailProvider: alwaysFailProvider,
      logger,
    });

    try {
      await vi.waitFor(
        async () => {
          const row = await db.pool.query<{ status: string; attempts: number }>(
            `SELECT status, attempts FROM processed_messages WHERE message_id = $1`,
            [outboxId],
          );
          expect(row.rows[0]).toEqual({ status: 'DEAD_LETTERED', attempts: 2 });
        },
        { timeout: 15000, interval: 200 },
      );

      const conn = await rabbitmq.ensureConnected();
      const ch = await conn.createChannel();
      const dlqMsg = await ch.get(BOOKING_CONFIRMATIONS_DLQ, { noAck: true });
      await ch.close();
      expect(dlqMsg).toBeTruthy();
      if (dlqMsg && typeof dlqMsg !== 'boolean') {
        expect(dlqMsg.properties.messageId).toBe(outboxId);
      }
    } finally {
      await consumer.stop();
    }
  });
});

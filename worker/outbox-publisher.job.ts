import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { Env } from '../config/env.js';
import type { RabbitMQClientWrapper } from '../providers/queue/rabbitmq.js';
import { withTxRetry } from '../services/db-retry.js';

export interface ClaimedOutboxRow {
  id: string;
  event_type: string;
  payload: unknown;
  attempts: number;
}

export async function claimOutboxBatch(
  pool: Pool,
  leaseSeconds: number,
  batchSize = 50,
): Promise<ClaimedOutboxRow[]> {
  return withTxRetry(pool, async (client) => {
    const res = await client.query<ClaimedOutboxRow>(
      `WITH claimed AS (
         SELECT id
         FROM outbox_messages
         WHERE status = 'PENDING'
           AND (lease_until IS NULL OR lease_until <= now())
         ORDER BY created_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE outbox_messages o
       SET lease_until = now() + ($2 * interval '1 second'),
           attempts = o.attempts + 1
       FROM claimed
       WHERE o.id = claimed.id
       RETURNING o.id, o.event_type, o.payload, o.attempts`,
      [batchSize, leaseSeconds],
    );
    return res.rows;
  });
}

export async function markOutboxSent(pool: Pool, outboxId: string): Promise<void> {
  await pool.query(
    `UPDATE outbox_messages
     SET status = 'SENT'::"OutboxStatus",
         lease_until = NULL,
         sent_at = now()
     WHERE id = $1`,
    [outboxId],
  );
}

export async function runOutboxPublishOnce(deps: {
  pool: Pool;
  env: Env;
  rabbitmq: RabbitMQClientWrapper;
  logger: Logger;
  batchSize?: number;
}): Promise<{ claimed: number; published: number }> {
  const { pool, env, rabbitmq, logger, batchSize = 50 } = deps;

  const claimed = await claimOutboxBatch(pool, env.OUTBOX_LEASE_SECONDS, batchSize);
  let published = 0;

  for (const row of claimed) {
    try {
      await rabbitmq.publishConfirmed({
        messageId: row.id,
        eventType: row.event_type,
        payload: row.payload,
      });
      await markOutboxSent(pool, row.id);
      published += 1;
    } catch (err) {
      logger.warn(
        { err, outboxId: row.id, attempts: row.attempts },
        'Outbox publish failed; lease will expire for retry',
      );
    }
  }

  return { claimed: claimed.length, published };
}

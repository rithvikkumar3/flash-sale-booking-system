import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { Env } from '../config/env.js';
import type { PaymentProvider } from '../providers/payment/types.js';
import { withTxRetry } from '../services/db-retry.js';
import { assertPaymentTransition, type PaymentStatus } from '../services/state-machine.js';

export function refundIdempotencyKey(paymentId: string): string {
  return `refund:${paymentId}`;
}

export async function runRefundRetryOnce(deps: {
  pool: Pool;
  env: Env;
  provider: PaymentProvider;
  logger: Logger;
  batchSize?: number;
}): Promise<number> {
  const { pool, env, provider, logger, batchSize = 20 } = deps;

  const res = await pool.query<{
    id: string;
    provider_payment_id: string | null;
    amount_cents: number;
    refund_attempts: number;
  }>(
    `SELECT id, provider_payment_id, amount_cents, refund_attempts
     FROM payments
     WHERE status = 'REFUND_PENDING'
       AND (next_refund_at IS NULL OR next_refund_at <= now())
     ORDER BY next_refund_at ASC NULLS FIRST, updated_at ASC
     LIMIT $1`,
    [batchSize],
  );

  let processed = 0;
  for (const row of res.rows) {
    const idemKey = refundIdempotencyKey(row.id);

    let outcome: 'SUCCEEDED' | 'FAILED' | 'PENDING' = 'FAILED';
    let providerRefundId: string | undefined;
    let errorMessage: string | undefined;

    try {
      // Check existing refund status at provider first so crash retries never double-refund
      const lookup = await provider.getRefundStatus(idemKey);
      if (lookup.outcome === 'SUCCEEDED') {
        outcome = 'SUCCEEDED';
        providerRefundId = lookup.providerRefundId;
      } else {
        const refundRes = await provider.refundPayment({
          paymentId: row.id,
          providerPaymentId: row.provider_payment_id,
          idempotencyKey: idemKey,
          amountCents: row.amount_cents,
        });
        outcome = refundRes.outcome;
        providerRefundId = refundRes.providerRefundId;
        errorMessage = refundRes.errorMessage;
      }
    } catch (err) {
      outcome = 'FAILED';
      errorMessage = err instanceof Error ? err.message : 'Refund provider call failed';
    }

    try {
      await withTxRetry(pool, async (client) => {
        const locked = await client.query<{ status: PaymentStatus; refund_attempts: number }>(
          `SELECT status, refund_attempts FROM payments WHERE id = $1 FOR UPDATE`,
          [row.id],
        );
        const current = locked.rows[0];
        if (!current || current.status !== 'REFUND_PENDING') {
          return;
        }

        if (outcome === 'SUCCEEDED') {
          assertPaymentTransition('REFUND_PENDING', 'REFUNDED');
          await client.query(
            `UPDATE payments
             SET status = 'REFUNDED'::"PaymentStatus",
                 provider_refund_id = COALESCE(provider_refund_id, $2),
                 last_error = NULL,
                 updated_at = now()
             WHERE id = $1`,
            [row.id, providerRefundId ?? null],
          );
          return;
        }

        const nextAttempts = current.refund_attempts + 1;
        if (nextAttempts >= env.MAX_JOB_ATTEMPTS) {
          assertPaymentTransition('REFUND_PENDING', 'REFUND_FAILED');
          await client.query(
            `UPDATE payments
             SET status = 'REFUND_FAILED'::"PaymentStatus",
                 refund_attempts = $2,
                 last_error = $3,
                 updated_at = now()
             WHERE id = $1`,
            [row.id, nextAttempts, errorMessage ?? 'Refund retries exhausted'],
          );
        } else {
          const backoffSeconds = Math.min(300, 5 * 2 ** (nextAttempts - 1));
          await client.query(
            `UPDATE payments
             SET refund_attempts = $2,
                 next_refund_at = now() + ($3 * interval '1 second'),
                 last_error = $4,
                 updated_at = now()
             WHERE id = $1`,
            [row.id, nextAttempts, backoffSeconds, errorMessage ?? 'Refund pending retry'],
          );
        }
      });
      processed += 1;
    } catch (err) {
      logger.warn({ err, paymentId: row.id }, 'Failed to persist refund state');
    }
  }

  return processed;
}

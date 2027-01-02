import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { Env } from '../config/env.js';
import type { PaymentProvider } from '../providers/payment/types.js';
import type { PaymentService } from '../services/payment.service.js';

export async function runPaymentReconcileOnce(deps: {
  pool: Pool;
  env: Env;
  provider: PaymentProvider;
  paymentService: PaymentService;
  logger: Logger;
  batchSize?: number;
}): Promise<number> {
  const { pool, env, provider, paymentService, logger, batchSize = 50 } = deps;

  const res = await pool.query<{ id: string; provider_payment_id: string | null }>(
    `SELECT id, provider_payment_id
     FROM payments
     WHERE status = 'INITIATED'
       AND created_at <= now() - ($1 * interval '1 second')
     ORDER BY created_at ASC
     LIMIT $2`,
    [env.PAYMENT_RECONCILE_AFTER_SECONDS, batchSize],
  );

  let reconciled = 0;
  for (const row of res.rows) {
    try {
      const statusRes = await provider.getPaymentStatus({
        paymentId: row.id,
        providerPaymentId: row.provider_payment_id,
      });

      if (statusRes.outcome === 'PENDING') {
        continue;
      }

      if (statusRes.outcome === 'NOT_FOUND') {
        await paymentService.applyPaymentResult({
          paymentId: row.id,
          outcome: 'FAILED',
          errorMessage: 'Provider has no record of payment after reconciliation window',
        });
        reconciled += 1;
        continue;
      }

      await paymentService.applyPaymentResult({
        paymentId: row.id,
        ...(statusRes.providerPaymentId ? { providerPaymentId: statusRes.providerPaymentId } : {}),
        outcome: statusRes.outcome,
        ...(statusRes.errorMessage ? { errorMessage: statusRes.errorMessage } : {}),
      });
      reconciled += 1;
    } catch (err) {
      logger.warn({ err, paymentId: row.id }, 'Payment reconciliation failed');
    }
  }

  return reconciled;
}

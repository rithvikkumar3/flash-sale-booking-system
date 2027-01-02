import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { Env } from '../config/env.js';
import type { EventsCache } from '../providers/cache/events-cache.js';
import type { SeatPubSub } from '../providers/cache/seat-pubsub.js';
import type { PaymentProvider } from '../providers/payment/types.js';
import type { PaymentService } from '../services/payment.service.js';
import { runExpiryCleanupOnce } from './expiry.job.js';
import { runPaymentReconcileOnce } from './payment-reconcile.job.js';
import { runRefundRetryOnce } from './refund-retry.job.js';

export interface WorkerHandle {
  stop: () => Promise<void>;
}

export interface StartWorkerDeps {
  pool: Pool;
  env: Env;
  logger: Logger;
  eventsCache: EventsCache;
  seatPubSub: SeatPubSub;
  paymentProvider: PaymentProvider;
  paymentService: PaymentService;
}

export function startWorker(deps: StartWorkerDeps): Promise<WorkerHandle> {
  const { pool, env, logger, eventsCache, seatPubSub, paymentProvider, paymentService } = deps;
  let stopped = false;
  let runningTick: Promise<void> | null = null;

  const runTick = async () => {
    if (stopped) return;
    await runExpiryCleanupOnce({ pool, eventsCache, seatPubSub, logger });
    if (stopped) return;
    await runPaymentReconcileOnce({ pool, env, provider: paymentProvider, paymentService, logger });
    if (stopped) return;
    await runRefundRetryOnce({ pool, env, provider: paymentProvider, logger });
  };

  const timer = setInterval(() => {
    if (runningTick || stopped) return;
    runningTick = runTick()
      .catch((err: unknown) => {
        logger.warn({ err }, 'Worker tick error');
      })
      .finally(() => {
        runningTick = null;
      });
  }, 5000);
  timer.unref();

  logger.info('Worker started (expiry cleanup, payment reconciler, refund retrier)');

  return Promise.resolve({
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (runningTick) {
        await runningTick;
      }
      logger.info('Worker stopped');
    },
  });
}

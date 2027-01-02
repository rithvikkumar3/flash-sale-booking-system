import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { Env } from '../config/env.js';
import type { EventsCache } from '../providers/cache/events-cache.js';
import type { SeatPubSub } from '../providers/cache/seat-pubsub.js';
import type { EmailProvider } from '../providers/email/types.js';
import type { PaymentProvider } from '../providers/payment/types.js';
import type { RabbitMQClientWrapper } from '../providers/queue/rabbitmq.js';
import type { PaymentService } from '../services/payment.service.js';
import { startEmailConsumer } from './email-consumer.js';
import { runExpiryCleanupOnce } from './expiry.job.js';
import { runOutboxPublishOnce } from './outbox-publisher.job.js';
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
  rabbitmq: RabbitMQClientWrapper;
  emailProvider: EmailProvider;
}

export async function startWorker(deps: StartWorkerDeps): Promise<WorkerHandle> {
  const {
    pool,
    env,
    logger,
    eventsCache,
    seatPubSub,
    paymentProvider,
    paymentService,
    rabbitmq,
    emailProvider,
  } = deps;

  let stopped = false;
  let runningTick: Promise<void> | null = null;

  const emailConsumer = await startEmailConsumer({
    pool,
    env,
    rabbitmq,
    emailProvider,
    logger,
  });

  const runTick = async () => {
    if (stopped) return;
    await runExpiryCleanupOnce({ pool, eventsCache, seatPubSub, logger });
    if (stopped) return;
    await runPaymentReconcileOnce({ pool, env, provider: paymentProvider, paymentService, logger });
    if (stopped) return;
    await runRefundRetryOnce({ pool, env, provider: paymentProvider, logger });
    if (stopped) return;
    await runOutboxPublishOnce({ pool, env, rabbitmq, logger });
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
  }, 2000);
  timer.unref();

  logger.info('Worker started (expiry, reconcile, refund retry, outbox publisher, email consumer)');

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (runningTick) {
        await runningTick;
      }
      await emailConsumer.stop();
      if (emailProvider.close) {
        await emailProvider.close();
      }
      logger.info('Worker stopped');
    },
  };
}

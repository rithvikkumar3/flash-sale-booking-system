import pino from 'pino';
import { initEnv } from './config/env.js';
import { createDbClients, validateDatabaseSafety } from './db/client.js';
import { createRateLimiter } from './http/plugins/rate-limit.js';
import { buildServer } from './http/server.js';
import { createRedisEventsCache } from './providers/cache/events-cache.js';
import { createRedisClient } from './providers/cache/redis.js';
import { createRedisSeatPubSub, createSeatStreamHub } from './providers/cache/seat-pubsub.js';
import { createEmailProvider } from './providers/email/index.js';
import { FakePaymentProvider } from './providers/payment/fake-payment-provider.js';
import { createRabbitMQClient } from './providers/queue/rabbitmq.js';
import { AuthService } from './services/auth.service.js';
import { BookingService } from './services/booking.service.js';
import { EventsService } from './services/events.service.js';
import { IdempotencyService } from './services/idempotency.service.js';
import { PaymentService } from './services/payment.service.js';
import { createBookingStrategy } from './services/strategies/index.js';
import { startWorker, type WorkerHandle } from './worker/index.js';

async function main(): Promise<void> {
  const env = initEnv();
  const logger = pino({
    level: env.LOG_LEVEL,
    redact: {
      paths: ['*.password', '*.token', '*.secret', 'DATABASE_URL', 'REDIS_URL', 'RABBITMQ_URL'],
      censor: '[REDACTED]',
    },
  });

  const db = createDbClients(env.DATABASE_URL);
  await db.pool.query('SELECT 1');
  await validateDatabaseSafety(db.pool, env);

  const redis = createRedisClient(env.REDIS_URL, logger);
  const rabbitmq = createRabbitMQClient(env.RABBITMQ_URL, logger);

  const eventsCache = createRedisEventsCache(redis.client, logger);
  const seatPubSub = createRedisSeatPubSub(redis.client, logger);
  const idempotency = new IdempotencyService(db.pool);
  const paymentProvider = new FakePaymentProvider({ env, logger });
  const paymentService = new PaymentService({
    pool: db.pool,
    provider: paymentProvider,
    idempotency,
    eventsCache,
    seatPubSub,
    logger,
  });

  let server: Awaited<ReturnType<typeof buildServer>> | null = null;
  let seatStreamHub: ReturnType<typeof createSeatStreamHub> | null = null;
  let worker: WorkerHandle | null = null;

  if (env.RUN_MODE === 'api' || env.RUN_MODE === 'all') {
    const authService = new AuthService(db.pool, env);
    const eventsCache = createRedisEventsCache(redis.client, logger);
    const eventsService = new EventsService(db.pool, eventsCache);
    const strategy = createBookingStrategy(env);
    const bookingService = new BookingService({
      pool: db.pool,
      env,
      strategy,
      idempotency,
      eventsCache,
      seatPubSub,
    });
    const rateLimiter = createRateLimiter({ redis: redis.client, env, logger });
    seatStreamHub = createSeatStreamHub(redis.client, logger);

    server = await buildServer({
      env,
      readiness: {
        checkDb: async () => {
          await db.pool.query('SELECT 1');
          return true;
        },
        checkRedis: () => redis.ping(),
        checkRabbitMq: () => rabbitmq.ping(),
      },
      authService,
      eventsService,
      bookingService,
      paymentService,
      seatStreamHub,
      rateLimiter,
    });
    await server.listen({ port: env.PORT, host: '0.0.0.0' });
    logger.info({ port: env.PORT, mode: env.RUN_MODE }, 'HTTP server listening');
  }

  if (env.RUN_MODE === 'worker' || env.RUN_MODE === 'all') {
    const emailProvider = createEmailProvider(env);
    worker = await startWorker({
      pool: db.pool,
      env,
      logger,
      eventsCache,
      seatPubSub,
      paymentProvider,
      paymentService,
      rabbitmq,
      emailProvider,
    });
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    try {
      paymentProvider.stop();
      if (worker) await worker.stop();
      if (server) await server.close();
      if (seatStreamHub) await seatStreamHub.close();
      await rabbitmq.disconnect();
      await redis.disconnect();
      await db.disconnect();
      logger.info('Shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error('Startup failed:', err);
  process.exit(1);
});

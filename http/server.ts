import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Env } from '../config/env.js';
import type { SeatStreamHub } from '../providers/cache/seat-pubsub.js';
import type { AuthService } from '../services/auth.service.js';
import type { BookingService } from '../services/booking.service.js';
import type { EventsService } from '../services/events.service.js';
import type { PaymentService } from '../services/payment.service.js';
import { AppError, IdempotencyInProgressError, TooManyRequestsError } from './errors.js';
import type { RateLimiter } from './plugins/rate-limit.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBookingRoutes } from './routes/bookings.js';
import { registerEventRoutes } from './routes/events.js';
import { registerPaymentRoutes } from './routes/payments.js';
import { registerEventStreamRoutes } from './routes/stream.js';

export interface ReadinessChecks {
  checkDb: () => Promise<boolean>;
  checkRedis: () => Promise<boolean>;
  checkRabbitMq: () => Promise<boolean>;
}

export interface BuildServerDeps {
  env: Env;
  readiness: ReadinessChecks;
  authService?: AuthService;
  eventsService?: EventsService;
  bookingService?: BookingService;
  paymentService?: PaymentService;
  seatStreamHub?: SeatStreamHub;
  rateLimiter?: RateLimiter;
}

const healthResponseSchema = z.object({
  status: z.literal('ok'),
  mode: z.enum(['api', 'worker', 'all']),
  strategy: z.enum(['conditional', 'pessimistic', 'optimistic', 'naive']),
  timestamp: z.string(),
});

const readyResponseSchema = z.object({
  status: z.enum(['ready', 'degraded']),
  checks: z.object({
    postgres: z.enum(['up', 'down']),
    redis: z.enum(['up', 'down']),
    rabbitmq: z.enum(['up', 'down']),
  }),
});

function hasPinoPretty(): boolean {
  try {
    const req = createRequire(import.meta.url);
    req.resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}

export async function buildServer(deps: BuildServerDeps): Promise<FastifyInstance> {
  const { env, readiness } = deps;
  const usePrettyLogs = env.NODE_ENV === 'development' && hasPinoPretty();

  const app = Fastify({
    bodyLimit: 1024 * 1024, // 1 MiB request size limit
    requestIdHeader: 'x-request-id',
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      if (typeof incoming === 'string' && incoming.trim().length > 0 && incoming.length <= 128) {
        return incoming.trim();
      }
      return crypto.randomUUID();
    },
    logger: {
      level: env.LOG_LEVEL,
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'res.headers["set-cookie"]',
          '*.password',
          '*.passwordHash',
          '*.token',
          '*.refreshToken',
          '*.accessToken',
          '*.secret',
        ],
        censor: '[REDACTED]',
      },
      ...(usePrettyLogs
        ? {
            transport: {
              target: 'pino-pretty',
              options: { translateTime: 'SYS:standard', ignore: 'pid,hostname' },
            },
          }
        : {}),
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(helmet, {
    global: true,
    contentSecurityPolicy: false,
  });

  await app.register(cookie, {
    parseOptions: {
      httpOnly: true,
      sameSite: 'lax',
      secure: env.COOKIE_SECURE,
      path: '/auth',
    },
  });

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  app.setErrorHandler((err, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.validation.map((v) => v.message),
        },
      });
    }

    if (err instanceof TooManyRequestsError || err instanceof IdempotencyInProgressError) {
      reply.header('Retry-After', String(err.retryAfterSeconds));
      return reply.code(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
        },
      });
    }

    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
    }

    request.log.error({ err }, 'Unhandled error');
    return reply.code(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    });
  });

  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.get(
    '/health',
    {
      schema: {
        response: {
          200: healthResponseSchema,
        },
      },
    },
    () => {
      return {
        status: 'ok' as const,
        mode: env.RUN_MODE,
        strategy: env.BOOKING_STRATEGY,
        timestamp: new Date().toISOString(),
      };
    },
  );

  typedApp.get(
    '/ready',
    {
      schema: {
        response: {
          200: readyResponseSchema,
          503: readyResponseSchema,
        },
      },
    },
    async (_request, reply) => {
      const [dbOk, redisOk, rabbitOk] = await Promise.all([
        readiness.checkDb().catch(() => false),
        readiness.checkRedis().catch(() => false),
        readiness.checkRabbitMq().catch(() => false),
      ]);

      const allOk = dbOk && redisOk && rabbitOk;
      const body = {
        status: allOk ? ('ready' as const) : ('degraded' as const),
        checks: {
          postgres: dbOk ? ('up' as const) : ('down' as const),
          redis: redisOk ? ('up' as const) : ('down' as const),
          rabbitmq: rabbitOk ? ('up' as const) : ('down' as const),
        },
      };

      return reply.code(allOk ? 200 : 503).send(body);
    },
  );

  if (deps.authService) {
    registerAuthRoutes(app, deps.authService, env, deps.rateLimiter);
  }
  if (deps.eventsService) {
    registerEventRoutes(app, deps.eventsService, env);
    if (deps.seatStreamHub) {
      registerEventStreamRoutes(app, deps.eventsService, deps.seatStreamHub);
    }
  }
  if (deps.bookingService) {
    registerBookingRoutes(app, deps.bookingService, env, deps.rateLimiter);
  }
  if (deps.paymentService) {
    registerPaymentRoutes(app, deps.paymentService, env, deps.rateLimiter);
  }

  const webDistDir = path.resolve(process.cwd(), 'web/dist');
  if (fs.existsSync(path.join(webDistDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: webDistDir,
    });

    const apiPrefixes = [
      '/auth',
      '/events',
      '/admin',
      '/bookings',
      '/webhooks',
      '/health',
      '/ready',
    ];
    app.setNotFoundHandler((request, reply) => {
      const isApiPath = apiPrefixes.some(
        (prefix) => request.url === prefix || request.url.startsWith(`${prefix}/`),
      );
      if (request.method !== 'GET' || isApiPath) {
        return reply.code(404).send({
          error: { code: 'NOT_FOUND', message: 'Route not found' },
        });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}

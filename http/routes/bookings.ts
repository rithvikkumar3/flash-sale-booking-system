import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import type { BookingService } from '../../services/booking.service.js';
import { computeRequestHash } from '../../services/idempotency.service.js';
import { BadRequestError } from '../errors.js';
import { createAuthenticateHook } from '../plugins/auth.js';
import type { RateLimiter } from '../plugins/rate-limit.js';

const holdBodySchema = z.object({
  seatId: z.string().uuid(),
});

const holdParamsSchema = z.object({
  eventId: z.string().uuid(),
});

const bookingViewSchema = z.object({
  id: z.string().uuid(),
  eventId: z.string().uuid(),
  eventTitle: z.string(),
  eventStartsAt: z.string(),
  seatId: z.string().uuid(),
  section: z.string(),
  row: z.string(),
  number: z.number().int(),
  priceCents: z.number().int(),
  status: z.enum(['PENDING', 'CONFIRMED', 'EXPIRED', 'FAILED']),
  expiresAt: z.string(),
  createdAt: z.string(),
  serverTime: z.string(),
});

export function extractIdempotencyKey(
  headers: Record<string, string | string[] | undefined>,
): string {
  const raw = headers['idempotency-key'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val || val.trim().length === 0 || val.trim().length > 128) {
    throw new BadRequestError(
      'Missing or invalid Idempotency-Key header (1-128 chars)',
      'MISSING_IDEMPOTENCY_KEY',
    );
  }
  return val.trim();
}

export function registerBookingRoutes(
  app: FastifyInstance,
  bookingService: BookingService,
  env: Env,
  rateLimiter?: RateLimiter,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(env);
  const holdPreHandlers = rateLimiter
    ? [authenticate, rateLimiter.bookingPreHandler('hold')]
    : [authenticate];

  typed.post(
    '/events/:eventId/holds',
    {
      preHandler: holdPreHandlers,
      schema: {
        params: holdParamsSchema,
        body: holdBodySchema,
      },
    },
    async (request, reply) => {
      const idempotencyKey = extractIdempotencyKey(request.headers);
      const requestHash = computeRequestHash({
        method: request.method,
        pathParams: request.params,
        query: request.query as Record<string, unknown>,
        body: request.body,
      });

      const result = await bookingService.holdSeat({
        userId: request.authUser!.id,
        eventId: request.params.eventId,
        seatId: request.body.seatId,
        idempotencyKey,
        requestHash,
      });

      return reply.code(result.statusCode).send(result.body);
    },
  );

  typed.get(
    '/bookings',
    {
      preHandler: [authenticate],
      schema: {
        response: {
          200: z.object({ bookings: z.array(bookingViewSchema) }),
        },
      },
    },
    async (request) => {
      const bookings = await bookingService.listUserBookings(request.authUser!.id);
      return { bookings };
    },
  );

  typed.get(
    '/bookings/:bookingId',
    {
      preHandler: [authenticate],
      schema: {
        params: z.object({ bookingId: z.string().uuid() }),
        response: {
          200: z.object({ booking: bookingViewSchema }),
        },
      },
    },
    async (request) => {
      const booking = await bookingService.getUserBooking(
        request.authUser!.id,
        request.params.bookingId,
      );
      return { booking };
    },
  );
}

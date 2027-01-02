import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import type { EventsService } from '../../services/events.service.js';
import { createAuthenticateHook, requireRole } from '../plugins/auth.js';

const createEventBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).default(''),
  startsAt: z.string().datetime({ offset: true }),
  sections: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(50),
        rows: z.number().int().min(1).max(100),
        seatsPerRow: z.number().int().min(1).max(200),
        priceCents: z.number().int().min(0).max(10_000_000),
      }),
    )
    .min(1)
    .max(50),
});

const eventDetailSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  description: z.string(),
  startsAt: z.string(),
  createdAt: z.string(),
});

const eventSummarySchema = eventDetailSchema.extend({
  totalSeats: z.number().int(),
  availableSeats: z.number().int(),
});

const seatSnapshotSchema = z.object({
  id: z.string().uuid(),
  section: z.string(),
  row: z.string(),
  number: z.number().int(),
  priceCents: z.number().int(),
  status: z.enum(['AVAILABLE', 'HELD', 'BOOKED']),
  version: z.number().int(),
  expiresAt: z.string().nullable(),
});

export function registerEventRoutes(
  app: FastifyInstance,
  eventsService: EventsService,
  env: Env,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(env);
  const requireAdmin = requireRole('admin');

  typed.get(
    '/events',
    {
      schema: {
        response: {
          200: z.object({ events: z.array(eventSummarySchema) }),
        },
      },
    },
    async () => {
      const events = await eventsService.listEvents();
      return { events };
    },
  );

  typed.get(
    '/events/:eventId',
    {
      schema: {
        params: z.object({
          eventId: z.string().uuid(),
        }),
        response: {
          200: z.object({
            event: eventDetailSchema,
            seats: z.array(seatSnapshotSchema),
            serverTime: z.string(),
          }),
        },
      },
    },
    async (request) => {
      return eventsService.getEventWithSeats(request.params.eventId);
    },
  );

  typed.post(
    '/admin/events',
    {
      preHandler: [authenticate, requireAdmin],
      schema: {
        body: createEventBodySchema,
        response: {
          201: z.object({
            event: eventDetailSchema,
            seatCount: z.number().int(),
          }),
        },
      },
    },
    async (request, reply) => {
      const result = await eventsService.createEvent(request.authUser!.id, request.body);
      return reply.code(201).send(result);
    },
  );
}

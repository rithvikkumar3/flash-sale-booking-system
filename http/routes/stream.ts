import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { SeatChangeEvent, SeatStreamHub } from '../../providers/cache/seat-pubsub.js';
import type { EventsService } from '../../services/events.service.js';

export function registerEventStreamRoutes(
  app: FastifyInstance,
  eventsService: EventsService,
  seatStreamHub: SeatStreamHub,
  heartbeatMs = 15_000,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const activeCleanups = new Set<() => Promise<void>>();

  app.addHook('onClose', async () => {
    const cleanups = Array.from(activeCleanups);
    await Promise.all(cleanups.map((fn) => fn()));
  });

  typed.get(
    '/events/:eventId/stream',
    {
      schema: {
        params: z.object({
          eventId: z.string().uuid(),
        }),
      },
    },
    async (request, reply) => {
      const { eventId } = request.params;
      const buffered: SeatChangeEvent[] = [];
      let buffering = true;
      let closed = false;
      const sentVersionBySeat = new Map<string, number>();

      const writeSse = (eventName: string, data: unknown) => {
        if (closed || reply.raw.writableEnded || reply.raw.destroyed) return;
        reply.raw.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      const forwardIfNewer = (msg: SeatChangeEvent) => {
        const lastVersion = sentVersionBySeat.get(msg.seatId) ?? 0;
        if (msg.version <= lastVersion) return;
        sentVersionBySeat.set(msg.seatId, msg.version);
        // SSE carries only seat ID, status, version, and expiresAt
        writeSse('seat', {
          seatId: msg.seatId,
          status: msg.status,
          version: msg.version,
          expiresAt: msg.expiresAt,
        });
      };

      // 1. Subscribe FIRST and buffer messages before reading snapshot
      const unsubscribe = await seatStreamHub.subscribe(eventId, (msg) => {
        if (closed) return;
        if (buffering) {
          buffered.push(msg);
        } else {
          forwardIfNewer(msg);
        }
      });

      let snapshot: Awaited<ReturnType<EventsService['getEventWithSeats']>>;
      try {
        // 2. Fetch current snapshot (throws NotFoundError if event does not exist)
        snapshot = await eventsService.getEventWithSeats(eventId);
      } catch (err) {
        await unsubscribe();
        throw err;
      }

      for (const seat of snapshot.seats) {
        sentVersionBySeat.set(seat.id, seat.version);
      }

      // 3. Upgrade response to SSE stream
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'x-request-id': request.id,
      });

      // 4. Send initial snapshot
      writeSse('snapshot', {
        serverTime: snapshot.serverTime,
        seats: snapshot.seats.map((s) => ({
          id: s.id,
          section: s.section,
          row: s.row,
          number: s.number,
          priceCents: s.priceCents,
          status: s.status,
          version: s.version,
          expiresAt: s.expiresAt,
        })),
      });

      // 5. Flush buffered messages (strictly per-seat version check)
      buffering = false;
      for (const msg of buffered) {
        forwardIfNewer(msg);
      }
      buffered.length = 0;

      const heartbeatTimer = setInterval(() => {
        if (closed || reply.raw.writableEnded || reply.raw.destroyed) return;
        reply.raw.write(': heartbeat\n\n');
      }, heartbeatMs);
      heartbeatTimer.unref();

      const cleanup = async () => {
        if (closed) return;
        closed = true;
        activeCleanups.delete(cleanup);
        clearInterval(heartbeatTimer);
        await unsubscribe();
        if (!reply.raw.writableEnded && !reply.raw.destroyed) {
          reply.raw.end();
        }
      };

      activeCleanups.add(cleanup);
      request.raw.on('close', () => {
        void cleanup();
      });
      reply.raw.on('error', () => {
        void cleanup();
      });
    },
  );
}

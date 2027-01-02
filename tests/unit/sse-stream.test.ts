import { afterEach, describe, expect, it } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { buildServer } from '../../http/server.js';
import type { SeatChangeListener, SeatStreamHub } from '../../providers/cache/seat-pubsub.js';
import type { EventsService } from '../../services/events.service.js';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  PORT: '3000',
  APP_BASE_URL: 'http://localhost:3000',
  RUN_MODE: 'all',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/flashsale',
  REDIS_URL: 'redis://localhost:6379',
  RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
  JWT_SECRET: 'super-secret-test-jwt-key-at-least-32-bytes',
  PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
  EMAIL_PROVIDER: 'smtp',
  EMAIL_FROM: 'tickets@flashsale.local',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
});

describe('Phase 7 SSE live seat stream unit tests', () => {
  let app: Awaited<ReturnType<typeof buildServer>> | null = null;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  it('subscribes before snapshot, buffers messages, and compares versions per seat', async () => {
    const seatA = '11111111-1111-4111-8111-111111111111';
    const seatB = '22222222-2222-4222-8222-222222222222';
    const eventId = '33333333-3333-4333-8333-333333333333';

    let activeListener: SeatChangeListener | null = null;
    const mockHub: SeatStreamHub = {
      subscribe: (_eid, listener) => {
        activeListener = listener;
        return Promise.resolve(() => {
          activeListener = null;
          return Promise.resolve();
        });
      },
      close: () => Promise.resolve(),
    };

    const mockEventsService = {
      listEvents: () => Promise.resolve([]),
      createEvent: () => Promise.reject(new Error('unused')),
      getEventWithSeats: async () => {
        // Emit concurrent pub/sub updates WHILE snapshot query is in flight
        activeListener?.({
          seatId: seatA,
          status: 'HELD',
          version: 2,
          expiresAt: '2027-01-02T00:05:00Z',
        });
        activeListener?.({
          seatId: seatA,
          status: 'HELD',
          version: 3,
          expiresAt: '2027-01-02T00:05:00Z',
        });
        activeListener?.({ seatId: seatB, status: 'AVAILABLE', version: 4, expiresAt: null });
        activeListener?.({ seatId: seatB, status: 'BOOKED', version: 6, expiresAt: null });

        return Promise.resolve({
          event: {
            id: eventId,
            title: 'SSE Event',
            description: '',
            startsAt: '2027-05-01T19:00:00Z',
            createdAt: '2027-01-01T00:00:00Z',
          },
          seats: [
            {
              id: seatA,
              section: 'A',
              row: '1',
              number: 1,
              priceCents: 5000,
              status: 'AVAILABLE' as const,
              version: 2,
              expiresAt: null,
            },
            {
              id: seatB,
              section: 'A',
              row: '1',
              number: 2,
              priceCents: 5000,
              status: 'HELD' as const,
              version: 5,
              expiresAt: '2027-01-02T00:05:00Z',
            },
          ],
          serverTime: '2027-01-02T00:00:00Z',
        });
      },
    } as unknown as EventsService;

    app = await buildServer({
      env: testEnv,
      readiness: {
        checkDb: () => Promise.resolve(true),
        checkRedis: () => Promise.resolve(true),
        checkRabbitMq: () => Promise.resolve(true),
      },
      eventsService: mockEventsService,
      seatStreamHub: mockHub,
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    const res = await fetch(`${address}/events/${eventId}/stream`, { signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const decoder = new TextDecoder();
    let collected = '';
    while (!collected.includes(`"seatId":"${seatB}"`)) {
      const chunk = await reader.read();
      if (chunk.done) break;
      collected += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();

    const seatFrames = collected
      .split('\n\n')
      .filter((frame) => frame.startsWith('event: seat\n'))
      .map((frame) => {
        const dataLine = frame.split('\n').find((l) => l.startsWith('data: '))!;
        return JSON.parse(dataLine.slice('data: '.length)) as {
          seatId: string;
          status: string;
          version: number;
          expiresAt: string | null;
        };
      });

    // Seat A v3 (<= snapshotMaxVersion 5, > seatA v2) MUST be forwarded; Seat A v2 & Seat B v4 ignored!
    expect(seatFrames).toEqual([
      { seatId: seatA, status: 'HELD', version: 3, expiresAt: '2027-01-02T00:05:00Z' },
      { seatId: seatB, status: 'BOOKED', version: 6, expiresAt: null },
    ]);
  });
});

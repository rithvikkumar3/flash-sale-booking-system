import crypto from 'node:crypto';
import type { Pool } from 'pg';
import { BadRequestError, NotFoundError } from '../http/errors.js';
import type { CachedEventSummary, EventsCache } from '../providers/cache/events-cache.js';

export interface SeatSectionInput {
  name: string;
  rows: number;
  seatsPerRow: number;
  priceCents: number;
}

export interface CreateEventInput {
  title: string;
  description: string;
  startsAt: string;
  sections: SeatSectionInput[];
}

export interface EventDetail {
  id: string;
  title: string;
  description: string;
  startsAt: string;
  createdAt: string;
}

export interface SeatSnapshotItem {
  id: string;
  section: string;
  row: string;
  number: number;
  priceCents: number;
  status: 'AVAILABLE' | 'HELD' | 'BOOKED';
  version: number;
  expiresAt: string | null;
}

export interface EventWithSeatsResult {
  event: EventDetail;
  seats: SeatSnapshotItem[];
  serverTime: string;
}

export class EventsService {
  private readonly pool: Pool;
  private readonly cache: EventsCache;

  constructor(pool: Pool, cache: EventsCache) {
    this.pool = pool;
    this.cache = cache;
  }

  async createEvent(
    adminUserId: string,
    input: CreateEventInput,
  ): Promise<{ event: EventDetail; seatCount: number }> {
    const normalizedSections = input.sections.map((s) => ({
      ...s,
      name: s.name.trim(),
    }));
    const uniqueNames = new Set(normalizedSections.map((s) => s.name));
    if (uniqueNames.size !== normalizedSections.length) {
      throw new BadRequestError('Duplicate section names are not allowed', 'DUPLICATE_SECTION');
    }

    const totalSeats = normalizedSections.reduce((acc, s) => acc + s.rows * s.seatsPerRow, 0);
    if (totalSeats < 1 || totalSeats > 10000) {
      throw new BadRequestError('Total seats must be between 1 and 10000', 'INVALID_SEAT_COUNT');
    }

    const eventId = crypto.randomUUID();
    const seatIds: string[] = [];
    const seatSections: string[] = [];
    const seatRows: string[] = [];
    const seatNumbers: number[] = [];
    const seatPrices: number[] = [];

    for (const sec of normalizedSections) {
      for (let r = 1; r <= sec.rows; r += 1) {
        for (let n = 1; n <= sec.seatsPerRow; n += 1) {
          seatIds.push(crypto.randomUUID());
          seatSections.push(sec.name);
          seatRows.push(String(r));
          seatNumbers.push(n);
          seatPrices.push(sec.priceCents);
        }
      }
    }

    const client = await this.pool.connect();
    let createdEvent: EventDetail;
    try {
      await client.query('BEGIN');

      const eventRes = await client.query<{
        id: string;
        title: string;
        description: string;
        starts_at: Date;
        created_at: Date;
      }>(
        `INSERT INTO events (id, title, description, starts_at, created_by)
         VALUES ($1, $2, $3, $4::timestamptz, $5)
         RETURNING id, title, description, starts_at, created_at`,
        [eventId, input.title.trim(), input.description.trim(), input.startsAt, adminUserId],
      );
      const row = eventRes.rows[0]!;
      createdEvent = {
        id: row.id,
        title: row.title,
        description: row.description,
        startsAt: row.starts_at.toISOString(),
        createdAt: row.created_at.toISOString(),
      };

      await client.query(
        `INSERT INTO seats (id, event_id, section, row, number, price_cents, status, version)
         SELECT s_id, $1::uuid, s_sec, s_row, s_num, s_price, 'AVAILABLE'::"SeatStatus", 1
         FROM UNNEST($2::uuid[], $3::text[], $4::text[], $5::int4[], $6::int4[])
           AS t(s_id, s_sec, s_row, s_num, s_price)`,
        [eventId, seatIds, seatSections, seatRows, seatNumbers, seatPrices],
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    await this.cache.invalidateEventList();
    return { event: createdEvent, seatCount: totalSeats };
  }

  async listEvents(): Promise<CachedEventSummary[]> {
    const cached = await this.cache.getEventList();
    if (cached) return cached;

    const res = await this.pool.query<{
      id: string;
      title: string;
      description: string;
      starts_at: Date;
      created_at: Date;
      total_seats: string;
      available_seats: string;
    }>(
      `SELECT e.id, e.title, e.description, e.starts_at, e.created_at,
              COUNT(s.id)::text AS total_seats,
              COUNT(s.id) FILTER (
                WHERE s.status = 'AVAILABLE'
                   OR (s.status = 'HELD' AND s.held_until <= now())
              )::text AS available_seats
       FROM events e
       LEFT JOIN seats s ON s.event_id = e.id
       GROUP BY e.id
       ORDER BY e.starts_at ASC, e.created_at DESC`,
    );

    const events: CachedEventSummary[] = res.rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      startsAt: r.starts_at.toISOString(),
      createdAt: r.created_at.toISOString(),
      totalSeats: Number(r.total_seats),
      availableSeats: Number(r.available_seats),
    }));

    await this.cache.setEventList(events);
    return events;
  }

  async getEventWithSeats(eventId: string): Promise<EventWithSeatsResult> {
    const eventRes = await this.pool.query<{
      id: string;
      title: string;
      description: string;
      starts_at: Date;
      created_at: Date;
      server_time: Date;
    }>(
      `SELECT id, title, description, starts_at, created_at, now() AS server_time
       FROM events
       WHERE id = $1`,
      [eventId],
    );

    const eventRow = eventRes.rows[0];
    if (!eventRow) {
      throw new NotFoundError('Event not found', 'EVENT_NOT_FOUND');
    }

    const seatsRes = await this.pool.query<{
      id: string;
      section: string;
      row: string;
      number: number;
      price_cents: number;
      status: 'AVAILABLE' | 'HELD' | 'BOOKED';
      version: number;
      held_until: Date | null;
    }>(
      `SELECT id, section, row, number, price_cents, status, version, held_until
       FROM seats
       WHERE event_id = $1
       ORDER BY section ASC, length(row) ASC, row ASC, number ASC`,
      [eventId],
    );

    return {
      event: {
        id: eventRow.id,
        title: eventRow.title,
        description: eventRow.description,
        startsAt: eventRow.starts_at.toISOString(),
        createdAt: eventRow.created_at.toISOString(),
      },
      seats: seatsRes.rows.map((s) => ({
        id: s.id,
        section: s.section,
        row: s.row,
        number: s.number,
        priceCents: s.price_cents,
        status: s.status,
        version: s.version,
        expiresAt: s.held_until ? s.held_until.toISOString() : null,
      })),
      serverTime: eventRow.server_time.toISOString(),
    };
  }
}

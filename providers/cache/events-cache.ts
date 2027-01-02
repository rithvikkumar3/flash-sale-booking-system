import type { Redis } from 'ioredis';
import type { Logger } from 'pino';

export interface CachedEventSummary {
  id: string;
  title: string;
  description: string;
  startsAt: string;
  createdAt: string;
  totalSeats: number;
  availableSeats: number;
}

export interface EventsCache {
  getEventList: () => Promise<CachedEventSummary[] | null>;
  setEventList: (events: CachedEventSummary[]) => Promise<void>;
  invalidateEventList: () => Promise<void>;
}

const EVENTS_LIST_KEY = 'events:list:v1';
const EVENTS_LIST_TTL_SECONDS = 30;

export function createRedisEventsCache(redis: Redis, logger: Logger): EventsCache {
  return {
    getEventList: async () => {
      try {
        const raw = await redis.get(EVENTS_LIST_KEY);
        if (!raw) return null;
        return JSON.parse(raw) as CachedEventSummary[];
      } catch (err) {
        logger.warn({ err }, 'Redis getEventList failed; falling back to database');
        return null;
      }
    },

    setEventList: async (events: CachedEventSummary[]) => {
      try {
        await redis.set(EVENTS_LIST_KEY, JSON.stringify(events), 'EX', EVENTS_LIST_TTL_SECONDS);
      } catch (err) {
        logger.warn({ err }, 'Redis setEventList failed');
      }
    },

    invalidateEventList: async () => {
      try {
        await redis.del(EVENTS_LIST_KEY);
      } catch (err) {
        logger.warn({ err }, 'Redis invalidateEventList failed');
      }
    },
  };
}

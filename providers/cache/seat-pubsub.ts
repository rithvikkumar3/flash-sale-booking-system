import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { SeatStatus } from '../../services/state-machine.js';

export interface SeatChangeEvent {
  seatId: string;
  status: SeatStatus;
  version: number;
  expiresAt: string | null;
}

export interface SeatPubSub {
  publishSeatChange: (eventId: string, change: SeatChangeEvent) => Promise<void>;
  channelForEvent: (eventId: string) => string;
}

export type SeatChangeListener = (change: SeatChangeEvent) => void;

export interface SeatStreamHub {
  subscribe: (eventId: string, listener: SeatChangeListener) => Promise<() => Promise<void>>;
  close: () => Promise<void>;
}

export function seatEventChannel(eventId: string): string {
  return `seats:event:${eventId}`;
}

export function createRedisSeatPubSub(redis: Redis, logger: Logger): SeatPubSub {
  return {
    channelForEvent: seatEventChannel,
    publishSeatChange: async (eventId: string, change: SeatChangeEvent) => {
      try {
        await redis.publish(seatEventChannel(eventId), JSON.stringify(change));
      } catch (err) {
        logger.warn({ err, eventId, seatId: change.seatId }, 'Failed to publish seat change');
      }
    },
  };
}

export function createSeatStreamHub(redis: Redis, logger: Logger): SeatStreamHub {
  let subscriber: Redis | null = null;
  const listenersByChannel = new Map<string, Set<SeatChangeListener>>();
  let closed = false;

  function ensureSubscriber(): Redis {
    if (subscriber) return subscriber;

    const sub = redis.duplicate({
      lazyConnect: false,
      enableOfflineQueue: true,
      maxRetriesPerRequest: null,
    });

    sub.on('error', (err: Error) => {
      logger.warn({ err: err.message }, 'Redis SSE subscriber error');
    });

    sub.on('ready', () => {
      const channels = Array.from(listenersByChannel.keys());
      if (channels.length > 0) {
        void sub.subscribe(...channels).catch((err: unknown) => {
          logger.warn({ err }, 'Failed to re-subscribe SSE channels after Redis reconnect');
        });
      }
    });

    sub.on('message', (channel: string, rawMessage: string) => {
      const listeners = listenersByChannel.get(channel);
      if (!listeners || listeners.size === 0) return;

      try {
        const parsed = JSON.parse(rawMessage) as SeatChangeEvent;
        for (const listener of listeners) {
          listener(parsed);
        }
      } catch (err) {
        logger.warn({ err, channel }, 'Malformed seat pub/sub payload');
      }
    });

    subscriber = sub;
    return sub;
  }

  return {
    subscribe: async (eventId: string, listener: SeatChangeListener) => {
      if (closed) {
        throw new Error('SeatStreamHub is closed');
      }
      const channel = seatEventChannel(eventId);
      const sub = ensureSubscriber();

      let set = listenersByChannel.get(channel);
      const isFirst = !set || set.size === 0;
      if (!set) {
        set = new Set();
        listenersByChannel.set(channel, set);
      }
      set.add(listener);

      if (isFirst) {
        await sub.subscribe(channel);
      }

      let unsubscribed = false;
      return async () => {
        if (unsubscribed) return;
        unsubscribed = true;

        const currentSet = listenersByChannel.get(channel);
        if (!currentSet) return;
        currentSet.delete(listener);
        if (currentSet.size === 0) {
          listenersByChannel.delete(channel);
          if (subscriber && !closed) {
            await subscriber.unsubscribe(channel).catch(() => undefined);
          }
        }
      };
    },

    close: async () => {
      closed = true;
      listenersByChannel.clear();
      if (subscriber) {
        try {
          await subscriber.quit();
        } catch {
          subscriber.disconnect();
        } finally {
          subscriber = null;
        }
      }
    },
  };
}

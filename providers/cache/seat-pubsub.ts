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

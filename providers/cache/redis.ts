import { Redis } from 'ioredis';
import type { Logger } from 'pino';

export interface RedisClientWrapper {
  client: Redis;
  ping: () => Promise<boolean>;
  disconnect: () => Promise<void>;
}

export function createRedisClient(redisUrl: string, logger: Logger): RedisClientWrapper {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    lazyConnect: false,
    retryStrategy(times) {
      const delay = Math.min(times * 200, 5000);
      return delay;
    },
  });

  client.on('error', (err: Error) => {
    logger.warn({ err: err.message }, 'Redis client error');
  });

  client.on('reconnecting', () => {
    logger.info('Redis client reconnecting');
  });

  return {
    client,
    ping: async () => {
      try {
        const res = await client.ping();
        return res === 'PONG';
      } catch {
        return false;
      }
    },
    disconnect: async () => {
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    },
  };
}

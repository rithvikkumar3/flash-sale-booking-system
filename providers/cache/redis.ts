import { Redis } from 'ioredis';
import type { Logger } from 'pino';

export interface RedisClientWrapper {
  client: Redis;
  ping: () => Promise<boolean>;
  disconnect: () => Promise<void>;
}

export function createRedisClient(redisUrl: string, logger: Logger): RedisClientWrapper {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 1500,
    commandTimeout: 1000,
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
        if (client.status === 'connecting' || client.status === 'wait') {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              cleanup();
              reject(new Error('Redis connect timeout'));
            }, 1000);
            const onReady = () => {
              cleanup();
              resolve();
            };
            const onError = (err: Error) => {
              cleanup();
              reject(err);
            };
            const cleanup = () => {
              clearTimeout(timer);
              client.off('ready', onReady);
              client.off('error', onError);
            };
            client.once('ready', onReady);
            client.once('error', onError);
          });
        }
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

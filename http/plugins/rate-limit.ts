import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { Env } from '../../config/env.js';
import { TooManyRequestsError } from '../errors.js';

const FIXED_WINDOW_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { current, ttl }
`;

interface MemoryEntry {
  count: number;
  resetAtMs: number;
}

export interface RateLimiter {
  authPreHandler: (
    routeKey: string,
  ) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  bookingPreHandler: (
    routeKey: string,
  ) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

export function createRateLimiter(deps: {
  redis: Redis | null;
  env: Env;
  logger: Logger;
}): RateLimiter {
  const { redis, env, logger } = deps;
  const memoryBuckets = new Map<string, MemoryEntry>();

  function consumeMemory(key: string): { count: number; retryAfterSeconds: number } {
    const now = Date.now();
    if (memoryBuckets.size > 5000) {
      for (const [k, entry] of memoryBuckets.entries()) {
        if (entry.resetAtMs <= now) {
          memoryBuckets.delete(k);
        }
      }
    }

    const existing = memoryBuckets.get(key);
    if (!existing || existing.resetAtMs <= now) {
      memoryBuckets.set(key, {
        count: 1,
        resetAtMs: now + env.RATE_LIMIT_WINDOW_SECONDS * 1000,
      });
      return { count: 1, retryAfterSeconds: env.RATE_LIMIT_WINDOW_SECONDS };
    }

    existing.count += 1;
    const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000));
    return { count: existing.count, retryAfterSeconds };
  }

  async function consumeRedis(key: string): Promise<{ count: number; retryAfterSeconds: number }> {
    if (!redis) {
      throw new Error('Redis client unavailable');
    }
    const raw = (await redis.eval(
      FIXED_WINDOW_LUA,
      1,
      key,
      String(env.RATE_LIMIT_WINDOW_SECONDS),
    )) as [number | string, number | string];
    const count = Number(raw[0]);
    const ttl = Math.max(1, Number(raw[1]));
    return { count, retryAfterSeconds: ttl };
  }

  function applyHeaders(reply: FastifyReply, count: number, retryAfterSeconds: number): void {
    const remaining = Math.max(0, env.RATE_LIMIT_MAX - count);
    reply.header('X-RateLimit-Limit', String(env.RATE_LIMIT_MAX));
    reply.header('X-RateLimit-Remaining', String(remaining));
    reply.header('X-RateLimit-Reset', String(retryAfterSeconds));
  }

  return {
    authPreHandler: (routeKey: string) => {
      return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
        if (!env.RATE_LIMIT_ENABLED) return;
        const key = `rl:auth:${routeKey}:${request.ip}`;

        let result: { count: number; retryAfterSeconds: number };
        try {
          result = await consumeRedis(key);
        } catch (err) {
          logger.warn(
            { err, routeKey },
            'Redis rate limit failed on auth; using in-memory fallback',
          );
          result = consumeMemory(key);
        }

        applyHeaders(reply, result.count, result.retryAfterSeconds);
        if (result.count > env.RATE_LIMIT_MAX) {
          throw new TooManyRequestsError(result.retryAfterSeconds);
        }
      };
    },

    bookingPreHandler: (routeKey: string) => {
      return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
        if (!env.RATE_LIMIT_ENABLED) return;
        const actor = request.authUser?.id ?? request.ip;
        const key = `rl:booking:${routeKey}:${actor}`;

        let result: { count: number; retryAfterSeconds: number };
        try {
          result = await consumeRedis(key);
        } catch (err) {
          logger.warn({ err, routeKey }, 'Redis rate limit failed on booking; failing open');
          return;
        }

        applyHeaders(reply, result.count, result.retryAfterSeconds);
        if (result.count > env.RATE_LIMIT_MAX) {
          throw new TooManyRequestsError(result.retryAfterSeconds);
        }
      };
    },
  };
}

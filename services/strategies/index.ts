import type { Env } from '../../config/env.js';
import { ConditionalBookingStrategy } from './conditional.js';
import { NaiveBookingStrategy } from './naive.js';
import { OptimisticBookingStrategy } from './optimistic.js';
import { PessimisticBookingStrategy } from './pessimistic.js';
import type { BookingStrategy } from './types.js';

export function createBookingStrategy(env: Env): BookingStrategy {
  switch (env.BOOKING_STRATEGY) {
    case 'conditional':
      return new ConditionalBookingStrategy();
    case 'pessimistic':
      return new PessimisticBookingStrategy();
    case 'optimistic':
      return new OptimisticBookingStrategy();
    case 'naive':
      return new NaiveBookingStrategy(env.NAIVE_DELAY_MS);
  }
}

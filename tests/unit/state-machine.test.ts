import { describe, expect, it } from 'vitest';
import {
  InvalidStateTransitionError,
  assertBookingTransition,
  assertPaymentTransition,
  assertSeatTransition,
} from '../../services/state-machine.js';

describe('Phase 3 state machine transitions', () => {
  it('allows every valid seat transition and rejects disallowed ones', () => {
    expect(assertSeatTransition('AVAILABLE', 'HELD')).toBe('HELD');
    expect(assertSeatTransition('AVAILABLE', 'BOOKED')).toBe('BOOKED');
    expect(assertSeatTransition('HELD', 'HELD')).toBe('HELD');
    expect(assertSeatTransition('HELD', 'AVAILABLE')).toBe('AVAILABLE');
    expect(assertSeatTransition('HELD', 'BOOKED')).toBe('BOOKED');

    expect(() => assertSeatTransition('AVAILABLE', 'AVAILABLE')).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertSeatTransition('BOOKED', 'AVAILABLE')).toThrow(InvalidStateTransitionError);
    expect(() => assertSeatTransition('BOOKED', 'HELD')).toThrow(InvalidStateTransitionError);
    expect(() => assertSeatTransition('BOOKED', 'BOOKED')).toThrow(InvalidStateTransitionError);
  });

  it('allows every valid booking transition and rejects disallowed ones', () => {
    expect(assertBookingTransition('PENDING', 'CONFIRMED')).toBe('CONFIRMED');
    expect(assertBookingTransition('PENDING', 'EXPIRED')).toBe('EXPIRED');
    expect(assertBookingTransition('PENDING', 'FAILED')).toBe('FAILED');
    expect(assertBookingTransition('EXPIRED', 'CONFIRMED')).toBe('CONFIRMED');
    expect(assertBookingTransition('FAILED', 'CONFIRMED')).toBe('CONFIRMED');

    expect(() => assertBookingTransition('CONFIRMED', 'EXPIRED')).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertBookingTransition('CONFIRMED', 'FAILED')).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertBookingTransition('EXPIRED', 'FAILED')).toThrow(InvalidStateTransitionError);
    expect(() => assertBookingTransition('FAILED', 'EXPIRED')).toThrow(InvalidStateTransitionError);
    expect(() => assertBookingTransition('EXPIRED', 'PENDING')).toThrow(
      InvalidStateTransitionError,
    );
  });

  it('allows every valid payment transition and rejects downgrades', () => {
    expect(assertPaymentTransition('INITIATED', 'SUCCEEDED')).toBe('SUCCEEDED');
    expect(assertPaymentTransition('INITIATED', 'FAILED')).toBe('FAILED');
    expect(assertPaymentTransition('FAILED', 'SUCCEEDED')).toBe('SUCCEEDED');
    expect(assertPaymentTransition('SUCCEEDED', 'REFUND_PENDING')).toBe('REFUND_PENDING');
    expect(assertPaymentTransition('REFUND_PENDING', 'REFUNDED')).toBe('REFUNDED');
    expect(assertPaymentTransition('REFUND_PENDING', 'REFUND_FAILED')).toBe('REFUND_FAILED');

    expect(() => assertPaymentTransition('SUCCEEDED', 'FAILED')).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertPaymentTransition('REFUNDED', 'SUCCEEDED')).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertPaymentTransition('REFUND_FAILED', 'REFUNDED')).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertPaymentTransition('INITIATED', 'REFUND_PENDING')).toThrow(
      InvalidStateTransitionError,
    );
  });
});

import { ConflictError } from '../http/errors.js';

export type SeatStatus = 'AVAILABLE' | 'HELD' | 'BOOKED';
export type BookingStatus = 'PENDING' | 'CONFIRMED' | 'EXPIRED' | 'FAILED';
export type PaymentStatus =
  'INITIATED' | 'SUCCEEDED' | 'FAILED' | 'REFUND_PENDING' | 'REFUNDED' | 'REFUND_FAILED';

const ALLOWED_SEAT_TRANSITIONS: Record<SeatStatus, ReadonlySet<SeatStatus>> = {
  AVAILABLE: new Set<SeatStatus>(['HELD', 'BOOKED']),
  HELD: new Set<SeatStatus>(['HELD', 'AVAILABLE', 'BOOKED']),
  BOOKED: new Set<SeatStatus>(),
};

const ALLOWED_BOOKING_TRANSITIONS: Record<BookingStatus, ReadonlySet<BookingStatus>> = {
  PENDING: new Set<BookingStatus>(['CONFIRMED', 'EXPIRED', 'FAILED']),
  EXPIRED: new Set<BookingStatus>(['CONFIRMED']),
  FAILED: new Set<BookingStatus>(['CONFIRMED']),
  CONFIRMED: new Set<BookingStatus>(),
};

const ALLOWED_PAYMENT_TRANSITIONS: Record<PaymentStatus, ReadonlySet<PaymentStatus>> = {
  INITIATED: new Set<PaymentStatus>(['SUCCEEDED', 'FAILED']),
  FAILED: new Set<PaymentStatus>(['SUCCEEDED']),
  SUCCEEDED: new Set<PaymentStatus>(['REFUND_PENDING']),
  REFUND_PENDING: new Set<PaymentStatus>(['REFUNDED', 'REFUND_FAILED']),
  REFUNDED: new Set<PaymentStatus>(),
  REFUND_FAILED: new Set<PaymentStatus>(),
};

export class InvalidStateTransitionError extends ConflictError {
  constructor(entity: string, from: string, to: string) {
    super(`Invalid ${entity} state transition: ${from} -> ${to}`, 'INVALID_STATE_TRANSITION', {
      entity,
      from,
      to,
    });
  }
}

export function canTransitionSeat(from: SeatStatus, to: SeatStatus): boolean {
  return ALLOWED_SEAT_TRANSITIONS[from].has(to);
}

export function assertSeatTransition(from: SeatStatus, to: SeatStatus): SeatStatus {
  if (!canTransitionSeat(from, to)) {
    throw new InvalidStateTransitionError('seat', from, to);
  }
  return to;
}

export function canTransitionBooking(from: BookingStatus, to: BookingStatus): boolean {
  return ALLOWED_BOOKING_TRANSITIONS[from].has(to);
}

export function assertBookingTransition(from: BookingStatus, to: BookingStatus): BookingStatus {
  if (!canTransitionBooking(from, to)) {
    throw new InvalidStateTransitionError('booking', from, to);
  }
  return to;
}

export function canTransitionPayment(from: PaymentStatus, to: PaymentStatus): boolean {
  return ALLOWED_PAYMENT_TRANSITIONS[from].has(to);
}

export function assertPaymentTransition(from: PaymentStatus, to: PaymentStatus): PaymentStatus {
  if (!canTransitionPayment(from, to)) {
    throw new InvalidStateTransitionError('payment', from, to);
  }
  return to;
}

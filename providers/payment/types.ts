export interface CreatePaymentInput {
  paymentId: string;
  idempotencyKey: string;
  amountCents: number;
  metadata?: Record<string, string>;
}

export interface CreatePaymentResult {
  outcome: 'SUCCEEDED' | 'FAILED' | 'PENDING' | 'UNKNOWN';
  providerPaymentId?: string;
  errorMessage?: string;
}

export interface PaymentLookupResult {
  outcome: 'SUCCEEDED' | 'FAILED' | 'PENDING' | 'NOT_FOUND';
  providerPaymentId?: string;
  errorMessage?: string;
}

export interface RefundPaymentInput {
  paymentId: string;
  providerPaymentId: string | null;
  idempotencyKey: string;
  amountCents: number;
}

export interface RefundResult {
  outcome: 'SUCCEEDED' | 'FAILED' | 'PENDING';
  providerRefundId?: string;
  errorMessage?: string;
}

export interface RefundLookupResult {
  outcome: 'SUCCEEDED' | 'FAILED' | 'PENDING' | 'NOT_FOUND';
  providerRefundId?: string;
  errorMessage?: string;
}

export interface PaymentProvider {
  createPayment: (input: CreatePaymentInput) => Promise<CreatePaymentResult>;
  getPaymentStatus: (input: {
    paymentId: string;
    providerPaymentId?: string | null;
  }) => Promise<PaymentLookupResult>;
  refundPayment: (input: RefundPaymentInput) => Promise<RefundResult>;
  getRefundStatus: (idempotencyKey: string) => Promise<RefundLookupResult>;
}

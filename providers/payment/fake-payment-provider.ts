import crypto from 'node:crypto';
import type { Logger } from 'pino';
import type { Env } from '../../config/env.js';
import type {
  CreatePaymentInput,
  CreatePaymentResult,
  PaymentLookupResult,
  PaymentProvider,
  RefundLookupResult,
  RefundPaymentInput,
  RefundResult,
} from './types.js';

export interface FakePaymentRecord {
  paymentId: string;
  idempotencyKey: string;
  providerPaymentId: string;
  amountCents: number;
  status: 'SUCCEEDED' | 'FAILED' | 'PENDING';
  errorMessage?: string;
}

export interface FakeRefundRecord {
  idempotencyKey: string;
  paymentId: string;
  providerRefundId: string;
  amountCents: number;
  status: 'SUCCEEDED' | 'FAILED';
  errorMessage?: string;
}

export interface FakeProviderSimulationHooks {
  nextCreateOutcome?: 'SUCCEEDED' | 'FAILED' | 'PENDING' | 'UNKNOWN' | 'TIMEOUT';
  forceDropWebhookOnce?: boolean;
  forceDuplicateWebhookOnce?: boolean;
  nextRefundOutcome?: 'SUCCEEDED' | 'FAILED';
}

export function signPaymentWebhook(
  rawBody: string,
  secret: string,
  timestampMs = Date.now(),
): string {
  const payload = `${timestampMs}.${rawBody}`;
  const hmac = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `t=${timestampMs},v1=${hmac}`;
}

export function verifyPaymentWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  maxSkewMs = 5 * 60 * 1000,
): boolean {
  if (!signatureHeader) return false;
  const parts = Object.fromEntries(
    signatureHeader.split(',').map((segment) => {
      const idx = segment.indexOf('=');
      if (idx <= 0) return ['', ''];
      return [segment.slice(0, idx).trim(), segment.slice(idx + 1).trim()];
    }),
  );
  const tsRaw = parts['t'];
  const v1 = parts['v1'];
  if (!tsRaw || !v1) return false;

  const ts = Number(tsRaw);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > maxSkewMs) {
    return false;
  }

  const expected = crypto.createHmac('sha256', secret).update(`${tsRaw}.${rawBody}`).digest('hex');

  const expectedBuf = Buffer.from(expected, 'hex');
  const providedBuf = Buffer.from(v1, 'hex');
  if (expectedBuf.length !== providedBuf.length || expectedBuf.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

export type WebhookDispatcher = (
  url: string,
  rawBody: string,
  signature: string,
) => Promise<number>;

const defaultHttpDispatcher: WebhookDispatcher = async (url, rawBody, signature) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-payment-signature': signature,
    },
    body: rawBody,
  });
  return res.status;
};

export class FakePaymentProvider implements PaymentProvider {
  private readonly env: Env;
  private readonly logger: Logger;
  private readonly dispatcher: WebhookDispatcher;
  private readonly paymentsByIdem = new Map<string, FakePaymentRecord>();
  private readonly paymentsById = new Map<string, FakePaymentRecord>();
  private readonly paymentsByProviderId = new Map<string, FakePaymentRecord>();
  private readonly refundsByIdem = new Map<string, FakeRefundRecord>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private hooks: FakeProviderSimulationHooks = {};

  constructor(deps: { env: Env; logger: Logger; dispatcher?: WebhookDispatcher }) {
    this.env = deps.env;
    this.logger = deps.logger;
    this.dispatcher = deps.dispatcher ?? defaultHttpDispatcher;
  }

  setSimulationHooks(hooks: FakeProviderSimulationHooks): void {
    this.hooks = { ...hooks };
  }

  getPaymentRecord(paymentId: string): FakePaymentRecord | undefined {
    return this.paymentsById.get(paymentId);
  }

  /**
   * Allows tests to inject or overwrite a provider record directly (e.g. simulating
   * provider completion after a local crash or late authoritative confirmation).
   */
  upsertExternalRecord(record: FakePaymentRecord): void {
    this.paymentsByIdem.set(record.idempotencyKey, record);
    this.paymentsById.set(record.paymentId, record);
    this.paymentsByProviderId.set(record.providerPaymentId, record);
  }

  createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    const existing = this.paymentsByIdem.get(input.idempotencyKey);
    if (existing) {
      return Promise.resolve({
        outcome: existing.status,
        providerPaymentId: existing.providerPaymentId,
        ...(existing.errorMessage ? { errorMessage: existing.errorMessage } : {}),
      });
    }

    const forced = this.hooks.nextCreateOutcome;
    if (forced) {
      delete this.hooks.nextCreateOutcome;
    }

    if (forced === 'TIMEOUT' || forced === 'UNKNOWN') {
      return Promise.resolve({
        outcome: 'UNKNOWN',
        errorMessage: 'Simulated provider timeout/unknown result',
      });
    }

    const providerPaymentId = `fake_pay_${crypto.randomUUID()}`;
    let status: 'SUCCEEDED' | 'FAILED' | 'PENDING';
    if (forced) {
      status = forced;
    } else {
      status = Math.random() < this.env.FAKE_PAYMENT_FAILURE_RATE ? 'FAILED' : 'SUCCEEDED';
    }

    const record: FakePaymentRecord = {
      paymentId: input.paymentId,
      idempotencyKey: input.idempotencyKey,
      providerPaymentId,
      amountCents: input.amountCents,
      status,
      ...(status === 'FAILED' ? { errorMessage: 'Card declined by fake provider' } : {}),
    };

    this.paymentsByIdem.set(input.idempotencyKey, record);
    this.paymentsById.set(input.paymentId, record);
    this.paymentsByProviderId.set(providerPaymentId, record);

    if (status === 'SUCCEEDED' || status === 'FAILED') {
      this.scheduleWebhook(record);
    }

    return Promise.resolve({
      outcome: status,
      providerPaymentId,
      ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
    });
  }

  getPaymentStatus(input: {
    paymentId: string;
    providerPaymentId?: string | null;
  }): Promise<PaymentLookupResult> {
    const record =
      this.paymentsById.get(input.paymentId) ??
      (input.providerPaymentId
        ? this.paymentsByProviderId.get(input.providerPaymentId)
        : undefined);

    if (!record) {
      return Promise.resolve({ outcome: 'NOT_FOUND' });
    }

    return Promise.resolve({
      outcome: record.status,
      providerPaymentId: record.providerPaymentId,
      ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
    });
  }

  refundPayment(input: RefundPaymentInput): Promise<RefundResult> {
    const existing = this.refundsByIdem.get(input.idempotencyKey);
    if (existing) {
      return Promise.resolve({
        outcome: existing.status,
        providerRefundId: existing.providerRefundId,
        ...(existing.errorMessage ? { errorMessage: existing.errorMessage } : {}),
      });
    }

    const forced = this.hooks.nextRefundOutcome;
    if (forced) {
      delete this.hooks.nextRefundOutcome;
    }

    if (forced === 'FAILED') {
      return Promise.resolve({
        outcome: 'FAILED',
        errorMessage: 'Simulated transient refund failure',
      });
    }

    const providerRefundId = `fake_ref_${crypto.randomUUID()}`;
    const record: FakeRefundRecord = {
      idempotencyKey: input.idempotencyKey,
      paymentId: input.paymentId,
      providerRefundId,
      amountCents: input.amountCents,
      status: 'SUCCEEDED',
    };
    this.refundsByIdem.set(input.idempotencyKey, record);

    return Promise.resolve({
      outcome: 'SUCCEEDED',
      providerRefundId,
    });
  }

  getRefundStatus(idempotencyKey: string): Promise<RefundLookupResult> {
    const existing = this.refundsByIdem.get(idempotencyKey);
    if (!existing) {
      return Promise.resolve({ outcome: 'NOT_FOUND' });
    }
    return Promise.resolve({
      outcome: existing.status,
      providerRefundId: existing.providerRefundId,
      ...(existing.errorMessage ? { errorMessage: existing.errorMessage } : {}),
    });
  }

  async sendWebhookNow(params: {
    paymentId: string;
    providerPaymentId: string;
    outcome: 'SUCCEEDED' | 'FAILED';
    providerEventId?: string;
    errorMessage?: string;
  }): Promise<number> {
    const providerEventId = params.providerEventId ?? `evt_${crypto.randomUUID()}`;
    const payload = {
      providerEventId,
      paymentId: params.paymentId,
      providerPaymentId: params.providerPaymentId,
      eventType: params.outcome === 'SUCCEEDED' ? 'payment.succeeded' : 'payment.failed',
      outcome: params.outcome,
      ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
    };
    const rawBody = JSON.stringify(payload);
    const url = `${this.env.APP_BASE_URL}/webhooks/payments`;
    return this.deliverWithRetry(url, rawBody, 1);
  }

  stop(): void {
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  private scheduleWebhook(record: FakePaymentRecord): void {
    const dropOnce = this.hooks.forceDropWebhookOnce;
    if (dropOnce) delete this.hooks.forceDropWebhookOnce;
    if (dropOnce || Math.random() < this.env.FAKE_WEBHOOK_DROP_RATE) {
      this.logger.debug({ paymentId: record.paymentId }, 'FakePaymentProvider dropped webhook');
      return;
    }

    const dupOnce = this.hooks.forceDuplicateWebhookOnce;
    if (dupOnce) delete this.hooks.forceDuplicateWebhookOnce;
    const shouldDuplicate = dupOnce || Math.random() < this.env.FAKE_WEBHOOK_DUPLICATE_RATE;

    const providerEventId = `evt_${crypto.randomUUID()}`;
    const payload = {
      providerEventId,
      paymentId: record.paymentId,
      providerPaymentId: record.providerPaymentId,
      eventType: record.status === 'SUCCEEDED' ? 'payment.succeeded' : 'payment.failed',
      outcome: record.status,
      ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
    };
    const rawBody = JSON.stringify(payload);
    const url = `${this.env.APP_BASE_URL}/webhooks/payments`;

    const enqueue = (delayMs: number) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        void this.deliverWithRetry(url, rawBody, 1);
      }, delayMs);
      timer.unref();
      this.timers.add(timer);
    };

    enqueue(this.env.FAKE_WEBHOOK_DELAY_MS);
    if (shouldDuplicate) {
      enqueue(this.env.FAKE_WEBHOOK_DELAY_MS + 30);
    }
  }

  private async deliverWithRetry(url: string, rawBody: string, attempt: number): Promise<number> {
    const signature = signPaymentWebhook(rawBody, this.env.PAYMENT_WEBHOOK_SECRET);
    try {
      const status = await this.dispatcher(url, rawBody, signature);
      if (status >= 200 && status < 300) {
        return status;
      }
      if (attempt < 5) {
        await new Promise((r) => setTimeout(r, 50 * attempt));
        return this.deliverWithRetry(url, rawBody, attempt + 1);
      }
      return status;
    } catch (err) {
      if (attempt < 5) {
        await new Promise((r) => setTimeout(r, 50 * attempt));
        return this.deliverWithRetry(url, rawBody, attempt + 1);
      }
      this.logger.warn({ err, url }, 'FakePaymentProvider webhook delivery exhausted retries');
      return 500;
    }
  }
}

import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { buildServer } from '../../http/server.js';
import {
  FakePaymentProvider,
  signPaymentWebhook,
  verifyPaymentWebhookSignature,
} from '../../providers/payment/fake-payment-provider.js';
import type { PaymentService } from '../../services/payment.service.js';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  PORT: '3000',
  APP_BASE_URL: 'http://localhost:3000',
  RUN_MODE: 'all',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/flashsale',
  REDIS_URL: 'redis://localhost:6379',
  RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
  JWT_SECRET: 'super-secret-test-jwt-key-at-least-32-bytes',
  PAYMENT_WEBHOOK_SECRET: 'webhook-secret-at-least-16',
  FAKE_PAYMENT_FAILURE_RATE: '0',
  FAKE_WEBHOOK_DROP_RATE: '1',
  FAKE_WEBHOOK_DUPLICATE_RATE: '0',
  FAKE_WEBHOOK_DELAY_MS: '0',
  EMAIL_PROVIDER: 'smtp',
  EMAIL_FROM: 'tickets@flashsale.local',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
});

describe('Phase 5 FakePaymentProvider & webhook signature', () => {
  it('verifies HMAC webhook signatures and rejects tampered payloads or stale timestamps', () => {
    const body = JSON.stringify({ providerEventId: 'evt-1', outcome: 'SUCCEEDED' });
    const sig = signPaymentWebhook(body, testEnv.PAYMENT_WEBHOOK_SECRET, Date.now());
    expect(verifyPaymentWebhookSignature(body, sig, testEnv.PAYMENT_WEBHOOK_SECRET)).toBe(true);

    expect(verifyPaymentWebhookSignature(body + ' ', sig, testEnv.PAYMENT_WEBHOOK_SECRET)).toBe(
      false,
    );
    expect(verifyPaymentWebhookSignature(body, sig, 'wrong-secret-at-least-16')).toBe(false);

    const staleSig = signPaymentWebhook(body, testEnv.PAYMENT_WEBHOOK_SECRET, Date.now() - 600_000);
    expect(verifyPaymentWebhookSignature(body, staleSig, testEnv.PAYMENT_WEBHOOK_SECRET)).toBe(
      false,
    );
  });

  it('keeps createPayment and refundPayment idempotent per idempotencyKey', async () => {
    const provider = new FakePaymentProvider({ env: testEnv, logger: pino({ level: 'silent' }) });

    const p1 = await provider.createPayment({
      paymentId: '11111111-1111-4111-8111-111111111111',
      idempotencyKey: '11111111-1111-4111-8111-111111111111',
      amountCents: 5000,
    });
    const p2 = await provider.createPayment({
      paymentId: '11111111-1111-4111-8111-111111111111',
      idempotencyKey: '11111111-1111-4111-8111-111111111111',
      amountCents: 5000,
    });
    expect(p1.providerPaymentId).toBe(p2.providerPaymentId);

    const r1 = await provider.refundPayment({
      paymentId: '11111111-1111-4111-8111-111111111111',
      providerPaymentId: p1.providerPaymentId!,
      idempotencyKey: 'refund:11111111-1111-4111-8111-111111111111',
      amountCents: 5000,
    });
    const r2 = await provider.refundPayment({
      paymentId: '11111111-1111-4111-8111-111111111111',
      providerPaymentId: p1.providerPaymentId!,
      idempotencyKey: 'refund:11111111-1111-4111-8111-111111111111',
      amountCents: 5000,
    });
    expect(r1.providerRefundId).toBe(r2.providerRefundId);
  });

  it('redelivers webhook when endpoint returns 500 before succeeding with 200', async () => {
    const dispatcher = vi.fn().mockResolvedValueOnce(500).mockResolvedValueOnce(200);
    const provider = new FakePaymentProvider({
      env: testEnv,
      logger: pino({ level: 'silent' }),
      dispatcher,
    });

    const finalStatus = await provider.sendWebhookNow({
      paymentId: '11111111-1111-4111-8111-111111111111',
      providerPaymentId: 'fake_pay_1',
      outcome: 'SUCCEEDED',
      providerEventId: 'evt-retry-1',
    });

    expect(finalStatus).toBe(200);
    expect(dispatcher).toHaveBeenCalledTimes(2);
  });
});

describe('Phase 5 webhook HTTP route signature check', () => {
  let app: Awaited<ReturnType<typeof buildServer>> | null = null;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  it('rejects invalid signature with 401 and forwards valid signed webhook to PaymentService', async () => {
    const applyMock = vi.fn().mockResolvedValue({
      duplicateWebhook: false,
      paymentId: '11111111-1111-4111-8111-111111111111',
      bookingId: '22222222-2222-4222-8222-222222222222',
      paymentStatus: 'SUCCEEDED',
      bookingStatus: 'CONFIRMED',
      seatUpdate: null,
    });
    const mockPaymentService = {
      applyPaymentResult: applyMock,
      payForBooking: vi.fn(),
    } as unknown as PaymentService;

    app = await buildServer({
      env: testEnv,
      readiness: {
        checkDb: () => Promise.resolve(true),
        checkRedis: () => Promise.resolve(true),
        checkRabbitMq: () => Promise.resolve(true),
      },
      paymentService: mockPaymentService,
    });

    const rawBody = JSON.stringify({
      providerEventId: 'evt-http-1',
      paymentId: '11111111-1111-4111-8111-111111111111',
      eventType: 'payment.succeeded',
      outcome: 'SUCCEEDED',
    });

    const badRes = await app.inject({
      method: 'POST',
      url: '/webhooks/payments',
      headers: { 'content-type': 'application/json', 'x-payment-signature': 'bad' },
      payload: rawBody,
    });
    expect(badRes.statusCode).toBe(401);

    const sig = signPaymentWebhook(rawBody, testEnv.PAYMENT_WEBHOOK_SECRET);
    const okRes = await app.inject({
      method: 'POST',
      url: '/webhooks/payments',
      headers: { 'content-type': 'application/json', 'x-payment-signature': sig },
      payload: rawBody,
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toMatchObject({
      received: true,
      duplicate: false,
      paymentStatus: 'SUCCEEDED',
      bookingStatus: 'CONFIRMED',
    });
    expect(applyMock).toHaveBeenCalledTimes(1);
  });
});

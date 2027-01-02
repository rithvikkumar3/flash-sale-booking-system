import type { Pool } from 'pg';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../config/env.js';
import { createEmailProvider } from '../../providers/email/index.js';
import { HttpEmailProvider } from '../../providers/email/http-email-provider.js';
import { SmtpEmailProvider } from '../../providers/email/smtp-email-provider.js';
import {
  EmailConfirmationProcessor,
  formatBookingConfirmationEmail,
} from '../../worker/email-consumer.js';

function makeEnv(provider: 'smtp' | 'http' = 'http') {
  return parseEnv({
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
    OUTBOX_LEASE_SECONDS: '30',
    MAX_JOB_ATTEMPTS: '3',
    EMAIL_PROVIDER: provider,
    EMAIL_FROM: 'tickets@flashsale.local',
    SMTP_HOST: 'localhost',
    SMTP_PORT: '1025',
    EMAIL_API_URL: 'https://api.resend.com/emails',
    EMAIL_API_KEY: 're_test_key_123',
  });
}

const samplePayload = {
  bookingId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
  userEmail: 'buyer@example.com',
  eventId: '33333333-3333-4333-8333-333333333333',
  eventTitle: 'Rock <Live>',
  seatId: '44444444-4444-4444-8444-444444444444',
  section: 'VIP',
  row: '1',
  number: 7,
  amountCents: 12500,
  paymentId: '55555555-5555-4555-8555-555555555555',
};

describe('Phase 6 EmailProvider & EmailConfirmationProcessor unit tests', () => {
  it('selects smtp or http provider via factory', () => {
    expect(createEmailProvider(makeEnv('smtp'))).toBeInstanceOf(SmtpEmailProvider);
    expect(createEmailProvider(makeEnv('http'))).toBeInstanceOf(HttpEmailProvider);
  });

  it('HttpEmailProvider sends Resend-compatible payload with Idempotency-Key', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ id: 'msg_123' }),
    });
    const provider = new HttpEmailProvider(makeEnv('http'), fetcher);

    const res = await provider.send({
      to: 'buyer@example.com',
      subject: 'Hello',
      html: '<p>Hi</p>',
      text: 'Hi',
      idempotencyKey: 'outbox-1',
    });

    expect(res.providerMessageId).toBe('msg_123');
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetcher.mock.calls[0] as [
      string,
      { method: string; headers: Record<string, string> },
    ];
    expect(calledUrl).toBe('https://api.resend.com/emails');
    expect(calledInit.method).toBe('POST');
    expect(calledInit.headers['Authorization']).toBe('Bearer re_test_key_123');
    expect(calledInit.headers['Idempotency-Key']).toBe('outbox-1');
  });

  it('escapes HTML in booking confirmation email body', () => {
    const formatted = formatBookingConfirmationEmail(samplePayload);
    expect(formatted.html).toContain('Rock &lt;Live&gt;');
    expect(formatted.html).toContain('$125.00');
  });

  it('claims PROCESSING lease, sends email, marks SENT, and deduplicates already SENT messages', async () => {
    const query = vi
      .fn()
      // 1st call: claim succeeds
      .mockResolvedValueOnce({ rows: [{ message_id: 'm1', attempts: 1 }] })
      // 1st call: mark SENT
      .mockResolvedValueOnce({ rows: [] })
      // 2nd call: claim conflict (0 rows)
      .mockResolvedValueOnce({ rows: [] })
      // 2nd call: status lookup -> SENT
      .mockResolvedValueOnce({ rows: [{ status: 'SENT' }] });

    const sendMock = vi.fn().mockResolvedValue({ providerMessageId: 'ok' });
    const processor = new EmailConfirmationProcessor({
      pool: { query } as unknown as Pool,
      env: makeEnv('http'),
      emailProvider: { send: sendMock },
      logger: pino({ level: 'silent' }),
    });

    const buf = Buffer.from(JSON.stringify(samplePayload));
    expect(await processor.processMessage('m1', buf)).toEqual({ action: 'ack' });
    expect(await processor.processMessage('m1', buf)).toEqual({ action: 'ack' });
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it('returns retry with backoff on transient failure and dead-letters at MAX_JOB_ATTEMPTS', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ message_id: 'm2', attempts: 1 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ message_id: 'm2', attempts: 3 }] })
      .mockResolvedValueOnce({ rows: [] });

    const sendMock = vi.fn().mockRejectedValue(new Error('SMTP timeout'));
    const processor = new EmailConfirmationProcessor({
      pool: { query } as unknown as Pool,
      env: makeEnv('http'),
      emailProvider: { send: sendMock },
      logger: pino({ level: 'silent' }),
    });

    const buf = Buffer.from(JSON.stringify(samplePayload));
    expect(await processor.processMessage('m2', buf)).toEqual({ action: 'retry', backoffMs: 1000 });
    expect(await processor.processMessage('m2', buf)).toEqual({ action: 'dead_letter' });
  });
});

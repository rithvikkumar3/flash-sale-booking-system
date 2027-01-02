import type amqp from 'amqplib';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Env } from '../config/env.js';
import type { EmailProvider } from '../providers/email/types.js';
import {
  BOOKING_CONFIRMATIONS_QUEUE,
  type RabbitMQClientWrapper,
} from '../providers/queue/rabbitmq.js';

export const bookingConfirmedPayloadSchema = z.object({
  bookingId: z.string().uuid(),
  userId: z.string().uuid(),
  userEmail: z.string().email(),
  eventId: z.string().uuid(),
  eventTitle: z.string(),
  seatId: z.string().uuid(),
  section: z.string(),
  row: z.string(),
  number: z.number().int(),
  amountCents: z.number().int(),
  paymentId: z.string().uuid(),
});

export type DeliveryOutcome =
  { action: 'ack' } | { action: 'dead_letter' } | { action: 'retry'; backoffMs: number };

export function formatBookingConfirmationEmail(
  payload: z.infer<typeof bookingConfirmedPayloadSchema>,
) {
  const priceDollars = (payload.amountCents / 100).toFixed(2);
  const subject = `Booking Confirmed: ${payload.eventTitle}`;
  const text = [
    `Your booking is confirmed!`,
    `Event: ${payload.eventTitle}`,
    `Seat: Section ${payload.section}, Row ${payload.row}, Seat ${payload.number}`,
    `Amount Paid: $${priceDollars}`,
    `Booking ID: ${payload.bookingId}`,
  ].join('\n');
  const html = `
    <h1>Booking Confirmed</h1>
    <p><strong>Event:</strong> ${escapeHtml(payload.eventTitle)}</p>
    <p><strong>Seat:</strong> Section ${escapeHtml(payload.section)}, Row ${escapeHtml(payload.row)}, Seat ${payload.number}</p>
    <p><strong>Amount Paid:</strong> $${priceDollars}</p>
    <p><strong>Booking ID:</strong> ${escapeHtml(payload.bookingId)}</p>
  `.trim();

  return { subject, text, html };
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export class EmailConfirmationProcessor {
  private readonly pool: Pool;
  private readonly env: Env;
  private readonly emailProvider: EmailProvider;
  private readonly logger: Logger;

  constructor(deps: { pool: Pool; env: Env; emailProvider: EmailProvider; logger: Logger }) {
    this.pool = deps.pool;
    this.env = deps.env;
    this.emailProvider = deps.emailProvider;
    this.logger = deps.logger;
  }

  async processMessage(messageId: string, rawContent: Buffer): Promise<DeliveryOutcome> {
    if (!messageId) {
      this.logger.warn('Received message without messageId; dead-lettering');
      return { action: 'dead_letter' };
    }

    let parsedPayload: z.infer<typeof bookingConfirmedPayloadSchema>;
    try {
      const json: unknown = JSON.parse(rawContent.toString('utf8'));
      const check = bookingConfirmedPayloadSchema.safeParse(json);
      if (!check.success) {
        this.logger.warn({ messageId, issues: check.error.issues }, 'Invalid email payload; DLQ');
        return { action: 'dead_letter' };
      }
      parsedPayload = check.data;
    } catch {
      this.logger.warn({ messageId }, 'Malformed JSON in confirmation message; DLQ');
      return { action: 'dead_letter' };
    }

    // Atomically claim message (PROCESSING + lease), or reclaim expired lease
    const claimRes = await this.pool.query<{ message_id: string; attempts: number }>(
      `INSERT INTO processed_messages (message_id, status, attempts, lease_until, updated_at)
       VALUES ($1, 'PROCESSING'::"ProcessedMessageStatus", 1, now() + ($2 * interval '1 second'), now())
       ON CONFLICT (message_id) DO UPDATE
         SET status = 'PROCESSING'::"ProcessedMessageStatus",
             attempts = processed_messages.attempts + 1,
             lease_until = now() + ($2 * interval '1 second'),
             updated_at = now()
       WHERE processed_messages.status = 'PROCESSING'
         AND processed_messages.lease_until <= now()
       RETURNING message_id, attempts`,
      [messageId, this.env.OUTBOX_LEASE_SECONDS],
    );

    const claimed = claimRes.rows[0];
    if (!claimed) {
      const existing = await this.pool.query<{ status: 'PROCESSING' | 'SENT' | 'DEAD_LETTERED' }>(
        `SELECT status FROM processed_messages WHERE message_id = $1`,
        [messageId],
      );
      const status = existing.rows[0]?.status;
      if (status === 'SENT' || status === 'DEAD_LETTERED') {
        return { action: 'ack' };
      }
      // Active PROCESSING lease held by another worker -> delay retry briefly
      return { action: 'retry', backoffMs: 1000 };
    }

    if (claimed.attempts > this.env.MAX_JOB_ATTEMPTS) {
      await this.pool.query(
        `UPDATE processed_messages
         SET status = 'DEAD_LETTERED'::"ProcessedMessageStatus",
             lease_until = NULL,
             last_error = 'Exceeded MAX_JOB_ATTEMPTS',
             updated_at = now()
         WHERE message_id = $1`,
        [messageId],
      );
      return { action: 'dead_letter' };
    }

    const email = formatBookingConfirmationEmail(parsedPayload);
    try {
      await this.emailProvider.send({
        to: parsedPayload.userEmail,
        subject: email.subject,
        html: email.html,
        text: email.text,
        idempotencyKey: messageId,
      });

      await this.pool.query(
        `UPDATE processed_messages
         SET status = 'SENT'::"ProcessedMessageStatus",
             lease_until = NULL,
             last_error = NULL,
             sent_at = now(),
             updated_at = now()
         WHERE message_id = $1`,
        [messageId],
      );

      return { action: 'ack' };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Email send failed';
      if (claimed.attempts >= this.env.MAX_JOB_ATTEMPTS) {
        await this.pool.query(
          `UPDATE processed_messages
           SET status = 'DEAD_LETTERED'::"ProcessedMessageStatus",
               lease_until = NULL,
               last_error = $2,
               updated_at = now()
           WHERE message_id = $1`,
          [messageId, errMsg],
        );
        return { action: 'dead_letter' };
      }

      // Release lease immediately so the delayed retry delivery can reclaim it
      await this.pool.query(
        `UPDATE processed_messages
         SET lease_until = now(),
             last_error = $2,
             updated_at = now()
         WHERE message_id = $1`,
        [messageId, errMsg],
      );
      const backoffMs = Math.min(30_000, 1000 * 2 ** (claimed.attempts - 1));
      return { action: 'retry', backoffMs };
    }
  }
}

export interface EmailConsumerHandle {
  stop: () => Promise<void>;
}

export async function startEmailConsumer(deps: {
  pool: Pool;
  env: Env;
  rabbitmq: RabbitMQClientWrapper;
  emailProvider: EmailProvider;
  logger: Logger;
}): Promise<EmailConsumerHandle> {
  const { pool, env, rabbitmq, emailProvider, logger } = deps;
  const processor = new EmailConfirmationProcessor({ pool, env, emailProvider, logger });

  let stopped = false;
  let channel: amqp.Channel | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;

  async function bindConsumer(): Promise<void> {
    if (stopped) return;
    try {
      const conn = await rabbitmq.ensureConnected();
      const ch = await conn.createChannel();
      await ch.prefetch(5);
      await rabbitmq.ensureTopology(ch);

      ch.on('error', (err: Error) => {
        logger.warn({ err: err.message }, 'Email consumer channel error');
      });
      ch.on('close', () => {
        channel = null;
        if (!stopped) {
          logger.warn('Email consumer channel closed; scheduling reconnect');
          scheduleReconnect();
        }
      });

      await ch.consume(
        BOOKING_CONFIRMATIONS_QUEUE,
        (msg) => {
          if (!msg) return;
          void (async () => {
            const rawMsgId: unknown = msg.properties.messageId;
            const rawType: unknown = msg.properties.type;
            const messageId = typeof rawMsgId === 'string' ? rawMsgId : '';
            const eventType = typeof rawType === 'string' ? rawType : 'booking.confirmed';
            try {
              const outcome = await processor.processMessage(messageId, msg.content);
              if (outcome.action === 'ack') {
                ch.ack(msg);
              } else if (outcome.action === 'dead_letter') {
                ch.nack(msg, false, false);
              } else {
                await rabbitmq.publishToRetry(msg.content, messageId, eventType, outcome.backoffMs);
                ch.ack(msg);
              }
            } catch (err) {
              logger.error({ err, messageId }, 'Unexpected error in email consumer');
              ch.nack(msg, false, true);
            }
          })();
        },
        { noAck: false },
      );

      channel = ch;
      logger.info('RabbitMQ email consumer started');
    } catch (err) {
      logger.warn({ err }, 'Failed to start email consumer; will retry');
      scheduleReconnect();
    }
  }

  function scheduleReconnect(): void {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void bindConsumer();
    }, 3000);
    reconnectTimer.unref();
  }

  await bindConsumer();

  return {
    stop: async () => {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (channel) {
        try {
          await channel.close();
        } catch {
          // ignore
        } finally {
          channel = null;
        }
      }
    },
  };
}

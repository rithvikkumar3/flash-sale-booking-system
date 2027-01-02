import amqp from 'amqplib';
import type { Logger } from 'pino';

export const BOOKING_EVENTS_EXCHANGE = 'booking.events';
export const BOOKING_CONFIRMATIONS_QUEUE = 'booking.confirmations';
export const BOOKING_CONFIRMATIONS_RETRY_QUEUE = 'booking.confirmations.retry';
export const BOOKING_DLX_EXCHANGE = 'booking.dlx';
export const BOOKING_CONFIRMATIONS_DLQ = 'booking.confirmations.dlq';

export interface OutboxPublishMessage {
  messageId: string;
  eventType: string;
  payload: unknown;
}

export interface RabbitMQClientWrapper {
  ensureConnected: () => Promise<amqp.ChannelModel>;
  ensureTopology: (channel: amqp.Channel) => Promise<void>;
  publishConfirmed: (message: OutboxPublishMessage) => Promise<void>;
  publishToRetry: (
    rawContent: Buffer,
    messageId: string,
    eventType: string,
    backoffMs: number,
  ) => Promise<void>;
  ping: () => Promise<boolean>;
  disconnect: () => Promise<void>;
}

export function createRabbitMQClient(rabbitmqUrl: string, logger: Logger): RabbitMQClientWrapper {
  let connection: amqp.ChannelModel | null = null;
  let connecting: Promise<amqp.ChannelModel> | null = null;
  let confirmChannel: amqp.ConfirmChannel | null = null;
  let topologyReady = false;
  let closedIntentionally = false;

  async function connect(): Promise<amqp.ChannelModel> {
    if (connection) return connection;
    if (connecting) return connecting;

    connecting = (async () => {
      try {
        const conn = await amqp.connect(rabbitmqUrl);
        conn.on('error', (err: Error) => {
          logger.warn({ err: err.message }, 'RabbitMQ connection error');
        });
        conn.on('close', () => {
          connection = null;
          confirmChannel = null;
          topologyReady = false;
          if (!closedIntentionally) {
            logger.warn('RabbitMQ connection closed unexpectedly');
          }
        });
        connection = conn;
        return conn;
      } finally {
        connecting = null;
      }
    })();

    return connecting;
  }

  async function ensureTopology(channel: amqp.Channel): Promise<void> {
    await channel.assertExchange(BOOKING_EVENTS_EXCHANGE, 'direct', { durable: true });
    await channel.assertExchange(BOOKING_DLX_EXCHANGE, 'direct', { durable: true });

    await channel.assertQueue(BOOKING_CONFIRMATIONS_DLQ, { durable: true });
    await channel.bindQueue(
      BOOKING_CONFIRMATIONS_DLQ,
      BOOKING_DLX_EXCHANGE,
      BOOKING_CONFIRMATIONS_DLQ,
    );

    await channel.assertQueue(BOOKING_CONFIRMATIONS_QUEUE, {
      durable: true,
      deadLetterExchange: BOOKING_DLX_EXCHANGE,
      deadLetterRoutingKey: BOOKING_CONFIRMATIONS_DLQ,
    });
    await channel.bindQueue(
      BOOKING_CONFIRMATIONS_QUEUE,
      BOOKING_EVENTS_EXCHANGE,
      BOOKING_CONFIRMATIONS_QUEUE,
    );

    await channel.assertQueue(BOOKING_CONFIRMATIONS_RETRY_QUEUE, {
      durable: true,
      deadLetterExchange: BOOKING_EVENTS_EXCHANGE,
      deadLetterRoutingKey: BOOKING_CONFIRMATIONS_QUEUE,
    });
  }

  async function getConfirmChannel(): Promise<amqp.ConfirmChannel> {
    if (confirmChannel && topologyReady) {
      return confirmChannel;
    }

    const conn = await connect();
    const ch = await conn.createConfirmChannel();
    ch.on('error', (err: Error) => {
      logger.warn({ err: err.message }, 'RabbitMQ confirm channel error');
    });
    ch.on('close', () => {
      confirmChannel = null;
      topologyReady = false;
    });

    await ensureTopology(ch);
    confirmChannel = ch;
    topologyReady = true;
    return ch;
  }

  return {
    ensureConnected: connect,
    ensureTopology,

    publishConfirmed: async (message: OutboxPublishMessage) => {
      const ch = await getConfirmChannel();
      const body = Buffer.from(JSON.stringify(message.payload));

      await new Promise<void>((resolve, reject) => {
        ch.publish(
          BOOKING_EVENTS_EXCHANGE,
          BOOKING_CONFIRMATIONS_QUEUE,
          body,
          {
            persistent: true,
            messageId: message.messageId,
            type: message.eventType,
            contentType: 'application/json',
          },
          (err) => {
            if (err) {
              reject(err instanceof Error ? err : new Error(String(err)));
            } else {
              resolve();
            }
          },
        );
      });
    },

    publishToRetry: async (
      rawContent: Buffer,
      messageId: string,
      eventType: string,
      backoffMs: number,
    ) => {
      const ch = await getConfirmChannel();
      await new Promise<void>((resolve, reject) => {
        ch.sendToQueue(
          BOOKING_CONFIRMATIONS_RETRY_QUEUE,
          rawContent,
          {
            persistent: true,
            messageId,
            type: eventType,
            contentType: 'application/json',
            expiration: String(Math.max(100, backoffMs)),
          },
          (err) => {
            if (err) {
              reject(err instanceof Error ? err : new Error(String(err)));
            } else {
              resolve();
            }
          },
        );
      });
    },

    ping: async () => {
      try {
        const conn = await connect();
        const ch = await conn.createChannel();
        await ch.close();
        return true;
      } catch {
        return false;
      }
    },

    disconnect: async () => {
      closedIntentionally = true;
      if (confirmChannel) {
        try {
          await confirmChannel.close();
        } catch {
          // ignore
        } finally {
          confirmChannel = null;
          topologyReady = false;
        }
      }
      if (connection) {
        try {
          await connection.close();
        } catch {
          // ignore
        } finally {
          connection = null;
        }
      }
    },
  };
}

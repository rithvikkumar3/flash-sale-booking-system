import amqp from 'amqplib';
import type { Logger } from 'pino';

export interface RabbitMQClientWrapper {
  ensureConnected: () => Promise<amqp.ChannelModel>;
  ping: () => Promise<boolean>;
  disconnect: () => Promise<void>;
}

export function createRabbitMQClient(rabbitmqUrl: string, logger: Logger): RabbitMQClientWrapper {
  let connection: amqp.ChannelModel | null = null;
  let connecting: Promise<amqp.ChannelModel> | null = null;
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

  return {
    ensureConnected: connect,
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
      if (connection) {
        try {
          await connection.close();
        } catch {
          // ignore close errors on shutdown
        } finally {
          connection = null;
        }
      }
    },
  };
}

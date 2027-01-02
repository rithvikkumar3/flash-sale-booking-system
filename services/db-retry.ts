import type { Pool, PoolClient } from 'pg';

const RETRYABLE_PG_CODES = new Set(['40P01', '40001']);

export function isRetryablePgError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: string }).code;
  return typeof code === 'string' && RETRYABLE_PG_CODES.has(code);
}

export async function withTxRetry<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  maxAttempts = 3,
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (isRetryablePgError(err) && attempt < maxAttempts) {
        const jitterMs = 10 + Math.floor(Math.random() * 25) * attempt;
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

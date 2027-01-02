import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { IdempotencyInProgressError, UnprocessableEntityError } from '../http/errors.js';

export interface RequestFingerprintInput {
  method: string;
  pathParams: Record<string, unknown>;
  query: Record<string, unknown>;
  body: unknown;
}

export type ClaimResult =
  | {
      kind: 'acquired';
      recordId: string;
      existingPaymentId: string | null;
      recoveredExpiredLease: boolean;
    }
  | {
      kind: 'replay';
      statusCode: number;
      body: unknown;
    };

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalize(v);
    }
  }
  return sorted;
}

export function computeRequestHash(input: RequestFingerprintInput): string {
  const canonical = JSON.stringify(
    canonicalize({
      method: input.method.toUpperCase(),
      pathParams: input.pathParams,
      query: input.query,
      body: input.body ?? null,
    }),
  );
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

const DEFAULT_LEASE_SECONDS = 30;

export class IdempotencyService {
  private readonly pool: Pool;
  private readonly leaseSeconds: number;

  constructor(pool: Pool, leaseSeconds = DEFAULT_LEASE_SECONDS) {
    this.pool = pool;
    this.leaseSeconds = leaseSeconds;
  }

  async claim(params: {
    userId: string;
    endpoint: string;
    key: string;
    requestHash: string;
  }): Promise<ClaimResult> {
    const { userId, endpoint, key, requestHash } = params;
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');

      const insertRes = await client.query<{ id: string }>(
        `INSERT INTO idempotency_keys (
           id, user_id, endpoint, key, request_hash, status, locked_until
         )
         VALUES ($1, $2, $3, $4, $5, 'IN_PROGRESS', now() + ($6 * interval '1 second'))
         ON CONFLICT (user_id, endpoint, key) DO NOTHING
         RETURNING id`,
        [crypto.randomUUID(), userId, endpoint, key, requestHash, this.leaseSeconds],
      );

      if (insertRes.rows[0]) {
        await client.query('COMMIT');
        return {
          kind: 'acquired',
          recordId: insertRes.rows[0].id,
          existingPaymentId: null,
          recoveredExpiredLease: false,
        };
      }

      const existingRes = await client.query<{
        id: string;
        request_hash: string;
        status: 'IN_PROGRESS' | 'COMPLETED';
        payment_id: string | null;
        response_status: number | null;
        response_body: unknown;
        lock_expired: boolean;
        retry_after_seconds: number;
      }>(
        `SELECT id, request_hash, status, payment_id, response_status, response_body,
                (locked_until <= now()) AS lock_expired,
                GREATEST(1, CEIL(EXTRACT(EPOCH FROM (locked_until - now())))::int) AS retry_after_seconds
         FROM idempotency_keys
         WHERE user_id = $1 AND endpoint = $2 AND key = $3
         FOR UPDATE`,
        [userId, endpoint, key],
      );

      const row = existingRes.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        throw new Error('Idempotency key vanished during claim');
      }

      if (row.request_hash !== requestHash) {
        await client.query('COMMIT');
        throw new UnprocessableEntityError(
          'Idempotency-Key was already used with a different request payload or target',
          'IDEMPOTENCY_KEY_MISMATCH',
        );
      }

      if (row.status === 'COMPLETED') {
        await client.query('COMMIT');
        return {
          kind: 'replay',
          statusCode: row.response_status ?? 200,
          body: row.response_body,
        };
      }

      if (!row.lock_expired) {
        await client.query('COMMIT');
        throw new IdempotencyInProgressError(Math.min(row.retry_after_seconds, this.leaseSeconds));
      }

      // Expired IN_PROGRESS lease: recover ownership of this idempotency record
      await client.query(
        `UPDATE idempotency_keys
         SET locked_until = now() + ($2 * interval '1 second'),
             updated_at = now()
         WHERE id = $1`,
        [row.id, this.leaseSeconds],
      );
      await client.query('COMMIT');

      return {
        kind: 'acquired',
        recordId: row.id,
        existingPaymentId: row.payment_id,
        recoveredExpiredLease: true,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async markCompletedInTx(
    client: PoolClient,
    recordId: string,
    statusCode: number,
    responseBody: unknown,
  ): Promise<void> {
    await client.query(
      `UPDATE idempotency_keys
       SET status = 'COMPLETED',
           response_status = $2,
           response_body = $3::jsonb,
           updated_at = now()
       WHERE id = $1`,
      [recordId, statusCode, JSON.stringify(responseBody)],
    );
  }

  async markCompleted(recordId: string, statusCode: number, responseBody: unknown): Promise<void> {
    await this.pool.query(
      `UPDATE idempotency_keys
       SET status = 'COMPLETED',
           response_status = $2,
           response_body = $3::jsonb,
           updated_at = now()
       WHERE id = $1`,
      [recordId, statusCode, JSON.stringify(responseBody)],
    );
  }

  async releaseOnUnexpectedError(recordId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM idempotency_keys
       WHERE id = $1 AND status = 'IN_PROGRESS' AND payment_id IS NULL`,
      [recordId],
    );
    await this.pool.query(
      `UPDATE idempotency_keys
       SET locked_until = now(), updated_at = now()
       WHERE id = $1 AND status = 'IN_PROGRESS' AND payment_id IS NOT NULL`,
      [recordId],
    );
  }
}

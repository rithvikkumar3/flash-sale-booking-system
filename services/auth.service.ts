import crypto from 'node:crypto';
import * as argon2 from 'argon2';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import type { Pool } from 'pg';
import type { Env } from '../config/env.js';
import { ConflictError, NotFoundError, UnauthorizedError } from '../http/errors.js';

export type UserRole = 'user' | 'admin';

export interface PublicUser {
  id: string;
  email: string;
  role: UserRole;
  createdAt: string;
}

export interface AuthTokensResult {
  user: PublicUser;
  accessToken: string;
  refreshToken: string;
  refreshTtlSeconds: number;
}

export interface AccessTokenClaims extends JWTPayload {
  sub: string;
  role: UserRole;
}

const JWT_ISSUER = 'flash-sale-booking';
const JWT_AUDIENCE = 'flash-sale-api';

// Precomputed dummy argon2id hash used when email is not found to avoid timing differences
let dummyHashPromise: Promise<string> | null = null;
function getDummyHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = argon2.hash('dummy-timing-equalizer-password', { type: argon2.argon2id });
  }
  return dummyHashPromise;
}

export function parseDurationToSeconds(duration: string): number {
  const match = /^(\d+)([smhd])$/.exec(duration);
  if (!match) {
    throw new Error(`Invalid duration format: ${duration}`);
  }
  const amount = Number(match[1]);
  const unit = match[2];
  switch (unit) {
    case 's':
      return amount;
    case 'm':
      return amount * 60;
    case 'h':
      return amount * 3600;
    case 'd':
      return amount * 86400;
    default:
      throw new Error(`Unsupported duration unit: ${unit}`);
  }
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  return argon2.verify(hash, password);
}

export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export async function signAccessToken(userId: string, role: UserRole, env: Env): Promise<string> {
  const secret = new TextEncoder().encode(env.JWT_SECRET);
  return new SignJWT({ role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(env.ACCESS_TOKEN_TTL)
    .sign(secret);
}

export async function verifyAccessToken(token: string, env: Env): Promise<AccessTokenClaims> {
  const secret = new TextEncoder().encode(env.JWT_SECRET);
  try {
    const { payload } = await jwtVerify<AccessTokenClaims>(token, secret, {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      algorithms: ['HS256'],
    });
    if (!payload.sub || (payload.role !== 'user' && payload.role !== 'admin')) {
      throw new UnauthorizedError('Invalid access token claims');
    }
    return payload;
  } catch (err) {
    if (err instanceof UnauthorizedError) throw err;
    throw new UnauthorizedError('Invalid or expired access token');
  }
}

export class AuthService {
  private readonly pool: Pool;
  private readonly env: Env;
  private readonly refreshTtlSeconds: number;

  constructor(pool: Pool, env: Env) {
    this.pool = pool;
    this.env = env;
    this.refreshTtlSeconds = parseDurationToSeconds(env.REFRESH_TOKEN_TTL);
  }

  async signup(email: string, password: string): Promise<AuthTokensResult> {
    const normalizedEmail = email.trim().toLowerCase();
    const passwordHash = await hashPassword(password);
    const userId = crypto.randomUUID();

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      let userRow: { id: string; email: string; role: UserRole; created_at: Date };
      try {
        const res = await client.query<{
          id: string;
          email: string;
          role: UserRole;
          created_at: Date;
        }>(
          `INSERT INTO users (id, email, password_hash, role)
           VALUES ($1, $2, $3, 'user')
           RETURNING id, email, role, created_at`,
          [userId, normalizedEmail, passwordHash],
        );
        userRow = res.rows[0]!;
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          throw new ConflictError('Email is already registered', 'EMAIL_TAKEN');
        }
        throw err;
      }

      const rawRefresh = generateOpaqueToken();
      const refreshHash = hashRefreshToken(rawRefresh);
      const tokenId = crypto.randomUUID();
      const familyId = crypto.randomUUID();

      await client.query(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at)
         VALUES ($1, $2, $3, $4, now() + ($5 * interval '1 second'))`,
        [tokenId, userRow.id, refreshHash, familyId, this.refreshTtlSeconds],
      );

      await client.query('COMMIT');

      const accessToken = await signAccessToken(userRow.id, userRow.role, this.env);
      return {
        user: {
          id: userRow.id,
          email: userRow.email,
          role: userRow.role,
          createdAt: userRow.created_at.toISOString(),
        },
        accessToken,
        refreshToken: rawRefresh,
        refreshTtlSeconds: this.refreshTtlSeconds,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async login(email: string, password: string): Promise<AuthTokensResult> {
    const normalizedEmail = email.trim().toLowerCase();
    const userRes = await this.pool.query<{
      id: string;
      email: string;
      password_hash: string;
      role: UserRole;
      created_at: Date;
    }>(
      `SELECT id, email, password_hash, role, created_at
       FROM users
       WHERE email = $1`,
      [normalizedEmail],
    );

    const userRow = userRes.rows[0];
    if (!userRow) {
      const dummy = await getDummyHash();
      await verifyPassword(dummy, password).catch(() => false);
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const valid = await verifyPassword(userRow.password_hash, password);
    if (!valid) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const rawRefresh = generateOpaqueToken();
    const refreshHash = hashRefreshToken(rawRefresh);
    const tokenId = crypto.randomUUID();
    const familyId = crypto.randomUUID();

    await this.pool.query(
      `INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at)
       VALUES ($1, $2, $3, $4, now() + ($5 * interval '1 second'))`,
      [tokenId, userRow.id, refreshHash, familyId, this.refreshTtlSeconds],
    );

    const accessToken = await signAccessToken(userRow.id, userRow.role, this.env);
    return {
      user: {
        id: userRow.id,
        email: userRow.email,
        role: userRow.role,
        createdAt: userRow.created_at.toISOString(),
      },
      accessToken,
      refreshToken: rawRefresh,
      refreshTtlSeconds: this.refreshTtlSeconds,
    };
  }

  async refresh(rawRefreshToken: string): Promise<AuthTokensResult> {
    const tokenHash = hashRefreshToken(rawRefreshToken);
    const client = await this.pool.connect();

    let outcome:
      { kind: 'ok'; result: AuthTokensResult } | { kind: 'unauthorized'; message: string };

    try {
      await client.query('BEGIN');

      const res = await client.query<{
        id: string;
        user_id: string;
        family_id: string;
        revoked_at: Date | null;
        is_expired: boolean;
        email: string;
        role: UserRole;
        user_created_at: Date;
      }>(
        `SELECT rt.id, rt.user_id, rt.family_id, rt.revoked_at,
                (rt.expires_at <= now()) AS is_expired,
                u.email, u.role, u.created_at AS user_created_at
         FROM refresh_tokens rt
         JOIN users u ON u.id = rt.user_id
         WHERE rt.token_hash = $1
         FOR UPDATE OF rt`,
        [tokenHash],
      );

      const row = res.rows[0];
      if (!row) {
        await client.query('COMMIT');
        outcome = { kind: 'unauthorized', message: 'Invalid refresh token' };
      } else if (row.revoked_at !== null) {
        // Token reuse detected: revoke the entire family and commit before rejecting
        await client.query(
          `UPDATE refresh_tokens
           SET revoked_at = now()
           WHERE family_id = $1 AND revoked_at IS NULL`,
          [row.family_id],
        );
        await client.query('COMMIT');
        outcome = { kind: 'unauthorized', message: 'Refresh token reuse detected' };
      } else if (row.is_expired) {
        await client.query(
          `UPDATE refresh_tokens
           SET revoked_at = now()
           WHERE id = $1 AND revoked_at IS NULL`,
          [row.id],
        );
        await client.query('COMMIT');
        outcome = { kind: 'unauthorized', message: 'Refresh token expired' };
      } else {
        const newRawRefresh = generateOpaqueToken();
        const newHash = hashRefreshToken(newRawRefresh);
        const newId = crypto.randomUUID();

        await client.query(
          `INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at)
           VALUES ($1, $2, $3, $4, now() + ($5 * interval '1 second'))`,
          [newId, row.user_id, newHash, row.family_id, this.refreshTtlSeconds],
        );

        await client.query(
          `UPDATE refresh_tokens
           SET revoked_at = now(), replaced_by_id = $2
           WHERE id = $1`,
          [row.id, newId],
        );

        await client.query('COMMIT');

        const accessToken = await signAccessToken(row.user_id, row.role, this.env);
        outcome = {
          kind: 'ok',
          result: {
            user: {
              id: row.user_id,
              email: row.email,
              role: row.role,
              createdAt: row.user_created_at.toISOString(),
            },
            accessToken,
            refreshToken: newRawRefresh,
            refreshTtlSeconds: this.refreshTtlSeconds,
          },
        };
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    if (outcome.kind === 'unauthorized') {
      throw new UnauthorizedError(outcome.message, 'INVALID_REFRESH_TOKEN');
    }
    return outcome.result;
  }

  async logout(rawRefreshToken: string | undefined): Promise<void> {
    if (!rawRefreshToken) return;
    const tokenHash = hashRefreshToken(rawRefreshToken);
    await this.pool.query(
      `UPDATE refresh_tokens
       SET revoked_at = now()
       WHERE family_id IN (
         SELECT family_id FROM refresh_tokens WHERE token_hash = $1
       )
       AND revoked_at IS NULL`,
      [tokenHash],
    );
  }

  async getMe(userId: string): Promise<PublicUser> {
    const res = await this.pool.query<{
      id: string;
      email: string;
      role: UserRole;
      created_at: Date;
    }>(`SELECT id, email, role, created_at FROM users WHERE id = $1`, [userId]);

    const row = res.rows[0];
    if (!row) {
      throw new NotFoundError('User not found', 'USER_NOT_FOUND');
    }
    return {
      id: row.id,
      email: row.email,
      role: row.role,
      createdAt: row.created_at.toISOString(),
    };
  }
}

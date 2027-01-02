import 'dotenv/config';
import { z } from 'zod';

const booleanFromEnv = (defaultValue: boolean) =>
  z.preprocess((val) => {
    if (val === undefined || val === '') return defaultValue;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const normalized = val.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1') return true;
      if (normalized === 'false' || normalized === '0') return false;
    }
    return val;
  }, z.boolean());

const durationString = z
  .string()
  .regex(/^\d+[smhd]$/, 'Must be a duration like 15m, 7d, 30s, or 1h');

const postgresUrl = z
  .string()
  .url()
  .refine(
    (u) => u.startsWith('postgres://') || u.startsWith('postgresql://'),
    'Must start with postgres:// or postgresql://',
  );

const optionalNonEmpty = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().min(1).optional(),
);

const optionalUrl = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().url().optional(),
);

const optionalPostgresUrl = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  postgresUrl.optional(),
);

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    APP_BASE_URL: z.string().url(),
    RUN_MODE: z.enum(['api', 'worker', 'all']).default('all'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    DATABASE_URL: postgresUrl,
    EXPERIMENT_DATABASE_URL: optionalPostgresUrl,
    REDIS_URL: z.string().url(),
    RABBITMQ_URL: z.string().url(),

    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    ACCESS_TOKEN_TTL: durationString.default('15m'),
    REFRESH_TOKEN_TTL: durationString.default('7d'),

    HOLD_TTL_SECONDS: z.coerce.number().int().positive().default(300),
    MAX_ACTIVE_HOLDS: z.coerce.number().int().positive().default(5),
    BOOKING_STRATEGY: z
      .enum(['conditional', 'pessimistic', 'optimistic', 'naive'])
      .default('conditional'),
    NAIVE_DELAY_MS: z.coerce.number().int().min(0).max(5000).default(25),

    PAYMENT_WEBHOOK_SECRET: z
      .string()
      .min(16, 'PAYMENT_WEBHOOK_SECRET must be at least 16 characters'),
    FAKE_PAYMENT_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0),
    FAKE_WEBHOOK_DROP_RATE: z.coerce.number().min(0).max(1).default(0),
    FAKE_WEBHOOK_DUPLICATE_RATE: z.coerce.number().min(0).max(1).default(0),
    FAKE_WEBHOOK_DELAY_MS: z.coerce.number().int().min(0).default(100),
    PAYMENT_RECONCILE_AFTER_SECONDS: z.coerce.number().int().positive().default(60),

    OUTBOX_LEASE_SECONDS: z.coerce.number().int().positive().default(30),
    MAX_JOB_ATTEMPTS: z.coerce.number().int().positive().default(5),

    EMAIL_PROVIDER: z.enum(['smtp', 'http']).default('smtp'),
    EMAIL_FROM: z.string().email(),
    SMTP_HOST: optionalNonEmpty,
    SMTP_PORT: z.preprocess(
      (v) => (v === undefined || v === '' ? undefined : v),
      z.coerce.number().int().min(1).max(65535).optional(),
    ),
    EMAIL_API_URL: optionalUrl,
    EMAIL_API_KEY: optionalNonEmpty,

    RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
    RATE_LIMIT_ENABLED: booleanFromEnv(true),
  })
  .superRefine((val, ctx) => {
    if (val.NODE_ENV === 'production') {
      if (!val.APP_BASE_URL.startsWith('https://')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['APP_BASE_URL'],
          message: 'APP_BASE_URL must use https:// in production',
        });
      }
      if (val.BOOKING_STRATEGY === 'naive') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['BOOKING_STRATEGY'],
          message: 'BOOKING_STRATEGY=naive is forbidden in production',
        });
      }
      if (!val.RATE_LIMIT_ENABLED) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['RATE_LIMIT_ENABLED'],
          message: 'RATE_LIMIT_ENABLED=false is forbidden in production',
        });
      }
    }

    if (val.EMAIL_PROVIDER === 'smtp') {
      if (!val.SMTP_HOST) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SMTP_HOST'],
          message: 'SMTP_HOST is required when EMAIL_PROVIDER=smtp',
        });
      }
      if (!val.SMTP_PORT) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SMTP_PORT'],
          message: 'SMTP_PORT is required when EMAIL_PROVIDER=smtp',
        });
      }
    }

    if (val.EMAIL_PROVIDER === 'http') {
      if (!val.EMAIL_API_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['EMAIL_API_URL'],
          message: 'EMAIL_API_URL is required when EMAIL_PROVIDER=http',
        });
      }
      if (!val.EMAIL_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['EMAIL_API_KEY'],
          message: 'EMAIL_API_KEY is required when EMAIL_PROVIDER=http',
        });
      }
    }
  });

export type Env = z.infer<typeof envSchema> & {
  readonly COOKIE_SECURE: boolean;
};

export function parseEnv(raw: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const key = issue.path.length > 0 ? issue.path.join('.') : 'ENV';
        return `${key}: ${issue.message}`;
      })
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  return {
    ...result.data,
    COOKIE_SECURE:
      result.data.NODE_ENV === 'production' || result.data.APP_BASE_URL.startsWith('https://'),
  };
}

let cachedEnv: Env | null = null;

export function initEnv(raw: Record<string, string | undefined> = process.env): Env {
  cachedEnv = parseEnv(raw);
  return cachedEnv;
}

export function getEnv(): Env {
  if (!cachedEnv) {
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}

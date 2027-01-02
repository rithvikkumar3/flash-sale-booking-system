import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { Env } from '../config/env.js';
import { PrismaClient } from './generated/prisma/client.js';

export interface DbClients {
  prisma: PrismaClient;
  pool: Pool;
  disconnect: () => Promise<void>;
}

export function createDbClients(databaseUrl: string): DbClients {
  const pool = new Pool({ connectionString: databaseUrl });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  return {
    prisma,
    pool,
    disconnect: async () => {
      await prisma.$disconnect();
      await pool.end();
    },
  };
}

export async function validateDatabaseSafety(pool: Pool, env: Env): Promise<void> {
  const requiresExperimentMarker = env.BOOKING_STRATEGY === 'naive' || !env.RATE_LIMIT_ENABLED;

  const markerTableRes = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'experiment_markers'
    ) AS "exists"`,
  );
  const hasMarkerTable = Boolean(markerTableRes.rows[0]?.exists);

  if (requiresExperimentMarker) {
    if (env.NODE_ENV === 'production') {
      throw new Error('Unsafe configuration: naive strategy or disabled rate limit in production');
    }
    if (!hasMarkerTable) {
      throw new Error(
        'Refusing to start: BOOKING_STRATEGY=naive or RATE_LIMIT_ENABLED=false requires an experiment database with experiment_markers',
      );
    }
    const markerCountRes = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS "count" FROM "experiment_markers" WHERE "marker" = 'EXPERIMENT_DB'`,
    );
    const markerCount = Number(markerCountRes.rows[0]?.count ?? '0');
    if (markerCount < 1) {
      throw new Error('Refusing to start: target database lacks explicit EXPERIMENT_DB marker row');
    }
  } else if (hasMarkerTable) {
    // Prevent accidentally running normal production/app mode against the experiment DB
    const markerCountRes = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS "count" FROM "experiment_markers" WHERE "marker" = 'EXPERIMENT_DB'`,
    );
    if (Number(markerCountRes.rows[0]?.count ?? '0') > 0 && env.NODE_ENV === 'production') {
      throw new Error('Refusing to start production app against an experiment database');
    }
  }
}

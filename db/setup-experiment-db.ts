import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import { initEnv } from '../config/env.js';

async function setupExperimentDatabase(): Promise<void> {
  const env = initEnv();
  if (!env.EXPERIMENT_DATABASE_URL) {
    throw new Error('EXPERIMENT_DATABASE_URL must be set to initialize the experiment database');
  }
  if (env.EXPERIMENT_DATABASE_URL === env.DATABASE_URL) {
    throw new Error('EXPERIMENT_DATABASE_URL must be different from DATABASE_URL');
  }

  const pool = new Pool({ connectionString: env.EXPERIMENT_DATABASE_URL });
  try {
    const migrationsDir = path.resolve(import.meta.dirname, 'prisma/migrations');
    const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
    const migrationDirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    await pool.query('BEGIN');
    // Reset public schema in experiment DB cleanly before applying schema without partial unique index
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');

    for (const dir of migrationDirs) {
      const sqlPath = path.join(migrationsDir, dir, 'migration.sql');
      const sql = await fs.readFile(sqlPath, 'utf8');
      await pool.query(sql);
    }

    // Remove partial unique index so each locking strategy is judged on its own
    await pool.query('DROP INDEX IF EXISTS "uq_active_booking_per_seat";');

    // Mark database explicitly as an experiment database (never added to main DB)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS "experiment_markers" (
        "id" SERIAL PRIMARY KEY,
        "marker" TEXT NOT NULL UNIQUE,
        "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO "experiment_markers" ("marker") VALUES ('EXPERIMENT_DB')
      ON CONFLICT ("marker") DO NOTHING;
    `);

    await pool.query('COMMIT');
    console.log(
      'Experiment database initialized successfully (without uq_active_booking_per_seat).',
    );
  } catch (err) {
    await pool.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await pool.end();
  }
}

setupExperimentDatabase().catch((err: unknown) => {
  console.error('Failed to setup experiment database:', err);
  process.exit(1);
});

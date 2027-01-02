import { Pool } from 'pg';
import { initEnv } from '../config/env.js';

async function verifyExperiment(): Promise<void> {
  const env = initEnv();
  if (!env.EXPERIMENT_DATABASE_URL) {
    throw new Error('EXPERIMENT_DATABASE_URL must be set');
  }

  const pool = new Pool({ connectionString: env.EXPERIMENT_DATABASE_URL });
  try {
    const summaryRes = await pool.query<{
      oversold_seats: number;
      total_active_bookings: number;
      seats_with_bookings: number;
    }>(`
      SELECT
        COUNT(*) FILTER (WHERE active_count > 1)::int AS oversold_seats,
        COALESCE(SUM(active_count), 0)::int AS total_active_bookings,
        COUNT(*) FILTER (WHERE active_count >= 1)::int AS seats_with_bookings
      FROM (
        SELECT seat_id, COUNT(*)::int AS active_count
        FROM bookings
        WHERE status IN ('PENDING', 'CONFIRMED')
        GROUP BY seat_id
      ) per_seat
    `);

    const detailsRes = await pool.query<{ seat_id: string; active_bookings: number }>(`
      SELECT seat_id, COUNT(*)::int AS active_bookings
      FROM bookings
      WHERE status IN ('PENDING', 'CONFIRMED')
      GROUP BY seat_id
      HAVING COUNT(*) > 1
      ORDER BY active_bookings DESC
      LIMIT 20
    `);

    console.log('Experiment verification summary:', summaryRes.rows[0]);
    if (detailsRes.rows.length > 0) {
      console.log('Sample oversold seats:', detailsRes.rows);
    }
  } finally {
    await pool.end();
  }
}

verifyExperiment().catch((err: unknown) => {
  console.error('Verification query failed:', err);
  process.exit(1);
});

import crypto from 'node:crypto';
import { z } from 'zod';
import { initEnv } from '../config/env.js';
import { createDbClients } from '../db/client.js';
import { hashPassword } from '../services/auth.service.js';

const argsSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'Admin password must be at least 8 characters'),
});

function parseCliArgs(argv: string[]): { email?: string; password?: string } {
  const out: { email?: string; password?: string } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--email' && argv[i + 1]) {
      out.email = argv[i + 1]!;
      i += 1;
    } else if (arg === '--password' && argv[i + 1]) {
      out.password = argv[i + 1]!;
      i += 1;
    }
  }
  return out;
}

async function seedAdmin(): Promise<void> {
  const env = initEnv();
  const parsed = argsSchema.safeParse(parseCliArgs(process.argv.slice(2)));
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(
      `Usage: npm run db:seed:admin -- --email <admin-email> --password <min-8-chars> (${details})`,
    );
  }

  const email = parsed.data.email.trim().toLowerCase();
  const passwordHash = await hashPassword(parsed.data.password);
  const db = createDbClients(env.DATABASE_URL);

  try {
    const res = await db.pool.query<{ id: string; email: string; role: string }>(
      `INSERT INTO users (id, email, password_hash, role)
       VALUES ($1, $2, $3, 'admin')
       ON CONFLICT (email) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             role = 'admin'
       RETURNING id, email, role`,
      [crypto.randomUUID(), email, passwordHash],
    );
    const admin = res.rows[0]!;
    console.log(`Seeded admin user: id=${admin.id} email=${admin.email} role=${admin.role}`);
  } finally {
    await db.disconnect();
  }
}

seedAdmin().catch((err: unknown) => {
  console.error('Admin seed failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});

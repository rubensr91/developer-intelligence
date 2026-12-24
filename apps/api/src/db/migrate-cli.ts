import { requireDatabaseUrl, parsePoolMax } from './config';
import { createPool } from './pool';
import { runMigrations } from './migrations';

async function main(): Promise<void> {
  const url = requireDatabaseUrl(process.env, 'DATABASE_URL');
  const max = parsePoolMax(process.env.DB_POOL_MAX);
  const pool = createPool(url, max);
  try {
    const { applied } = await runMigrations(pool);
    console.log(applied.length === 0 ? 'Migrations up to date' : `Migrations applied: ${applied.join(', ')}`);
  } finally {
    await pool.end();
  }
}

void main().catch(() => {
  console.error('Migration failed; verify database configuration and connectivity.');
  process.exitCode = 1;
});

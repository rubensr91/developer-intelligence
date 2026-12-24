import { redactSecrets, requireDatabaseUrl, parsePoolMax } from './config';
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

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Migration failed';
  console.error(redactSecrets(message));
  process.exitCode = 1;
});

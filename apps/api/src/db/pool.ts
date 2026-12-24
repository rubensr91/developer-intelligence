import { Pool } from 'pg';
import { getDatabaseConfig } from './config';

export const POOL_TIMEOUTS = {
  connectionMs: 5000,
  queryMs: 15000,
  statementMs: 15000,
  lockMs: 10000,
  idleInTransactionMs: 30000,
} as const;

export function createPool(url: string, max: number): Pool {
  const pool = new Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: POOL_TIMEOUTS.connectionMs,
    idleTimeoutMillis: 30000,
    query_timeout: POOL_TIMEOUTS.queryMs,
    statement_timeout: POOL_TIMEOUTS.statementMs,
    lock_timeout: POOL_TIMEOUTS.lockMs,
    idle_in_transaction_session_timeout: POOL_TIMEOUTS.idleInTransactionMs,
    application_name: 'developer-intelligence-api',
  });
  pool.on('error', () => {
    // Idle client errors are surfaced on the next query; never log connection details.
  });
  return pool;
}

export function createPoolFromEnv(env: NodeJS.ProcessEnv = process.env): Pool | null {
  const config = getDatabaseConfig(env);
  if (!config) return null;
  return createPool(config.url, config.poolMax);
}

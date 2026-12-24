export type DatabaseConfig = {
  url: string;
  poolMax: number;
};

const DEFAULT_POOL_MAX = 5;

export function parsePoolMax(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_POOL_MAX;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error('DB_POOL_MAX must be an integer between 1 and 10');
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
    throw new Error('DB_POOL_MAX must be an integer between 1 and 10');
  }
  return parsed;
}

export function validateDatabaseUrl(url: string, key: string): string {
  const trimmed = url.trim();
  if (!trimmed) throw new Error(`${key} is required`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${key} must be a valid PostgreSQL connection URL`);
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`${key} must use the postgres:// or postgresql:// protocol`);
  }
  if (!parsed.hostname) throw new Error(`${key} must include a host`);
  return trimmed;
}

export function getDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig | null {
  const raw = env.DATABASE_URL;
  if (raw === undefined || raw.trim() === '') return null;
  return {
    url: validateDatabaseUrl(raw, 'DATABASE_URL'),
    poolMax: parsePoolMax(env.DB_POOL_MAX),
  };
}

export function requireDatabaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  key: 'DATABASE_URL' | 'TEST_DATABASE_URL' = 'DATABASE_URL',
): string {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') throw new Error(`${key} is required`);
  return validateDatabaseUrl(raw, key);
}

export function redactSecrets(message: string): string {
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgres://[redacted]')
    .replace(/(password|pass|pwd)\s*[=:]\s*[^\s'";,]+/gi, '$1=[redacted]');
}

import type { Pool } from 'pg';

export type Migration = {
  version: string;
  sql: string;
};

const MIGRATION_LOCK_KEY = 728391042;

export const migrations: readonly Migration[] = [
  {
    version: '001_initial',
    sql: `
CREATE TABLE sources (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL,
  name text NOT NULL,
  url text NOT NULL,
  state text NOT NULL,
  last_checked_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, name)
);

CREATE TABLE radar_articles (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id bigint NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  title text NOT NULL,
  url text NOT NULL,
  published_at timestamptz NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, url)
);

CREATE INDEX radar_articles_published_at_idx ON radar_articles (published_at DESC);

CREATE TABLE jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id bigint NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  external_id text NOT NULL,
  title text NOT NULL,
  company text,
  location text,
  url text NOT NULL,
  description text,
  published_at timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, external_id)
);

CREATE INDEX jobs_published_at_idx ON jobs (published_at DESC);

CREATE TABLE skills (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  normalized_name text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE job_skills (
  job_id bigint NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  skill_id bigint NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  required boolean NOT NULL DEFAULT false,
  PRIMARY KEY (job_id, skill_id)
);

CREATE INDEX job_skills_skill_id_idx ON job_skills (skill_id);
`,
  },
  {
    version: '002_radar_metadata',
    sql: `
ALTER TABLE radar_articles
  ADD COLUMN categories text[] NOT NULL DEFAULT '{}';
`,
  },
  {
    version: '003_job_metadata',
    sql: `
ALTER TABLE jobs
  ADD COLUMN country text,
  ADD COLUMN workplace_type text,
  ADD COLUMN salary jsonb,
  ADD COLUMN requirements text[] NOT NULL DEFAULT '{}';
`,
  },
];

export const MIGRATIONS = migrations;

export async function runMigrations(
  pool: Pool,
  list: readonly Migration[] = migrations,
): Promise<{ applied: string[] }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const existingResult = await client.query<{ version: string }>('SELECT version FROM schema_migrations');
    const existing = new Set(existingResult.rows.map((row) => row.version));
    const applied: string[] = [];
    for (const migration of list) {
      if (existing.has(migration.version)) continue;
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [migration.version]);
      existing.add(migration.version);
      applied.push(migration.version);
    }
    await client.query('COMMIT');
    return { applied };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors; the original failure is more useful.
    }
    throw error;
  } finally {
    client.release();
  }
}

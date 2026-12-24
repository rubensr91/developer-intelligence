import type { Pool } from 'pg';
import type { RadarCollection, RadarItem, RadarSourceOutcome, RadarSourceState } from '../radar';

export type Queryable = {
  query: Pool['query'];
};

type SourceStateRow = {
  name: string;
  state: string;
  last_checked_at: Date | string | null;
  last_success_at: Date | string | null;
};

type SourceIdRow = { id: string };

type RadarArticleRow = {
  title: string;
  url: string;
  published_at: Date | string;
  source: string;
  categories: string[] | null;
};

type SkillRow = {
  id: string;
  name: string;
  normalized_name: string;
};

export function normalizeSkillName(name: string): string {
  return name.trim().toLowerCase();
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export async function ensureSource(
  db: Queryable,
  source: { kind: string; name: string; url: string; state?: string },
): Promise<string> {
  if (!source.kind.trim() || !source.name.trim() || !source.url.trim()) {
    throw new Error('Source kind, name and url are required');
  }
  const result = await db.query<SourceIdRow>(
    `INSERT INTO sources (kind, name, url, state)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (kind, name) DO UPDATE SET
       url = EXCLUDED.url,
       updated_at = now()
     RETURNING id`,
    [source.kind.trim(), source.name.trim(), source.url.trim(), source.state ?? 'configured'],
  );
  return result.rows[0].id;
}

export class RadarRepository {
  constructor(private readonly pool: Pool) {}

  private async upsertRadarSource(
    client: Queryable,
    outcome: RadarSourceOutcome,
    checkedAt: string,
  ): Promise<string> {
    const result = await client.query<SourceIdRow>(
      `INSERT INTO sources (kind, name, url, state, last_checked_at, last_success_at, last_error, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $5)
       ON CONFLICT (kind, name) DO UPDATE SET
         url = EXCLUDED.url,
         state = EXCLUDED.state,
         last_checked_at = EXCLUDED.last_checked_at,
         last_success_at = COALESCE(EXCLUDED.last_success_at, sources.last_success_at),
         last_error = EXCLUDED.last_error,
         updated_at = EXCLUDED.updated_at
       RETURNING id`,
      [
        outcome.kind,
        outcome.source,
        outcome.feedUrl,
        outcome.ok ? 'ok' : 'failed',
        checkedAt,
        outcome.ok ? checkedAt : null,
        outcome.ok ? null : (outcome.error ?? 'source_unavailable'),
      ],
    );
    return result.rows[0].id;
  }

  private async upsertRadarArticle(
    client: Queryable,
    sourceId: string,
    item: RadarItem,
    checkedAt: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO radar_articles (source_id, title, url, published_at, categories, first_seen_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (source_id, url) DO UPDATE SET
         title = EXCLUDED.title,
         published_at = EXCLUDED.published_at,
         categories = EXCLUDED.categories,
         updated_at = EXCLUDED.updated_at`,
      [sourceId, item.title, item.url, item.publishedAt, item.categories, checkedAt],
    );
  }

  private async listSourceStates(
    client: Queryable,
    outcomes: readonly RadarSourceOutcome[],
  ): Promise<RadarSourceState[]> {
    if (outcomes.length === 0) return [];
    const result = await client.query<SourceStateRow>(
      `SELECT s.name, s.state, s.last_checked_at, s.last_success_at
       FROM sources s
       JOIN unnest($1::text[], $2::text[]) AS wanted(kind, name)
         ON s.kind = wanted.kind AND s.name = wanted.name
       ORDER BY s.name`,
      [outcomes.map((outcome) => outcome.kind), outcomes.map((outcome) => outcome.source)],
    );
    return result.rows.map((row) => ({
      source: row.name,
      state: row.state,
      lastCheckedAt: toIso(row.last_checked_at),
      lastSuccessAt: toIso(row.last_success_at),
    }));
  }

  async persistCollection(collection: RadarCollection): Promise<RadarSourceState[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const outcome of collection.sources) {
        const sourceId = await this.upsertRadarSource(client, outcome, collection.checkedAt);
        if (!outcome.ok) continue;
        for (const item of outcome.items) {
          if (item.source !== outcome.source) continue;
          await this.upsertRadarArticle(client, sourceId, item, collection.checkedAt);
        }
      }
      const states = await this.listSourceStates(client, collection.sources);
      await client.query('COMMIT');
      return states;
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

  async listArticles(sourceName?: string): Promise<RadarItem[]> {
    const result = sourceName
      ? await this.pool.query<RadarArticleRow>(
          `SELECT a.title, a.url, a.published_at, a.categories, s.name AS source
           FROM radar_articles a
           JOIN sources s ON s.id = a.source_id
           WHERE s.name = $1
           ORDER BY a.published_at DESC, a.url ASC`,
          [sourceName],
        )
      : await this.pool.query<RadarArticleRow>(
          `SELECT a.title, a.url, a.published_at, a.categories, s.name AS source
           FROM radar_articles a
           JOIN sources s ON s.id = a.source_id
           ORDER BY a.published_at DESC, a.url ASC`,
        );
    return result.rows.map((row) => ({
      title: row.title,
      url: row.url,
      publishedAt: toIso(row.published_at) ?? row.published_at.toString(),
      source: row.source,
      categories: Array.isArray(row.categories) ? row.categories : [],
    }));
  }
}

export type JobInput = {
  sourceKind: string;
  sourceName: string;
  sourceUrl: string;
  externalId: string;
  title: string;
  company?: string | null;
  location?: string | null;
  url: string;
  description?: string | null;
  publishedAt?: string | null;
};

export class JobRepository {
  constructor(private readonly db: Queryable) {}

  async upsert(job: JobInput): Promise<string> {
    if (!job.externalId.trim() || !job.title.trim() || !job.url.trim()) {
      throw new Error('Job externalId, title and url are required');
    }
    const sourceId = await ensureSource(this.db, {
      kind: job.sourceKind,
      name: job.sourceName,
      url: job.sourceUrl,
    });
    const result = await this.db.query<{ id: string }>(
      `INSERT INTO jobs (source_id, external_id, title, company, location, url, description, published_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (source_id, external_id) DO UPDATE SET
         title = EXCLUDED.title,
         company = EXCLUDED.company,
         location = EXCLUDED.location,
         url = EXCLUDED.url,
         description = EXCLUDED.description,
         published_at = EXCLUDED.published_at,
         updated_at = now()
       RETURNING id`,
      [
        sourceId,
        job.externalId.trim(),
        job.title.trim(),
        job.company ?? null,
        job.location ?? null,
        job.url.trim(),
        job.description ?? null,
        job.publishedAt ?? null,
      ],
    );
    return result.rows[0].id;
  }
}

export type Skill = {
  id: string;
  name: string;
  normalizedName: string;
};

export class SkillRepository {
  constructor(private readonly db: Queryable) {}

  async upsert(name: string): Promise<Skill> {
    const normalized = normalizeSkillName(name);
    if (!normalized) throw new Error('Skill name is required');
    const result = await this.db.query<SkillRow>(
      `INSERT INTO skills (name, normalized_name)
       VALUES ($1, $2)
       ON CONFLICT (normalized_name) DO UPDATE SET
         name = EXCLUDED.name,
         updated_at = now()
       RETURNING id, name, normalized_name`,
      [name.trim(), normalized],
    );
    const row = result.rows[0];
    return { id: row.id, name: row.name, normalizedName: row.normalized_name };
  }

  async linkJob(jobId: string, skillId: string, required: boolean): Promise<void> {
    await this.db.query(
      `INSERT INTO job_skills (job_id, skill_id, required)
       VALUES ($1, $2, $3)
       ON CONFLICT (job_id, skill_id) DO UPDATE SET
         required = EXCLUDED.required`,
      [jobId, skillId, required],
    );
  }
}

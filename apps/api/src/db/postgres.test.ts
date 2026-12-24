import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { requireDatabaseUrl } from './config';
import { migrations, runMigrations } from './migrations';
import { JobRepository, RadarRepository, SkillRepository } from './repositories';
import { RadarService } from '../radar-service';
import { JobsService } from '../jobs-service';
import { RADAR_SOURCE_CATALOG } from '../radar-sources';

const rawTestUrl = (process.env.TEST_DATABASE_URL ?? '').trim();

if (!rawTestUrl) {
  test('TEST_DATABASE_URL is required for test:postgres', () => {
    throw new Error('TEST_DATABASE_URL is required for test:postgres');
  });
} else {
  const testUrl = requireDatabaseUrl(process.env, 'TEST_DATABASE_URL');

  type SourceReply = { status: number; body?: unknown } | 'throw';

  function sourceById(id: string): string {
    const definition = RADAR_SOURCE_CATALOG.find((candidate) => candidate.id === id);
    if (!definition) throw new Error('Missing source definition: ' + id);
    return definition.source;
  }

  function release(source: string, tag: string, publishedAt: string) {
    return {
      draft: false,
      prerelease: false,
      html_url: `https://github.com/${source}/releases/tag/${tag}`,
      published_at: publishedAt,
      tag_name: tag,
      name: `Release ${tag}`,
    };
  }

  function rssFeed(
    items: Array<{
      title: string;
      link: string;
      pubDate: string;
      categories?: string[];
    }>,
  ): string {
    const entries = items
      .map((item) => {
        const categories = (item.categories ?? [])
          .map((category) => `<category>${category}</category>`)
          .join('');
        return `<item><title>${item.title}</title><link>${item.link}</link><pubDate>${item.pubDate}</pubDate>${categories}<description><![CDATA[<p>hidden</p>]]></description><author>hidden</author></item>`;
      })
      .join('');
    return `<?xml version="1.0"?><rss version="2.0"><channel><title>Synthetic</title>${entries}</channel></rss>`;
  }

  function fakeFetcher(replies: Record<string, SourceReply>): typeof fetch {
    return async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      const definition = RADAR_SOURCE_CATALOG.find((candidate) => candidate.feedUrl === url);
      if (!definition) return new Response('unexpected source', { status: 500 });
      const reply = replies[definition.source] ?? replies[definition.id];
      if (!reply) return new Response('unexpected source', { status: 500 });
      if (reply === 'throw') throw new Error('network disabled');
      if (reply.status !== 200) return new Response('error', { status: reply.status });
      if (definition.kind === 'rss') {
        return new Response(String(reply.body ?? ''), {
          status: 200,
          headers: { 'content-type': 'application/rss+xml' },
        });
      }
      return new Response(JSON.stringify(reply.body ?? []), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
  }

  async function withTempSchema(run: (context: { makePool: () => Pool; schema: string }) => Promise<void>) {
    const schema = `di_test_${randomBytes(8).toString('hex')}`;
    const admin = new Pool({ connectionString: testUrl, max: 1 });
    const pools: Pool[] = [];
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const makePool = () => {
        const pool = new Pool({
          connectionString: testUrl,
          max: 5,
          options: `-c search_path=${schema}`,
          connectionTimeoutMillis: 5000,
        });
        pool.on('error', () => undefined);
        pools.push(pool);
        return pool;
      };
      await run({ makePool, schema });
    } finally {
      await Promise.allSettled(
        pools.map(async (pool) => {
          try {
            await pool.end();
          } catch {
            // The pool may already be closed by a failed connection attempt.
          }
        }),
      );
      try {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await admin.end();
      }
    }
  }

  test('migrations are transactional, repeatable and safe under concurrency', async () => {
    await withTempSchema(async ({ makePool, schema }) => {
      const pool = makePool();
      const current = await pool.query<{ schema: string }>('SELECT current_schema() AS schema');
      assert.equal(current.rows[0].schema, schema);

      await assert.rejects(() =>
        runMigrations(pool, [
          { version: '000_valid', sql: 'CREATE TABLE rollback_probe (id integer PRIMARY KEY)' },
          { version: '000_broken', sql: 'CREATE TABLE broken (' },
        ]),
      );
      const afterRollback = await pool.query<{ probe: string | null; applied: string | null }>(
        `SELECT to_regclass('rollback_probe') AS probe, to_regclass('schema_migrations') AS applied`,
      );
      assert.equal(afterRollback.rows[0].probe, null);
      assert.equal(afterRollback.rows[0].applied, null);

      const expectedVersions = migrations.map((migration) => migration.version);
      const concurrent = await Promise.all([runMigrations(pool), runMigrations(pool), runMigrations(pool)]);
      assert.deepEqual(
        concurrent.flatMap((result) => result.applied),
        expectedVersions,
      );

      const repeated = await runMigrations(pool);
      assert.deepEqual(repeated.applied, []);
      const versions = await pool.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      assert.deepEqual(
        versions.rows.map((row) => row.version),
        expectedVersions,
      );
      const tables = await pool.query<{ tablename: string }>(
        'SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename',
      );
      assert.deepEqual(
        tables.rows.map((row) => row.tablename),
        ['job_skills', 'jobs', 'radar_articles', 'schema_migrations', 'skills', 'sources'],
      );
      const columns = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'radar_articles'
         ORDER BY column_name`,
      );
      assert.ok(columns.rows.some((row) => row.column_name === 'categories'));
      const jobColumns = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'jobs'
         ORDER BY column_name`,
      );
      const employeeColumns = jobColumns.rows.map((row) => row.column_name);
      assert.ok(employeeColumns.includes('country'));
      assert.ok(employeeColumns.includes('workplace_type'));
      assert.ok(employeeColumns.includes('salary'));
      assert.ok(employeeColumns.includes('requirements'));
    });
  });

  test('migration 002 retains legacy rows and adds empty categories metadata', async () => {
    await withTempSchema(async ({ makePool }) => {
      const pool = makePool();
      await runMigrations(pool, [migrations[0]]);
      const legacySource = await pool.query<{ id: string }>(
        `INSERT INTO sources (kind, name, url, state)
         VALUES ('github', 'legacy/source', 'https://api.github.com/repos/legacy/source/releases?per_page=5', 'ok')
         RETURNING id`,
      );
      await pool.query(
        `INSERT INTO radar_articles (source_id, title, url, published_at)
         VALUES ($1, 'Legacy release', 'https://github.com/legacy/source/releases/tag/v1', '2025-01-01T00:00:00Z')`,
        [legacySource.rows[0].id],
      );
      const migrated = await runMigrations(pool);
      assert.deepEqual(migrated.applied, ['002_radar_metadata', '003_job_metadata']);
      const rows = await pool.query<{ categories: string[] }>(
        'SELECT categories FROM radar_articles WHERE url = $1',
        ['https://github.com/legacy/source/releases/tag/v1'],
      );
      assert.deepEqual(rows.rows[0].categories, []);
      const count = await pool.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM radar_articles',
      );
      assert.equal(count.rows[0].count, 1);
    });
  });

  test('radar persists deduplicated articles and keeps failed sources isolated across pools', async () => {
    await withTempSchema(async ({ makePool }) => {
      const pool1 = makePool();
      await runMigrations(pool1);
      const angular = sourceById('angular-releases');
      const typescript = sourceById('typescript-releases');
      const mcp = sourceById('mcp-releases');
      const openai = sourceById('openai-releases');
      const env = { RADAR_SOURCES: 'angular-releases,typescript-releases,mcp-releases,openai-releases' };

      const initialReleases = [
        release(angular, 'v1', '2026-01-01T00:00:00Z'),
        release(angular, 'v1', '2026-01-01T00:00:00Z'),
        release(typescript, 'ts1', '2026-02-01T00:00:00Z'),
        release(mcp, 'm1', '2026-03-01T00:00:00Z'),
        release(openai, 'o1', '2026-04-01T00:00:00Z'),
      ];
      const service1 = new RadarService({
        pool: pool1,
        env,
        fetcher: fakeFetcher({
          [angular]: { status: 200, body: initialReleases },
          [typescript]: { status: 200, body: [release(typescript, 'ts1', '2026-02-01T00:00:00Z')] },
          [mcp]: { status: 200, body: [release(mcp, 'm1', '2026-03-01T00:00:00Z')] },
          [openai]: { status: 200, body: [release(openai, 'o1', '2026-04-01T00:00:00Z')] },
        }),
      });
      const first = await service1.getRadar();
      if (!('persisted' in first)) throw new Error('Expected stored radar response');
      assert.equal(first.status, 'ok');
      assert.equal(first.persisted, true);
      assert.equal(first.storage, 'postgres');
      assert.equal(first.items.length, 4);
      assert.equal(first.sources.length, 4);
      assert.ok(first.sources.every((source) => source.state === 'ok'));
      assert.ok(Object.values(first.sourceStatus).every((state) => state === 'ok'));
      const firstTypeScript = first.sources.find((source) => source.source === typescript);
      assert.ok(firstTypeScript);
      assert.equal(firstTypeScript.lastSuccessAt, first.checkedAt);

      const pool2 = makePool();
      const service2 = new RadarService({
        pool: pool2,
        env,
        fetcher: fakeFetcher({
          [angular]: {
            status: 200,
            body: [
              release(angular, 'v1', '2026-01-01T00:00:00Z'),
              release(angular, 'v2', '2026-01-02T00:00:00Z'),
            ],
          },
          [typescript]: { status: 503 },
          [mcp]: { status: 200, body: [release(mcp, 'm1', '2026-03-01T00:00:00Z')] },
          [openai]: { status: 200, body: [release(openai, 'o1', '2026-04-01T00:00:00Z')] },
        }),
      });
      const second = await service2.getRadar();
      if (!('persisted' in second)) throw new Error('Expected stored radar response');
      assert.equal(second.status, 'partial');
      assert.equal(second.persisted, true);
      assert.equal(second.storage, 'postgres');
      assert.deepEqual(second.failedSources, [typescript]);
      assert.equal(second.sourceStatus[typescript], 'failed');
      assert.equal(second.items.some((item) => item.source === typescript), false);
      assert.equal(second.items.length, 4);
      const secondTypeScript = second.sources.find((source) => source.source === typescript);
      assert.ok(secondTypeScript);
      assert.equal(secondTypeScript.state, 'failed');
      assert.equal(secondTypeScript.lastCheckedAt, second.checkedAt);
      assert.equal(secondTypeScript.lastSuccessAt, first.checkedAt);

      const pool3 = makePool();
      const repository = new RadarRepository(pool3);
      const stored = await repository.listArticles();
      assert.equal(stored.length, 5);
      assert.equal(stored.filter((item) => item.source === typescript).length, 1);
      const angularV1 = await pool3.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM radar_articles
         WHERE url = $1`,
        [`https://github.com/${angular}/releases/tag/v1`],
      );
      assert.equal(angularV1.rows[0].count, 1);
      const persistedSource = await pool3.query<{ state: string; last_success_at: Date | string }>(
        'SELECT state, last_success_at FROM sources WHERE name = $1',
        [typescript],
      );
      assert.equal(persistedSource.rows[0].state, 'failed');
      assert.equal(new Date(persistedSource.rows[0].last_success_at).toISOString(), first.checkedAt);

      const allFailed = new RadarService({
        pool: pool3,
        env,
        fetcher: fakeFetcher({
          [angular]: { status: 503 },
          [typescript]: { status: 503 },
          [mcp]: { status: 503 },
          [openai]: { status: 503 },
        }),
      });
      const third = await allFailed.getRadar();
      if (!('persisted' in third)) throw new Error('Expected stored radar response');
      assert.equal(third.status, 'unavailable');
      assert.equal(third.persisted, true);
      assert.equal(third.storage, 'postgres');
      assert.deepEqual(third.items, []);
      assert.equal((await repository.listArticles()).length, 5);
    });
  });

  test('radar persists RSS sources and categories while retaining legacy rows', async () => {
    await withTempSchema(async ({ makePool }) => {
      const pool = makePool();
      await runMigrations(pool);
      const legacySource = await pool.query<{ id: string }>(
        `INSERT INTO sources (kind, name, url, state)
         VALUES ('github', 'modelcontextprotocol/specification',
           'https://api.github.com/repos/modelcontextprotocol/specification/releases?per_page=5', 'ok')
         RETURNING id`,
      );
      await pool.query(
        `INSERT INTO radar_articles (source_id, title, url, published_at)
         VALUES ($1, 'Legacy release',
           'https://github.com/modelcontextprotocol/specification/releases/tag/v1',
           '2025-01-01T00:00:00Z')`,
        [legacySource.rows[0].id],
      );
      const python = sourceById('python-blog');
      const cloudflare = sourceById('cloudflare-blog');
      const service = new RadarService({
        pool,
        env: { RADAR_SOURCES: 'python-blog,cloudflare-blog' },
        fetcher: fakeFetcher({
          [python]: {
            status: 200,
            body: rssFeed([
              {
                title: 'Python release',
                link: 'https://blog.python.org/release',
                pubDate: 'Thu, 01 Jan 2026 00:00:00 GMT',
                categories: ['releases', 'docs'],
              },
              {
                title: 'Python previous',
                link: 'https://blog.python.org/previous',
                pubDate: 'Mon, 01 Dec 2025 00:00:00 GMT',
              },
            ]),
          },
          [cloudflare]: {
            status: 200,
            body: rssFeed([
              {
                title: 'Cloudflare AI',
                link: 'https://blog.cloudflare.com/ai',
                pubDate: 'Fri, 02 Jan 2026 00:00:00 GMT',
                categories: ['AI'],
              },
            ]),
          },
        }),
      });
      const result = await service.getRadar();
      if (!('persisted' in result)) throw new Error('Expected stored radar response');
      assert.equal(result.status, 'ok');
      assert.equal(result.persisted, true);
      assert.equal(result.storage, 'postgres');
      assert.equal(result.items.length, 3);
      assert.equal(result.items.some((item) => item.url.includes('specification')), false);
      assert.equal(result.sources.length, 2);
      assert.ok(
        result.items.some(
          (item) => item.source === python && item.categories.includes('docs'),
        ),
      );

      const storedSources = await pool.query<{ kind: string; name: string; url: string }>(
        'SELECT kind, name, url FROM sources ORDER BY kind, name',
      );
      assert.ok(
        storedSources.rows.some(
          (source) =>
            source.kind === 'rss' &&
            source.name === python &&
            source.url === 'https://blog.python.org/rss.xml',
        ),
      );
      assert.ok(
        storedSources.rows.some(
          (source) =>
            source.kind === 'github' && source.name === 'modelcontextprotocol/specification',
        ),
      );
      const storedCategories = await pool.query<{ categories: string[] }>(
        `SELECT a.categories FROM radar_articles a
         JOIN sources s ON s.id = a.source_id
         WHERE s.name = $1 AND a.url = $2`,
        [python, 'https://blog.python.org/release'],
      );
      assert.deepEqual(storedCategories.rows[0].categories, ['releases', 'docs']);
      const legacyCount = await pool.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM radar_articles WHERE url = $1',
        ['https://github.com/modelcontextprotocol/specification/releases/tag/v1'],
      );
      assert.equal(legacyCount.rows[0].count, 1);

      const filtered = await service.getRadar({ source: cloudflare });
      assert.equal(filtered.items.length, 1);
      assert.equal(filtered.items[0].source, cloudflare);
      assert.equal(filtered.items.some((item) => item.url.includes('specification')), false);
      await service.close();
    });
  });

  test('jobs persist fresh lever metadata, deduplicate and hide history when sources fail', async () => {
    await withTempSchema(async ({ makePool }) => {
      const pool = makePool();
      await runMigrations(pool);
      const env = { JOBS_LEVER_SOURCES: 'synthetic-one@global' };
      const posting = (overrides: Record<string, unknown> = {}) => ({
        id: 'post-1',
        text: 'Synthetic Engineer',
        hostedUrl: 'https://jobs.lever.co/synthetic-one/post-1',
        country: 'ES',
        workplaceType: 'remote',
        salaryRange: {
          currency: 'EUR',
          interval: 'per-year-salary',
          min: 30000,
          max: 40000,
        },
        lists: [
          {
            text: 'Requirements',
            content: '<ul><li>TypeScript</li><li>Node.js</li></ul>',
          },
        ],
        ...overrides,
      });
      const service = new JobsService({
        pool,
        env,
        fetcher: async (input) => {
          assert.ok(
            String(input).startsWith(
              'https://api.lever.co/v0/postings/synthetic-one?',
            ),
          );
          return new Response(
            JSON.stringify([
              posting(),
              posting(),
              posting({
                id: 'post-2',
                text: 'Synthetic Hybrid',
                hostedUrl: 'https://jobs.lever.co/synthetic-one/post-2',
                workplaceType: 'hybrid',
                country: 'FR',
              }),
              {
                id: 'bad',
                text: 'Bad link',
                hostedUrl: 'https://evil.example/synthetic-one/bad',
              },
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const first = await service.getJobs();
      if (!('persisted' in first)) throw new Error('Expected stored jobs response');
      assert.equal(first.status, 'ok');
      assert.equal(first.persisted, true);
      assert.equal(first.storage, 'postgres');
      assert.equal(first.items.length, 2);
      assert.equal(first.sources.length, 1);
      assert.equal(first.sources[0].source, 'lever:synthetic-one@global');
      assert.equal(first.sources[0].state, 'ok');
      assert.equal(first.sources[0].lastSuccessAt, first.checkedAt);

      const repository = new JobRepository(pool);
      const stored = await repository.listJobs();
      assert.equal(stored.length, 2);
      const storedRemote = stored.find((job) => job.externalId === 'post-1');
      assert.ok(storedRemote);
      assert.equal(storedRemote.source, 'lever:synthetic-one@global');
      assert.equal(storedRemote.country, 'ES');
      assert.equal(storedRemote.workplaceType, 'remote');
      assert.deepEqual(storedRemote.salary, {
        currency: 'EUR',
        interval: 'per-year-salary',
        min: 30000,
        max: 40000,
      });
      assert.deepEqual(storedRemote.requirements, ['TypeScript', 'Node.js']);

      const sourceRow = await pool.query<{
        kind: string;
        name: string;
        url: string;
        state: string;
      }>('SELECT kind, name, url, state FROM sources WHERE name = $1', [
        'lever:synthetic-one@global',
      ]);
      assert.deepEqual(sourceRow.rows[0], {
        kind: 'lever',
        name: 'lever:synthetic-one@global',
        url: 'https://api.lever.co/v0/postings/synthetic-one',
        state: 'ok',
      });

      const failedService = new JobsService({
        pool,
        env,
        fetcher: async () => new Response('down', { status: 503 }),
      });
      const failed = await failedService.getJobs();
      if (!('persisted' in failed)) throw new Error('Expected stored jobs response');
      assert.equal(failed.status, 'unavailable');
      assert.equal(failed.persisted, true);
      assert.equal(failed.storage, 'postgres');
      assert.deepEqual(failed.items, []);
      assert.deepEqual(failed.failedSources, ['lever:synthetic-one@global']);
      assert.equal(failed.sources[0].state, 'failed');
      assert.equal(failed.sources[0].lastSuccessAt, first.checkedAt);
      assert.equal((await repository.listJobs()).length, 2);
    });
  });

  test('jobs and skills repositories deduplicate and reuse stable keys', async () => {
    await withTempSchema(async ({ makePool }) => {
      const pool = makePool();
      await runMigrations(pool);
      const jobs = new JobRepository(pool);
      const skills = new SkillRepository(pool);
      const input = {
        sourceKind: 'manual',
        sourceName: 'synthetic-fixture',
        sourceUrl: 'https://example.invalid/jobs',
        externalId: 'job-1',
        title: 'Synthetic Engineer',
        company: 'Example Corp',
        location: 'Remote',
        url: 'https://example.invalid/jobs/1',
        description: 'Synthetic description',
        publishedAt: '2026-01-01T00:00:00Z',
      };
      const jobId1 = await jobs.upsert(input);
      const jobId2 = await jobs.upsert({ ...input, title: 'Synthetic Engineer Updated' });
      assert.equal(jobId1, jobId2);
      const jobCount = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM jobs');
      assert.equal(jobCount.rows[0].count, 1);

      const skill1 = await skills.upsert('  Angular  ');
      const skill2 = await skills.upsert('angular');
      assert.equal(skill1.id, skill2.id);
      assert.equal(skill1.normalizedName, 'angular');
      const skillCount = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM skills');
      assert.equal(skillCount.rows[0].count, 1);

      await skills.linkJob(jobId1, skill1.id, true);
      await skills.linkJob(jobId1, skill1.id, false);
      const links = await pool.query<{ required: boolean }>('SELECT required FROM job_skills');
      assert.equal(links.rows.length, 1);
      assert.equal(links.rows[0].required, false);
    });
  });
}

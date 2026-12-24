import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { getDatabaseConfig, parsePoolMax, redactSecrets, requireDatabaseUrl } from './db/config';
import { migrations } from './db/migrations';
import { normalizeSkillName } from './db/repositories';
import { RadarService } from './radar-service';
import { parseRadarQuery } from './radar-filters';
import { RADAR_SOURCE_CATALOG } from './radar-sources';

const emptyFetcher: typeof fetch = async () => new Response('[]', { status: 200 });

test('database config is optional and ignores TEST_DATABASE_URL for the API', () => {
  assert.equal(getDatabaseConfig({}), null);
  assert.equal(getDatabaseConfig({ TEST_DATABASE_URL: 'postgres://user:secret@127.0.0.1:5432/test' }), null);
  assert.deepEqual(getDatabaseConfig({ DATABASE_URL: 'postgres://user:secret@127.0.0.1:5432/app' }), {
    url: 'postgres://user:secret@127.0.0.1:5432/app',
    poolMax: 5,
  });
  assert.equal(requireDatabaseUrl({ TEST_DATABASE_URL: 'postgres://user:secret@127.0.0.1:5432/test' }, 'TEST_DATABASE_URL'), 'postgres://user:secret@127.0.0.1:5432/test');
  assert.throws(() => requireDatabaseUrl({}, 'TEST_DATABASE_URL'), /TEST_DATABASE_URL is required/);
});

test('pool size is bounded and secrets are redacted from errors', () => {
  assert.equal(parsePoolMax(undefined), 5);
  assert.equal(parsePoolMax('10'), 10);
  assert.throws(() => parsePoolMax('0'), /DB_POOL_MAX/);
  assert.throws(() => parsePoolMax('11'), /DB_POOL_MAX/);
  assert.throws(() => parsePoolMax('abc'), /DB_POOL_MAX/);
  assert.equal(
    redactSecrets('failed postgres://di:example-value@127.0.0.1:5432/intelligence password=fake-placeholder-value'),
    'failed postgres://[redacted] password=[redacted]',
  );
});

test('migration list is versioned and unique', () => {
  const versions = migrations.map((migration) => migration.version);
  assert.ok(versions.length > 0);
  assert.equal(new Set(versions).size, versions.length);
  assert.deepEqual(versions, [
    '001_initial',
    '002_radar_metadata',
    '003_job_metadata',
  ]);
  const initial = migrations.find((migration) => migration.version === '001_initial');
  const metadata = migrations.find((migration) => migration.version === '002_radar_metadata');
  const jobMetadata = migrations.find((migration) => migration.version === '003_job_metadata');
  assert.ok(initial && metadata && jobMetadata);
  assert.equal(initial.sql.includes('categories'), false);
  assert.equal(initial.sql.includes('country'), false);
  assert.equal(metadata.sql.includes('categories'), true);
  assert.equal(metadata.sql.includes('country'), false);
  assert.equal(jobMetadata.sql.includes('country'), true);
  assert.equal(jobMetadata.sql.includes('salary'), true);
  assert.equal(normalizeSkillName('  Angular  '), 'angular');
});

test('radar without database keeps the original response shape', async () => {
  const service = new RadarService({
    env: { RADAR_SOURCES: 'angular-releases' },
    fetcher: emptyFetcher,
  });
  const result = await service.getRadar();
  assert.deepEqual(Object.keys(result).sort(), ['checkedAt', 'failedSources', 'items', 'status']);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.items, []);
});

test('radar query filters are derived from base results without caching per query', async () => {
  const python = RADAR_SOURCE_CATALOG.find((definition) => definition.id === 'python-blog');
  const angular = RADAR_SOURCE_CATALOG.find((definition) => definition.id === 'angular-releases');
  assert.ok(python && angular);
  let fetches = 0;
  const fetcher: typeof fetch = async (input) => {
    fetches += 1;
    const url = String(input);
    if (url === angular.feedUrl) {
      return new Response(
        JSON.stringify([
          {
            draft: false,
            prerelease: false,
            html_url: 'https://github.com/angular/angular/releases/tag/v1',
            published_at: '2026-01-01T00:00:00Z',
            tag_name: 'v1',
            name: 'Angular v1',
          },
        ]),
        { status: 200 },
      );
    }
    if (url === python.feedUrl) {
      return new Response(
        '<?xml version="1.0"?><rss version="2.0"><channel><title>Synthetic</title><item><title>Python post</title><link>https://blog.python.org/post</link><pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate><category>Releases</category></item></channel></rss>',
        { status: 200 },
      );
    }
    return new Response('unexpected', { status: 404 });
  };
  const service = new RadarService({
    env: { RADAR_SOURCES: 'angular-releases,python-blog' },
    pool: null,
    fetcher,
  });
  const filtered = await service.getRadar(parseRadarQuery({ source: 'python-blog' }));
  assert.equal(filtered.status, 'ok');
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].source, 'blog.python.org');
  const unfiltered = await service.getRadar();
  assert.equal(unfiltered.items.length, 2);
  assert.equal(fetches, 2);
  const limited = await service.getRadar(parseRadarQuery({ limit: '1' }));
  assert.equal(limited.items.length, 1);
  assert.equal(fetches, 2);
  await service.close();
});

test('radar reports storage failure instead of faking success', async () => {
  const failingPool = {
    connect: async () => {
      throw new Error('database unavailable');
    },
    end: async () => undefined,
  } as unknown as Pool;
  const service = new RadarService({
    env: { RADAR_SOURCES: 'angular-releases' },
    pool: failingPool,
    fetcher: emptyFetcher,
  });
  const result = await service.getRadar();
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(result.items, []);
  assert.equal('persisted' in result && result.persisted, false);
  assert.equal('storage' in result && result.storage, 'error');
  assert.deepEqual('sources' in result && result.sources, []);
  await service.close();
});

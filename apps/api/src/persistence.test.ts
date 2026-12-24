import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { getDatabaseConfig, parsePoolMax, redactSecrets, requireDatabaseUrl } from './db/config';
import { migrations } from './db/migrations';
import { normalizeSkillName } from './db/repositories';
import { RadarService } from './radar-service';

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
  assert.ok(versions.includes('001_initial'));
  assert.equal(normalizeSkillName('  Angular  '), 'angular');
});

test('radar without database keeps the original response shape', async () => {
  const service = new RadarService({ env: {}, fetcher: emptyFetcher });
  const result = await service.getRadar();
  assert.deepEqual(Object.keys(result).sort(), ['checkedAt', 'failedSources', 'items', 'status']);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.items, []);
});

test('radar reports storage failure instead of faking success', async () => {
  const failingPool = {
    connect: async () => {
      throw new Error('database unavailable');
    },
    end: async () => undefined,
  } as unknown as Pool;
  const service = new RadarService({ pool: failingPool, fetcher: emptyFetcher });
  const result = await service.getRadar();
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(result.items, []);
  assert.equal('persisted' in result && result.persisted, false);
  assert.equal('storage' in result && result.storage, 'error');
  assert.deepEqual('sources' in result && result.sources, []);
  await service.close();
});

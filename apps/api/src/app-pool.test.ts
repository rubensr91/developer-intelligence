import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Pool } from 'pg';
import { AppModule } from './app';
import { JobsService } from './jobs-service';
import { RadarService } from './radar-service';
import { AppDatabasePool, resolveAppDatabasePool } from './db/app-pool';

function fakePool(): { pool: Pool; endCalls: () => number } {
  let calls = 0;
  const pool = {
    end: async () => {
      calls += 1;
    },
    query: async () => {
      throw new Error('no real connection allowed');
    },
    connect: async () => {
      throw new Error('no real connection allowed');
    },
  } as unknown as Pool;
  return { pool, endCalls: () => calls };
}

const offline: typeof fetch = async () => {
  throw new Error('network disabled');
};

test('app database pool ownership closes owned pools once and never external ones', async () => {
  const external = fakePool();
  const externalOwner = resolveAppDatabasePool(
    {
      pool: external.pool,
      env: { DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/ignored' },
    },
    () => {
      throw new Error('must not create an internal pool');
    },
  );
  assert.equal(externalOwner.pool, external.pool);
  assert.equal(externalOwner.ownsPool, false);
  await externalOwner.onModuleDestroy();
  assert.equal(external.endCalls(), 0);

  const owned = fakePool();
  let created = 0;
  const ownedOwner = resolveAppDatabasePool(
    {
      env: {
        DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/app',
        DB_POOL_MAX: '7',
      },
    },
    (url, poolMax) => {
      created += 1;
      assert.equal(poolMax, 7);
      assert.equal(url, 'postgres://user:pass@127.0.0.1:5432/app');
      return owned.pool;
    },
  );
  assert.equal(created, 1);
  assert.equal(ownedOwner.pool, owned.pool);
  assert.equal(ownedOwner.ownsPool, true);
  await ownedOwner.onModuleDestroy();
  await ownedOwner.onModuleDestroy();
  assert.equal(owned.endCalls(), 1);

  const configured = resolveAppDatabasePool({ env: {} });
  assert.equal(configured.pool, null);
  assert.equal(configured.ownsPool, false);
});

test('direct services keep their default pool ownership for existing callers', async () => {
  const radarPool = fakePool();
  const radar = new RadarService({
    env: { RADAR_SOURCES: 'none' },
    pool: radarPool.pool,
    fetcher: offline,
  });
  await radar.close();
  assert.equal(radarPool.endCalls(), 1);
  await radar.close();
  assert.equal(radarPool.endCalls(), 1);

  const jobsPool = fakePool();
  const jobs = new JobsService({
    env: { JOBS_LEVER_SOURCES: 'none' },
    pool: jobsPool.pool,
    fetcher: offline,
  });
  await jobs.close();
  assert.equal(jobsPool.endCalls(), 1);
  await jobs.close();
  assert.equal(jobsPool.endCalls(), 1);
});

test('AppModule shares one external pool across services and never closes it', async () => {
  const external = fakePool();
  let fetches = 0;
  const fetcher: typeof fetch = async () => {
    fetches += 1;
    throw new Error('network disabled');
  };
  let app: INestApplication | undefined;
  let owner: AppDatabasePool | undefined;
  try {
    app = await NestFactory.create(
      AppModule.register({
        pool: external.pool,
        env: { JOBS_LEVER_SOURCES: 'acme-demo@global' },
        fetcher,
      }),
      { logger: false },
    );
    owner = app.get(AppDatabasePool);
    assert.ok(owner);
    const radar = app.get(RadarService) as unknown as { pool: Pool | null };
    const jobs = app.get(JobsService) as unknown as { pool: Pool | null };
    assert.equal(owner.ownsPool, false);
    assert.equal(owner.pool, external.pool);
    assert.equal(radar.pool, external.pool);
    assert.equal(jobs.pool, external.pool);
    assert.equal(fetches, 0);
  } finally {
    if (app) await app.close();
  }
  assert.ok(owner);
  assert.equal((owner as unknown as { closed: boolean }).closed, true);
  assert.equal(external.endCalls(), 0);
});

test('AppModule creates one shared internal pool owned by its lifecycle', async () => {
  let app: INestApplication | undefined;
  let owner: AppDatabasePool | undefined;
  try {
    app = await NestFactory.create(
      AppModule.register({
        env: {
          DATABASE_URL: 'postgres://user:pass@127.0.0.1:1/unused',
          DB_POOL_MAX: '5',
          JOBS_LEVER_SOURCES: 'none',
          RADAR_SOURCES: 'none',
        },
        fetcher: offline,
      }),
      { logger: false },
    );
    owner = app.get(AppDatabasePool);
    assert.ok(owner);
    const radar = app.get(RadarService) as unknown as { pool: Pool | null };
    const jobs = app.get(JobsService) as unknown as { pool: Pool | null };
    assert.ok(owner.pool);
    assert.equal(owner.ownsPool, true);
    assert.equal(radar.pool, owner.pool);
    assert.equal(jobs.pool, owner.pool);
  } finally {
    if (app) await app.close();
  }
  assert.ok(owner);
  assert.equal((owner as unknown as { closed: boolean }).closed, true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';

test('HTTP /api/jobs stays not-configured by default without network', async () => {
  let fetches = 0;
  const offline: typeof fetch = async () => {
    fetches += 1;
    throw new Error('network disabled');
  };
  let app: INestApplication | undefined;
  try {
    app = await NestFactory.create(
      AppModule.register({ pool: null, env: {}, fetcher: offline }),
      { logger: false },
    );
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;

    const response = await fetch(`${base}/api/jobs`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { items: [], status: 'not-configured' });
    assert.equal(fetches, 0);

    const invalid = await fetch(`${base}/api/jobs?country=ESP`);
    assert.equal(invalid.status, 400);
    const unknownSource = await fetch(`${base}/api/jobs?source=acme-demo@global`);
    assert.equal(unknownSource.status, 400);
    assert.equal(fetches, 0);
  } finally {
    if (app) await app.close();
  }
});

test('HTTP /api/jobs serves configured lever sources and validated filters without storage fields', async () => {
  let fetches = 0;
  const fetcher: typeof fetch = async (input) => {
    fetches += 1;
    assert.ok(
      String(input).startsWith('https://api.lever.co/v0/postings/acme-demo?'),
    );
    return new Response(
      JSON.stringify([
        {
          id: 'remote-1',
          text: 'Remote Engineer',
          hostedUrl: 'https://jobs.lever.co/acme-demo/remote-1',
          country: 'ES',
          workplaceType: 'remote',
          lists: [
            {
              text: 'Requirements',
              content: '<ul><li>TypeScript</li></ul>',
            },
          ],
        },
        {
          id: 'hybrid-1',
          text: 'Hybrid Engineer',
          hostedUrl: 'https://jobs.lever.co/acme-demo/hybrid-1',
          country: 'ES',
          workplaceType: 'hybrid',
        },
      ]),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  let app: INestApplication | undefined;
  try {
    app = await NestFactory.create(
      AppModule.register({
        pool: null,
        env: { JOBS_LEVER_SOURCES: 'acme-demo@global' },
        fetcher,
      }),
      { logger: false },
    );
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;

    const allResponse = await fetch(`${base}/api/jobs`);
    assert.equal(allResponse.status, 200);
    const all = (await allResponse.json()) as {
      status: string;
      items: Array<{ id: string; source: string }>;
      failedSources: string[];
      checkedAt: string;
      persisted?: boolean;
      storage?: string;
      sourceStatus?: unknown;
      sources?: unknown;
    };
    assert.equal(all.status, 'ok');
    assert.equal(all.items.length, 2);
    assert.deepEqual(all.failedSources, []);
    assert.equal(typeof all.checkedAt, 'string');
    assert.equal(all.items[0].source, 'lever:acme-demo@global');
    assert.equal(all.persisted, undefined);
    assert.equal(all.storage, undefined);
    assert.equal(all.sourceStatus, undefined);
    assert.equal(all.sources, undefined);

    const filteredResponse = await fetch(
      `${base}/api/jobs?source=acme-demo@global&workplaceType=remote&country=es&limit=1`,
    );
    assert.equal(filteredResponse.status, 200);
    const filtered = (await filteredResponse.json()) as {
      status: string;
      items: Array<{ id: string }>;
    };
    assert.equal(filtered.status, 'ok');
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0].id, 'remote-1');
    assert.equal(fetches, 1);

    for (const query of [
      'workplaceType=hybrid&workplaceType=remote',
      'country=ESP',
      'region=US',
      'workplaceType=unspecified',
      'limit=0',
      'url=https://evil.example/board',
    ]) {
      const invalid = await fetch(`${base}/api/jobs?${query}`);
      assert.equal(invalid.status, 400, query);
    }
  } finally {
    if (app) await app.close();
  }
});

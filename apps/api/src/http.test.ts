import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { RADAR_SOURCE_CATALOG, sources } from './radar-sources';

function syntheticFetcher(): typeof fetch {
  return async (input) => {
    const url = String(input);
    const definition = RADAR_SOURCE_CATALOG.find((candidate) => candidate.feedUrl === url);
    if (!definition) return new Response('unexpected source', { status: 404 });
    if (definition.kind === 'github') {
      const body = [
        {
          draft: false,
          prerelease: false,
          html_url: `https://github.com/${definition.source}/releases/tag/v1`,
          published_at: '2026-01-01T00:00:00Z',
          tag_name: 'v1',
          name: `Synthetic ${definition.source}`,
        },
      ];
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const host = definition.publicationHosts[0];
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Synthetic</title><item><title>Synthetic ${definition.id}</title><link>https://${host}/synthetic-${definition.id}</link><pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate><category>Synthetic</category><description><![CDATA[<p>hidden</p>]]></description><author>hidden</author></item></channel></rss>`;
    return new Response(xml, {
      status: 200,
      headers: { 'content-type': 'application/rss+xml' },
    });
  };
}

test('HTTP /api/radar injects the radar service, filters and works with storage disabled', async () => {
  let app: INestApplication | undefined;
  try {
    app = await NestFactory.create(
      AppModule.register({ pool: null, env: {}, fetcher: syntheticFetcher() }),
      { logger: false },
    );
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;

    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });

    const response = await fetch(`${base}/api/radar`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      status: string;
      items: Array<{ source: string; title: string; categories: string[] }>;
      failedSources: string[];
      checkedAt: string;
      persisted?: boolean;
      storage?: string;
      sourceStatus?: unknown;
    };
    assert.equal(body.status, 'ok');
    assert.deepEqual(body.failedSources, []);
    assert.equal(typeof body.checkedAt, 'string');
    assert.equal(body.items.length, sources.length);
    assert.deepEqual(
      [...new Set(body.items.map((item) => item.source))].sort(),
      [...sources].sort(),
    );
    assert.equal(body.items.every((item) => Array.isArray(item.categories)), true);
    assert.equal(
      body.items.some((item) => item.title.includes('hidden') || item.title.includes('<')),
      false,
    );
    assert.equal(body.persisted, undefined);
    assert.equal(body.storage, undefined);
    assert.equal(body.sourceStatus, undefined);

    const filteredResponse = await fetch(
      `${base}/api/radar?source=python-blog&category=synthetic&q=python&limit=1`,
    );
    assert.equal(filteredResponse.status, 200);
    const filteredBody = (await filteredResponse.json()) as {
      status: string;
      items: Array<{ source: string; categories: string[] }>;
    };
    assert.equal(filteredBody.status, 'ok');
    assert.equal(filteredBody.items.length, 1);
    assert.equal(filteredBody.items[0].source, 'blog.python.org');
    assert.deepEqual(filteredBody.items[0].categories, ['Synthetic']);

    const invalidSource = await fetch(`${base}/api/radar?source=https://evil.example/rss`);
    assert.equal(invalidSource.status, 400);
    const invalidLimit = await fetch(`${base}/api/radar?limit=0`);
    assert.equal(invalidLimit.status, 400);
    const unknownQuery = await fetch(`${base}/api/radar?url=https://evil.example/rss`);
    assert.equal(unknownQuery.status, 400);
  } finally {
    if (app) await app.close();
  }
});

test('HTTP /api/radar reports total source failure as unavailable', async () => {
  const failingFetcher: typeof fetch = async () => new Response('error', { status: 503 });
  let app: INestApplication | undefined;
  try {
    app = await NestFactory.create(
      AppModule.register({
        pool: null,
        env: { RADAR_SOURCES: 'angular-releases' },
        fetcher: failingFetcher,
      }),
      { logger: false },
    );
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    assert.ok(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/radar`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      status: string;
      items: unknown[];
      failedSources: string[];
      checkedAt: string;
      persisted?: boolean;
    };
    assert.equal(body.status, 'unavailable');
    assert.deepEqual(body.items, []);
    assert.deepEqual(body.failedSources, ['angular/angular']);
    assert.equal(typeof body.checkedAt, 'string');
    assert.equal(body.persisted, undefined);
  } finally {
    if (app) await app.close();
  }
});

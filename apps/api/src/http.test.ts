import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { sources } from './radar';

test('HTTP /api/radar injects the radar service and works with storage disabled', async () => {
  const syntheticFetcher: typeof fetch = async (input) => {
    const url = String(input);
    const source = sources.find((candidate) =>
      url.startsWith(`https://api.github.com/repos/${candidate}/releases`),
    );
    if (!source) return new Response('unexpected source', { status: 404 });
    const body = [
      {
        draft: false,
        prerelease: false,
        html_url: `https://github.com/${source}/releases/tag/v1`,
        published_at: '2026-01-01T00:00:00Z',
        tag_name: 'v1',
        name: `Synthetic ${source}`,
      },
    ];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  let app: INestApplication | undefined;
  try {
    app = await NestFactory.create(
      AppModule.register({ pool: null, env: {}, fetcher: syntheticFetcher }),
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
      items: Array<{ source: string }>;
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
    assert.equal(body.persisted, undefined);
    assert.equal(body.storage, undefined);
    assert.equal(body.sourceStatus, undefined);
  } finally {
    if (app) await app.close();
  }
});

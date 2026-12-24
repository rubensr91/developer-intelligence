import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  collectRadar,
  collectRadarDetailed,
  normalizeReleases,
  RADAR_MAX_RESPONSE_BYTES,
  type RadarResponse,
} from './radar';
import { parseRssFeed } from './radar-rss';
import {
  RADAR_SOURCE_CATALOG,
  parseRadarSourceSelection,
  sources,
  type RadarSourceDefinition,
} from './radar-sources';
import {
  applyRadarFilters,
  filterRadarItems,
  parseRadarQuery,
  RadarQueryError,
} from './radar-filters';

function sourceDefinition(id: string): RadarSourceDefinition {
  const definition = RADAR_SOURCE_CATALOG.find((candidate) => candidate.id === id);
  if (!definition) throw new Error('Missing source definition: ' + id);
  return definition;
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
      return [
        '<item>',
        `<title><![CDATA[${item.title}]]></title>`,
        `<link>${item.link}</link>`,
        `<pubDate>${item.pubDate}</pubDate>`,
        categories,
        '<description><![CDATA[<p>hidden body</p>]]></description>',
        '<author>hidden-author</author>',
        '<dc:creator>hidden-creator</dc:creator>',
        '<enclosure url="https://blog.python.org/audio.mp3" type="audio/mpeg" length="0"/>',
        '</item>',
      ].join('');
    })
    .join('');
  return `<?xml version="1.0"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>Synthetic</title><atom:link href="https://blog.python.org/rss.xml" rel="self"/>${entries}</channel></rss>`;
}

test('source catalog uses official feeds and fixes the MCP repository', () => {
  assert.deepEqual(
    parseRadarSourceSelection(undefined).map((definition) => definition.id),
    RADAR_SOURCE_CATALOG.map((definition) => definition.id),
  );
  assert.deepEqual(
    parseRadarSourceSelection('   ').map((definition) => definition.id),
    RADAR_SOURCE_CATALOG.map((definition) => definition.id),
  );
  assert.deepEqual(parseRadarSourceSelection('none'), []);
  assert.deepEqual(
    parseRadarSourceSelection('python-blog, angular-releases').map((definition) => definition.id),
    ['angular-releases', 'python-blog'],
  );
  assert.throws(() => parseRadarSourceSelection('unknown-source'), /RADAR_SOURCES/);
  assert.throws(() => parseRadarSourceSelection('python-blog,'), /RADAR_SOURCES/);
  assert.ok(sources.includes('modelcontextprotocol/modelcontextprotocol'));
  assert.equal(sources.includes('modelcontextprotocol/specification'), false);
  assert.equal(
    sourceDefinition('mcp-releases').feedUrl,
    'https://api.github.com/repos/modelcontextprotocol/modelcontextprotocol/releases?per_page=5',
  );
  assert.equal(sourceDefinition('python-blog').feedUrl, 'https://blog.python.org/rss.xml');
  assert.equal(sourceDefinition('cloudflare-blog').feedUrl, 'https://blog.cloudflare.com/rss/');
});

test('validates, deduplicates and ignores draft GitHub releases', () => {
  const release = {
    draft: false,
    prerelease: false,
    html_url: 'https://github.com/angular/angular/releases/tag/v1',
    published_at: '2026-01-01T00:00:00Z',
    tag_name: 'v1',
    name: 'Release <b>v1</b>',
  };
  const normalized = normalizeReleases('angular/angular', [
    release,
    release,
    { ...release, draft: true },
    { ...release, html_url: 'https://example.com/angular/angular/releases/tag/v1' },
  ]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].title, 'Release v1');
  assert.deepEqual(normalized[0].categories, []);
});

test('parses valid RSS keeping only sanitized metadata and categories', () => {
  const definition = sourceDefinition('python-blog');
  const items = parseRssFeed(
    rssFeed([
      {
        title: 'Python <a href="https://example.com">news</a> & releases',
        link: 'https://blog.python.org/2026/01/post#section',
        pubDate: 'Thu, 01 Jan 2026 00:00:00 GMT',
        categories: ['releases', 'docs', 'releases'],
      },
    ]),
    definition,
  );
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    title: 'Python news & releases',
    url: 'https://blog.python.org/2026/01/post',
    publishedAt: '2026-01-01T00:00:00.000Z',
    source: 'blog.python.org',
    categories: ['releases', 'docs'],
  });
  assert.deepEqual(Object.keys(items[0]).sort(), [
    'categories',
    'publishedAt',
    'source',
    'title',
    'url',
  ]);
});

test('rejects malformed RSS, DTD declarations and unsafe links', () => {
  const definition = sourceDefinition('python-blog');
  assert.throws(
    () => parseRssFeed('<rss><channel><item><title>broken</title></item>', definition),
    /invalid_feed/,
  );
  assert.throws(
    () =>
      parseRssFeed(
        '<rss><channel><item><title>broken</title></item></channel>',
        definition,
      ),
    /invalid_feed/,
  );
  assert.throws(
    () =>
      parseRssFeed(
        '<rss><channel><item><title>broken</title></item></channel></rss></rss>',
        definition,
      ),
    /invalid_feed/,
  );
  assert.throws(
    () =>
      parseRssFeed(
        '<rss><channel><item><title>broken</title></item></channel></rss><extra/>',
        definition,
      ),
    /invalid_feed/,
  );
  assert.throws(
    () =>
      parseRssFeed(
        '<!DOCTYPE rss [<!ENTITY xxe "payload">]><rss><channel><item><title>x</title><link>https://blog.python.org/x</link><pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate></item></channel></rss>',
        definition,
      ),
    /invalid_feed/,
  );
  assert.throws(() => parseRssFeed('not xml at all', definition), /invalid_feed/);
  const unsafe = parseRssFeed(
    rssFeed([
      {
        title: 'Unsafe link',
        link: 'https://evil.example/post',
        pubDate: 'Thu, 01 Jan 2026 00:00:00 GMT',
      },
      {
        title: 'Plain HTTP',
        link: 'http://blog.python.org/post',
        pubDate: 'Thu, 01 Jan 2026 00:00:00 GMT',
      },
    ]),
    definition,
  );
  assert.deepEqual(unsafe, []);
});

test('collects partial results and reports total failure without inventing items', async () => {
  const angular = sourceDefinition('angular-releases');
  const python = sourceDefinition('python-blog');
  const partialFetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url === angular.feedUrl) return new Response('error', { status: 503 });
    if (url === python.feedUrl) {
      return new Response(
        rssFeed([
          {
            title: 'Synthetic Python post',
            link: 'https://blog.python.org/synthetic',
            pubDate: 'Thu, 01 Jan 2026 00:00:00 GMT',
            categories: ['Synthetic'],
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/rss+xml' } },
      );
    }
    return new Response('unexpected', { status: 404 });
  };
  const partial = await collectRadarDetailed(partialFetcher, [angular, python]);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.failedSources, ['angular/angular']);
  assert.equal(partial.sources.length, 2);
  assert.equal(partial.sources.find((source) => source.source === 'angular/angular')?.error, 'HTTP 503');
  assert.equal(partial.items.length, 1);
  assert.equal(partial.items[0].source, 'blog.python.org');

  const totalFailure = await collectRadar(
    async () => {
      throw new Error('offline');
    },
    [angular, python],
  );
  assert.equal(totalFailure.status, 'unavailable');
  assert.deepEqual(totalFailure.items, []);
  assert.deepEqual(totalFailure.failedSources, ['angular/angular', 'blog.python.org']);

  const disabled = await collectRadarDetailed(partialFetcher, []);
  assert.equal(disabled.status, 'unavailable');
  assert.deepEqual(disabled.items, []);
  assert.deepEqual(disabled.failedSources, []);
  assert.deepEqual(disabled.sources, []);
});

test('rejects oversized responses by actual bytes read', async () => {
  const angular = sourceDefinition('angular-releases');
  const oversizedFetcher: typeof fetch = async () =>
    new Response('x'.repeat(RADAR_MAX_RESPONSE_BYTES + 1), { status: 200 });
  const result = await collectRadarDetailed(oversizedFetcher, [angular]);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.sources[0].error, 'response_too_large');
});

test('deduplicates identical URLs across sources deterministically for the response', async () => {
  const definition = (id: string, source: string, path: string): RadarSourceDefinition => ({
    id,
    kind: 'rss',
    source,
    feedUrl: `https://feeds.example/${path}.xml`,
    feedHosts: ['feeds.example'],
    publicationHosts: ['shared.example'],
    maxItems: 5,
  });
  const alpha = definition('alpha', 'alpha', 'alpha');
  const beta = definition('beta', 'beta', 'beta');
  const sharedFeed = (title: string) =>
    rssFeed([
      {
        title,
        link: 'https://shared.example/post',
        pubDate: 'Thu, 01 Jan 2026 00:00:00 GMT',
        categories: ['Shared'],
      },
    ]);
  const fetcher: typeof fetch = async (input) =>
    new Response(sharedFeed(String(input).includes('alpha') ? 'Alpha post' : 'Beta post'), {
      status: 200,
    });
  const collection = await collectRadarDetailed(fetcher, [beta, alpha]);
  assert.equal(collection.status, 'ok');
  assert.equal(collection.items.length, 1);
  assert.equal(collection.items[0].source, 'alpha');
  assert.equal(collection.sources.length, 2);
  assert.equal(collection.sources.every((outcome) => outcome.items.length === 1), true);
});

test('filters fresh metadata by source, term, category and limit with validation', () => {
  const items = [
    {
      title: 'Python 3.13 release',
      url: 'https://blog.python.org/a',
      publishedAt: '2026-01-02T00:00:00.000Z',
      source: 'blog.python.org',
      categories: ['Releases', 'C-API'],
    },
    {
      title: 'Cloudflare AI news',
      url: 'https://blog.cloudflare.com/b',
      publishedAt: '2026-01-03T00:00:00.000Z',
      source: 'blog.cloudflare.com',
      categories: ['AI'],
    },
    {
      title: 'Developer tooling',
      url: 'https://blog.cloudflare.com/c',
      publishedAt: '2026-01-01T00:00:00.000Z',
      source: 'blog.cloudflare.com',
      categories: ['Developers'],
    },
  ];
  assert.deepEqual(parseRadarQuery({ source: 'python-blog' }), { source: 'blog.python.org' });
  assert.deepEqual(
    parseRadarQuery({ q: ' python ', category: ' Releases ', limit: '2' }),
    { term: 'python', category: 'Releases', limit: 2 },
  );
  assert.equal(filterRadarItems(items, parseRadarQuery({ source: 'python-blog' })).length, 1);
  assert.equal(filterRadarItems(items, parseRadarQuery({ q: '3.13' })).length, 1);
  assert.equal(filterRadarItems(items, parseRadarQuery({ category: 'ai' })).length, 1);
  assert.equal(filterRadarItems(items, parseRadarQuery({ limit: '1' })).length, 1);

  const invalidQueries: Array<Record<string, unknown>> = [
    { source: 'https://evil.example/feed' },
    { source: '' },
    { q: '' },
    { q: 'x'.repeat(101) },
    { category: 'x'.repeat(65) },
    { limit: '0' },
    { limit: '101' },
    { limit: '1.5' },
    { limit: 'abc' },
    { url: 'https://evil.example' },
    { q: ['a', 'b'] },
  ];
  for (const invalid of invalidQueries) {
    assert.throws(() => parseRadarQuery(invalid), RadarQueryError);
  }

  const base: RadarResponse = {
    items,
    status: 'ok',
    failedSources: [],
    checkedAt: '2026-01-03T00:00:00.000Z',
  };
  const filtered = applyRadarFilters(base, parseRadarQuery({ source: 'blog.python.org' }));
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.status, 'ok');
  assert.equal(filtered.checkedAt, base.checkedAt);
  assert.equal(base.items.length, 3);
});

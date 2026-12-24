import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import {
  collectJobs,
  collectJobsDetailed,
  JOBS_MAX_RESPONSE_BYTES,
  normalizeLeverPosting,
  normalizeLeverPostings,
  type JobItem,
} from './jobs';
import {
  findLeverSource,
  isValidLeverSite,
  LEVER_SOURCE_LIMITS,
  parseLeverSourceSelection,
  type LeverSourceDefinition,
} from './lever-sources';
import {
  applyJobsFilters,
  EU_COUNTRY_CODES,
  filterJobItems,
  parseJobsQuery,
  JobsQueryError,
} from './jobs-filters';
import { JobsService } from './jobs-service';

function definitions(raw = 'acme-demo@global,acme-demo@eu'): LeverSourceDefinition[] {
  return parseLeverSourceSelection(raw);
}

test('lever sources are disabled by default and configuration is strict', async () => {
  assert.deepEqual(parseLeverSourceSelection(undefined), []);
  assert.deepEqual(parseLeverSourceSelection('   '), []);
  assert.deepEqual(parseLeverSourceSelection('none'), []);
  const [globalDefinition, euDefinition] = definitions();
  assert.equal(globalDefinition.id, 'acme-demo@global');
  assert.equal(globalDefinition.source, 'lever:acme-demo@global');
  assert.equal(globalDefinition.apiUrl, 'https://api.lever.co/v0/postings/acme-demo');
  assert.equal(globalDefinition.hostedHost, 'jobs.lever.co');
  assert.equal(euDefinition.source, 'lever:acme-demo@eu');
  assert.equal(euDefinition.apiUrl, 'https://api.eu.lever.co/v0/postings/acme-demo');
  assert.equal(euDefinition.hostedHost, 'jobs.eu.lever.co');
  assert.equal(findLeverSource([globalDefinition, euDefinition], 'acme-demo@eu')?.source, 'lever:acme-demo@eu');
  assert.equal(findLeverSource([globalDefinition, euDefinition], 'lever:acme-demo@global')?.id, 'acme-demo@global');
  assert.equal(isValidLeverSite('acme-demo'), true);
  assert.equal(isValidLeverSite('Acme'), false);

  const invalidEntries = [
    'acme@evil',
    'https://api.lever.co/v0/postings/acme',
    'Acme@global',
    '../acme@global',
    'acme@us',
    'acme@global,acme@global',
    'acme@global,',
    'a @global',
    'a'.repeat(65) + '@global',
  ];
  for (const raw of invalidEntries) {
    assert.throws(() => parseLeverSourceSelection(raw), /JOBS_LEVER_SOURCES/);
  }
  const tooMany = Array.from(
    { length: LEVER_SOURCE_LIMITS.maxSources + 1 },
    (_, index) => `site-${index}@global`,
  ).join(',');
  assert.throws(() => parseLeverSourceSelection(tooMany), /Too many JOBS_LEVER_SOURCES/);

  let networkCalls = 0;
  const offline: typeof fetch = async () => {
    networkCalls += 1;
    throw new Error('network disabled');
  };
  const service = new JobsService({ env: {}, fetcher: offline, pool: null });
  assert.deepEqual(await service.getJobs(), { items: [], status: 'not-configured' });
  assert.equal(networkCalls, 0);
  await service.close();
});

test('normalizes published lever fields, safe requirements and omits unknown data', () => {
  const [globalDefinition] = definitions();
  const full = normalizeLeverPosting(globalDefinition, {
    id: 'post-1',
    text: ' Senior <b>Engineer</b> ',
    hostedUrl: 'https://jobs.lever.co/acme-demo/post-1#fragment',
    country: 'es',
    workplaceType: 'remote',
    salaryRange: {
      currency: 'eur',
      interval: 'per-year-salary',
      min: 50000,
      max: 75000,
    },
    lists: [
      {
        text: 'Requirements',
        content:
          '<ul><li>TypeScript <script>alert(1)</script></li><li>Node.js</li></ul><p>Authorized detail</p>',
      },
      {
        text: 'Benefits',
        content: '<ul><li>Free lunch</li></ul>',
      },
      {
        text: 'Requisitos',
        content: '<li>Español</li>',
      },
    ],
    description: '<p>Full description must never leak</p>',
    descriptionPlain: 'Full plain description must never leak',
    opening: '<p>Opening must never leak</p>',
    author: 'Author Name',
    contact: 'contact@example.invalid',
    applyUrl: 'https://jobs.lever.co/acme-demo/post-1/apply',
    unknownField: 'ignored',
  });
  assert.ok(full);
  assert.deepEqual(Object.keys(full).sort(), [
    'country',
    'id',
    'requirements',
    'salary',
    'source',
    'title',
    'url',
    'workplaceType',
  ]);
  assert.equal(full.title, 'Senior Engineer');
  assert.equal(full.url, 'https://jobs.lever.co/acme-demo/post-1');
  assert.equal(full.source, 'lever:acme-demo@global');
  assert.equal(full.country, 'ES');
  assert.equal(full.workplaceType, 'remote');
  assert.deepEqual(full.salary, {
    currency: 'EUR',
    interval: 'per-year-salary',
    min: 50000,
    max: 75000,
  });
  const requirements = full.requirements;
  assert.ok(requirements);
  assert.equal(requirements.includes('TypeScript alert(1)'), true);
  assert.equal(requirements.includes('Node.js'), true);
  assert.equal(requirements.includes('Español'), true);
  assert.equal(requirements.some((text) => text.includes('Free lunch')), false);
  const serialized = JSON.stringify(full);
  for (const forbidden of [
    'Full description',
    'Full plain description',
    'Opening must never leak',
    'Author Name',
    'contact@example.invalid',
    '/apply',
    'Free lunch',
    '<',
    '>',
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }

  const minimal = normalizeLeverPosting(globalDefinition, {
    id: 'post-2',
    text: 'Plain role',
    hostedUrl: 'https://jobs.lever.co/acme-demo/post-2',
    country: null,
    workplaceType: 'unspecified',
    salaryRange: { currency: 'USD', interval: 'per-year', min: null, max: null },
    lists: [{ text: 'Requirements', content: '' }],
    location: 'Madrid',
  });
  assert.deepEqual(minimal, {
    id: 'post-2',
    title: 'Plain role',
    url: 'https://jobs.lever.co/acme-demo/post-2',
    source: 'lever:acme-demo@global',
  });

  const invertedSalary = normalizeLeverPosting(globalDefinition, {
    id: 'post-3',
    text: 'Inverted salary',
    hostedUrl: 'https://jobs.lever.co/acme-demo/post-3',
    salaryRange: {
      currency: 'EUR',
      interval: 'per-year-salary',
      min: 90000,
      max: 50000,
    },
  });
  assert.ok(invertedSalary);
  assert.equal('salary' in invertedSalary, false);
  assert.deepEqual(invertedSalary, {
    id: 'post-3',
    title: 'Inverted salary',
    url: 'https://jobs.lever.co/acme-demo/post-3',
    source: 'lever:acme-demo@global',
  });

  const invalid = normalizeLeverPostings(globalDefinition, [
    {
      id: 'unsafe-http',
      text: 'Role',
      hostedUrl: 'http://jobs.lever.co/acme-demo/unsafe-http',
    },
    {
      id: 'unsafe-host',
      text: 'Role',
      hostedUrl: 'https://evil.example/acme-demo/unsafe-host',
    },
    {
      id: 'wrong-site',
      text: 'Role',
      hostedUrl: 'https://jobs.lever.co/other-site/wrong-site',
    },
    {
      id: 'credentials',
      text: 'Role',
      hostedUrl: 'https://user:pass@jobs.lever.co/acme-demo/credentials',
    },
    {
      id: 'port',
      text: 'Role',
      hostedUrl: 'https://jobs.lever.co:8443/acme-demo/port',
    },
    { id: 'bad id', text: 'Role', hostedUrl: 'https://jobs.lever.co/acme-demo/id' },
    { id: 'empty-title', text: '<b></b>', hostedUrl: 'https://jobs.lever.co/acme-demo/x' },
    null,
    [],
    'text',
  ]);
  assert.deepEqual(invalid, []);
  assert.throws(() => normalizeLeverPostings(globalDefinition, { not: 'an array' }), /invalid_response/);
});

test('collects only GET requests with bounds, partial failures and safe errors', async () => {
  const [globalDefinition, euDefinition] = definitions();
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const okFetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, init });
    const site = url.includes('api.eu.lever.co') ? 'jobs.eu.lever.co' : 'jobs.lever.co';
    const isEu = site === 'jobs.eu.lever.co';
    const body = [
      {
        id: isEu ? 'eu-1' : 'global-1',
        text: isEu ? 'EU role' : 'Global role',
        hostedUrl: `https://${site}/acme-demo/${isEu ? 'eu-1' : 'global-1'}`,
        country: isEu ? 'FR' : 'ES',
        workplaceType: isEu ? 'remote' : 'hybrid',
      },
    ];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const ok = await collectJobsDetailed(okFetcher, [globalDefinition, euDefinition]);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.items.length, 2);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.init?.method, 'GET');
    assert.equal(request.init?.redirect, 'error');
    assert.deepEqual(request.init?.headers, { Accept: 'application/json' });
    assert.ok(request.init?.signal);
    const parsed = new URL(request.url);
    assert.equal(parsed.protocol, 'https:');
    assert.equal(parsed.searchParams.get('mode'), 'json');
    assert.equal(parsed.searchParams.get('limit'), '100');
    assert.equal(parsed.searchParams.get('skip'), '0');
  }
  assert.equal(requests.some((request) => request.url.includes('api.eu.lever.co/v0/postings/acme-demo')), true);
  assert.equal(requests.some((request) => request.url.includes('api.lever.co/v0/postings/acme-demo')), true);

  const partialFetcher: typeof fetch = async (input) => {
    if (String(input).includes('api.lever.co')) {
      return new Response('unavailable', { status: 503 });
    }
    return okFetcher(input);
  };
  const partial = await collectJobsDetailed(partialFetcher, [globalDefinition, euDefinition]);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.failedSources, ['lever:acme-demo@global']);
  assert.equal(partial.sources.length, 2);
  assert.equal(
    partial.sources.find((source) => source.source === 'lever:acme-demo@global')?.error,
    'HTTP 503',
  );
  assert.equal(partial.items.length, 1);
  assert.equal(partial.items[0].source, 'lever:acme-demo@eu');

  const timeoutFetcher: typeof fetch = async () => {
    const error = new Error('timed out');
    error.name = 'TimeoutError';
    throw error;
  };
  const total = await collectJobs(timeoutFetcher, [globalDefinition]);
  assert.equal(total.status, 'unavailable');
  assert.deepEqual(total.items, []);
  assert.deepEqual(total.failedSources, ['lever:acme-demo@global']);

  const oversized = await collectJobsDetailed(
    async () => new Response('x'.repeat(JOBS_MAX_RESPONSE_BYTES + 1), { status: 200 }),
    [globalDefinition],
  );
  assert.equal(oversized.status, 'unavailable');
  assert.equal(oversized.sources[0].error, 'response_too_large');

  for (const content of ['not-json', JSON.stringify({ postings: [] })]) {
    const malformed = await collectJobsDetailed(
      async () => new Response(content, { status: 200 }),
      [globalDefinition],
    );
    assert.equal(malformed.status, 'unavailable');
    assert.equal(malformed.sources[0].error, 'invalid_response');
  }
});

test('bounds pagination and source item counts', async () => {
  const [definition] = definitions('acme-demo@global');
  const requested: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    requested.push(url);
    const page = requested.length;
    const body = Array.from({ length: definition.pageSize }, (_, index) => ({
      id: `p-${page}-${index}`,
      text: `Role ${page}-${index}`,
      hostedUrl: `https://jobs.lever.co/acme-demo/p-${page}-${index}`,
    }));
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const collection = await collectJobsDetailed(fetcher, [definition]);
  assert.equal(collection.status, 'ok');
  assert.equal(requested.length, definition.maxPages);
  assert.equal(collection.items.length, definition.maxItems);
  assert.deepEqual(
    requested.map((url) => new URL(url).searchParams.get('skip')),
    ['0', '100', '200'],
  );
});

test('validates filters and grounds country and remote matching in published fields', () => {
  const defs = definitions();
  const items: JobItem[] = [
    {
      id: '1',
      title: 'Backend Engineer',
      url: 'https://jobs.lever.co/acme-demo/1',
      source: 'lever:acme-demo@global',
      country: 'ES',
      workplaceType: 'remote',
      requirements: ['TypeScript'],
    },
    {
      id: '2',
      title: 'Hybrid Engineer',
      url: 'https://jobs.lever.co/acme-demo/2',
      source: 'lever:acme-demo@global',
      country: 'ES',
      workplaceType: 'hybrid',
    },
    {
      id: '3',
      title: 'Onsite role',
      url: 'https://jobs.eu.lever.co/acme-demo/3',
      source: 'lever:acme-demo@eu',
      country: 'FR',
      workplaceType: 'on-site',
    },
    {
      id: '4',
      title: 'Unknown location',
      url: 'https://jobs.eu.lever.co/acme-demo/4',
      source: 'lever:acme-demo@eu',
    },
    {
      id: '5',
      title: 'UK remote',
      url: 'https://jobs.lever.co/acme-demo/5',
      source: 'lever:acme-demo@global',
      country: 'GB',
      workplaceType: 'remote',
    },
  ];
  assert.deepEqual(parseJobsQuery({ country: 'es' }, defs), { country: 'ES' });
  assert.deepEqual(parseJobsQuery({ region: 'eu' }, defs), { region: 'EU' });
  assert.deepEqual(
    parseJobsQuery(
      { workplaceType: 'REMOTE', source: 'acme-demo@eu', q: ' engineer ', limit: '2' },
      defs,
    ),
    {
      source: 'lever:acme-demo@eu',
      q: 'engineer',
      workplaceType: 'remote',
      limit: 2,
    },
  );
  assert.equal(
    filterJobItems(items, parseJobsQuery({ workplaceType: 'remote' }, defs))
      .map((item) => item.id)
      .join(','),
    '1,5',
  );
  assert.equal(filterJobItems(items, parseJobsQuery({ country: 'ES' }, defs)).length, 2);
  assert.equal(
    filterJobItems(items, parseJobsQuery({ region: 'EU' }, defs))
      .map((item) => item.id)
      .sort()
      .join(','),
    '1,2,3',
  );
  assert.equal(EU_COUNTRY_CODES.includes('GB'), false);
  assert.equal(filterJobItems(items, parseJobsQuery({ q: 'typescript' }, defs)).length, 1);

  const invalidQueries: Array<Record<string, unknown>> = [
    { source: 'acme-demo@unknown' },
    { source: '' },
    { source: 'https://evil.example/board' },
    { q: '' },
    { q: 'x'.repeat(101) },
    { q: 'bad\u0007term' },
    { country: 'ESP' },
    { country: 'E1' },
    { country: 'ES', region: 'EU' },
    { region: 'US' },
    { workplaceType: 'unspecified' },
    { workplaceType: 'onsite' },
    { limit: '0' },
    { limit: '101' },
    { limit: '1.5' },
    { limit: 'abc' },
    { url: 'https://evil.example' },
    { q: ['a', 'b'] },
  ];
  for (const query of invalidQueries) {
    assert.throws(() => parseJobsQuery(query, defs), JobsQueryError);
  }

  const base = {
    items,
    status: 'ok' as const,
    failedSources: [],
    checkedAt: '2026-01-01T00:00:00.000Z',
  };
  const filtered = applyJobsFilters(base, parseJobsQuery({ country: 'ES' }, defs));
  assert.equal(filtered.items.length, 2);
  assert.equal(filtered.status, 'ok');
  assert.equal(filtered.checkedAt, base.checkedAt);
  assert.equal(base.items.length, 5);
});

test('service caches only the base collection and applies validated filters per request', async () => {
  let fetches = 0;
  const fetcher: typeof fetch = async (input) => {
    fetches += 1;
    const isEu = String(input).includes('api.eu.lever.co');
    const posting = isEu
      ? {
          id: 'eu-1',
          text: 'EU remote role',
          hostedUrl: 'https://jobs.eu.lever.co/acme-demo/eu-1',
          country: 'FR',
          workplaceType: 'remote',
        }
      : {
          id: 'global-1',
          text: 'Global hybrid role',
          hostedUrl: 'https://jobs.lever.co/acme-demo/global-1',
          country: 'ES',
          workplaceType: 'hybrid',
        };
    return new Response(JSON.stringify([posting]), { status: 200 });
  };
  const service = new JobsService({
    env: { JOBS_LEVER_SOURCES: 'acme-demo@global,acme-demo@eu' },
    fetcher,
    pool: null,
  });
  const all = await service.getJobs();
  assert.equal(all.status, 'ok');
  assert.equal(all.items.length, 2);
  assert.equal(fetches, 2);
  const remote = await service.getJobs(
    parseJobsQuery({ workplaceType: 'remote' }, service.sourceDefinitions),
  );
  assert.equal(remote.status, 'ok');
  assert.equal(remote.items.length, 1);
  assert.equal(remote.items[0].id, 'eu-1');
  const spanish = await service.getJobs(
    parseJobsQuery({ country: 'ES' }, service.sourceDefinitions),
  );
  assert.equal(spanish.items.length, 1);
  assert.equal(spanish.items[0].id, 'global-1');
  assert.equal(fetches, 2);
  await service.close();
});

test('jobs report storage failure without faking success', async () => {
  const failingPool = {
    connect: async () => {
      throw new Error('database unavailable');
    },
    end: async () => undefined,
  } as unknown as Pool;
  const service = new JobsService({
    env: { JOBS_LEVER_SOURCES: 'acme-demo@global' },
    pool: failingPool,
    fetcher: async () => new Response(JSON.stringify([]), { status: 200 }),
  });
  const result = await service.getJobs();
  if (!('persisted' in result)) throw new Error('Expected stored jobs response');
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(result.items, []);
  assert.equal(result.persisted, false);
  assert.equal(result.storage, 'error');
  assert.deepEqual(result.sourceStatus, { 'lever:acme-demo@global': 'ok' });
  assert.deepEqual(result.sources, []);
  await service.close();
});

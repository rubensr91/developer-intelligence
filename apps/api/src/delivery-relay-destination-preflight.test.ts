import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createRelayDestinationPreflight } from './delivery/relay-destination-preflight';
import { GitHubRelayTransientError, type GitHubRelayWire } from './delivery/relay-github';

const pem = Buffer.from(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }));
const now = '2026-01-03T10:00:00.000Z';
const expires = '2026-01-03T11:00:00.000Z';
const historical = '2026-01-01T10:00:00.000Z';
const clock = () => new Date(now);
const binding = {
  schemaVersion: 1,
  mailboxId: 'MAILBOX-DESTINATION',
  repositoryId: '101',
  pullRequestNumber: 2,
  dotPrincipalId: '11',
  agentPrincipalId: '22',
  sessionId: 'SESSION-DESTINATION',
  taskId: 'TASK-DESTINATION',
  runId: 'RUN-DESTINATION',
  attempt: 1,
};
const cfg = {
  schemaVersion: 1,
  repository: 'fixture/private-destination',
  appId: '55',
  appSlug: 'fixture-agent',
  installationId: '77',
  binding,
};
const refs = { baseRef: 'relay/base', headRef: 'relay/destination' };
const repoSchemaName = 'fixture/private-destination';

type HarnessOptions = {
  app?: unknown;
  token?: unknown;
  repositories?: unknown;
  bot?: unknown;
  repo?: unknown;
  pr?: unknown;
  comments?: unknown[];
  commentsHasMore?: boolean;
  repoAfterRead?: unknown;
  denyInstallation?: boolean;
  throwOnComments?: boolean;
  transientOnComments?: boolean;
  rootHasMore?: boolean;
};

function harness(overrides: HarnessOptions = {}) {
  const repo = 'repo' in overrides ? overrides.repo : { id: 101, private: true, visibility: 'private', full_name: repoSchemaName };
  const dot = { id: 11, login: 'fixture-dot', type: 'User' };
  const bot = 'bot' in overrides ? overrides.bot : { id: 22, login: 'fixture-agent[bot]', type: 'Bot' };
  const pr = 'pr' in overrides ? overrides.pr : {
    number: 2, state: 'open', merged: false, draft: true,
    base: { repo, ref: refs.baseRef }, head: { repo, ref: refs.headRef },
  };
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let readComments = false;
  const wire: GitHubRelayWire = async req => {
    calls.push({ method: req.method, path: req.path, ...(req.body === undefined ? {} : { body: req.body }) });
    let response: unknown;
    if (req.path === '/app') response = 'app' in overrides ? overrides.app : { id: 55, slug: 'fixture-agent' };
    else if (req.path === '/app/installations/77/access_tokens') {
      if (overrides.denyInstallation) throw new Error('GitHub relay: request denied or unavailable');
      response = 'token' in overrides ? overrides.token : {
        token: ['synthetic', 'read', 'credential'].join('-'),
        expires_at: expires,
        permissions: { pull_requests: 'read', metadata: 'read' },
      };
    } else if (req.path === '/installation/repositories?per_page=100&page=1') {
      response = 'repositories' in overrides ? overrides.repositories : { total_count: 1, repositories: [repo] };
    } else if (req.path === '/users/fixture-agent%5Bbot%5D') response = bot;
    else if (req.path === '/repos/fixture/private-destination') {
      response = readComments && 'repoAfterRead' in overrides ? overrides.repoAfterRead : repo;
      return { body: response, hasMore: !!overrides.rootHasMore };
    } else if (req.path === '/repos/fixture/private-destination/pulls/2') response = pr;
    else if (req.path === '/repos/fixture/private-destination/issues/2/comments?per_page=100&page=1') {
      readComments = true;
      if (overrides.throwOnComments) throw new Error('comments unavailable');
      if (overrides.transientOnComments) throw new GitHubRelayTransientError();
      return { body: overrides.comments ?? [], hasMore: !!overrides.commentsHasMore };
    } else throw new Error('unexpected fixture request');
    return { body: response, hasMore: false };
  };
  return { wire, calls, dot, repo };
}

function assertNoMessagePost(calls: Array<{ method: string; path: string }>) {
  assert(calls.every(c => c.method !== 'POST' || /^\/app\/installations\/[0-9]+\/access_tokens$/.test(c.path)));
  assert(!calls.some(c => c.method === 'POST' && c.path.startsWith('/repos/')));
}

function preflight(options: HarnessOptions = {}) {
  const h = harness(options);
  return { ...h, destination: createRelayDestinationPreflight(cfg, refs, pem, { wire: h.wire, clock }) };
}

test('read-only destination preflight verifies identity, refs, draft, complete empty capacity and never posts messages', async () => {
  const h = preflight();
  const result = await h.destination.run();
  assert.equal(result.kind, 'relay-destination-preflight');
  assert.equal(result.state, 'observed');
  assert.equal(result.reportedSource, 'synthetic-http-fixture');
  assert.equal(result.checkedAt, now);
  assert.equal(result.readOnly, true);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.automaticActivation, false);
  assert.equal(result.writeCapabilityVerified, false);
  assert.equal(result.credentialScope, 'installation-read-only');
  assert.deepEqual(result.identity, {
    app: true, installation: true, repository: true, privateRepository: true,
    pullRequest: true, draft: true, refs: true,
  });
  assert.deepEqual(result.capacity, {
    limit: 200, used: 0, remaining: 200, fullCapacity: true, completePagination: true,
  });
  assert.deepEqual(h.calls.map(c => `${c.method} ${c.path}`), [
    'GET /app',
    'POST /app/installations/77/access_tokens',
    'GET /installation/repositories?per_page=100&page=1',
    'GET /users/fixture-agent%5Bbot%5D',
    'GET /repos/fixture/private-destination',
    'GET /repos/fixture/private-destination/pulls/2',
    'GET /repos/fixture/private-destination/issues/2/comments?per_page=100&page=1',
    'GET /repos/fixture/private-destination',
    'GET /repos/fixture/private-destination/pulls/2',
  ]);
  assert.deepEqual(h.calls.find(c => c.method === 'POST')?.body,
    { repository_ids: [101], permissions: { pull_requests: 'read' } });
  assertNoMessagePost(h.calls);
  assert(!JSON.stringify(result).includes('synthetic-read-credential'));
});

test('wrong App, installation, repository, bot or PR identity fails closed without message POST', async () => {
  const repo = { id: 101, private: true, visibility: 'private', full_name: repoSchemaName };
  const basePr = {
    number: 2, state: 'open', merged: false, draft: true,
    base: { repo, ref: refs.baseRef }, head: { repo, ref: refs.headRef },
  };
  const cases: HarnessOptions[] = [
    { app: { id: 56, slug: 'fixture-agent' } },
    { app: { id: 55, slug: 'other-agent' } },
    { denyInstallation: true },
    { repositories: { total_count: 0, repositories: [] } },
    { repositories: { total_count: 2, repositories: [repo] } },
    { repo: { ...repo, id: 999 } },
    { repo: { ...repo, full_name: 'fixture/other-destination' } },
    { repo: { ...repo, private: false, visibility: 'public' } },
    { repo: { id: 101, private: true, full_name: repoSchemaName } },
    { bot: { id: 23, login: 'fixture-agent[bot]', type: 'Bot' } },
    { bot: { id: 22, login: 'other-agent[bot]', type: 'Bot' } },
    { bot: { id: 22, login: 'fixture-agent[bot]', type: 'User' } },
    { pr: { ...basePr, number: 3 } },
    { pr: { ...basePr, state: 'closed' } },
    { pr: { ...basePr, merged: true } },
    { pr: { ...basePr, draft: false } },
    { pr: { ...basePr, base: { repo, ref: 'wrong/base' } } },
    { pr: { ...basePr, head: { repo, ref: 'wrong/head' } } },
    { pr: { ...basePr, head: { repo: { ...repo, id: 999 }, ref: refs.headRef } } },
  ];
  for (const options of cases) {
    const h = preflight(options);
    await assert.rejects(h.destination.run(), /unverified|denied/);
    assertNoMessagePost(h.calls);
  }
  const wrongInstallation = preflight();
  const destination = createRelayDestinationPreflight({ ...cfg, installationId: '78' }, refs, pem, { wire: wrongInstallation.wire, clock });
  await assert.rejects(destination.run(), /unverified/);
  assertNoMessagePost(wrongInstallation.calls);
});

test('privacy change, refs validation, pagination and full capacity bounds are fail-closed', async () => {
  const repo = { id: 101, private: true, visibility: 'private', full_name: repoSchemaName };
  const heartbeat = {
    schemaVersion: 1, mailboxId: binding.mailboxId, sessionId: binding.sessionId, taskId: binding.taskId,
    runId: binding.runId, attempt: 1, createdAt: historical, expiresAt: '2026-01-01T10:10:00.000Z',
    kind: 'heartbeat', messageId: 'MSG-H', sender: 'dot', receiver: 'agent',
  };
  const dot = { id: 11, login: 'fixture-dot', type: 'User' };
  const comment = (id: number, body: string) => ({
    id, user: dot, created_at: historical, updated_at: historical, body,
  });
  const cases: HarnessOptions[] = [
    { repoAfterRead: { ...repo, private: false, visibility: 'public' } },
    { commentsHasMore: true },
    { comments: [comment(1, 'not a relay envelope')] },
    { comments: [comment(2, JSON.stringify(heartbeat))] },
    { comments: Array.from({ length: 100 }, () => null) },
    { comments: Array.from({ length: 101 }, () => null) },
  ];
  for (const options of cases) {
    const h = preflight(options);
    await assert.rejects(h.destination.run(), /unverified|UNKNOWN|invalid/i);
    assertNoMessagePost(h.calls);
  }
  assert.throws(() => createRelayDestinationPreflight(cfg, { baseRef: 'relay/base', headRef: 'relay/base' }, pem));
  assert.throws(() => createRelayDestinationPreflight(cfg, { baseRef: refs.baseRef, headRef: '../outside' }, pem));
});

test('broader or malformed credentials and transport failures never produce an observed preflight', async () => {
  const fake = (...parts: string[]) => ['synthetic', ...parts].join('-');
  const tokenCases: unknown[] = [
    { token: fake('write', 'fixture'), expires_at: expires, permissions: { pull_requests: 'write', metadata: 'read' } },
    { token: fake('broad', 'fixture'), expires_at: expires, permissions: { pull_requests: 'read', contents: 'write' } },
    { token: fake('metadata', 'write', 'fixture'), expires_at: expires, permissions: { pull_requests: 'read', metadata: 'write' } },
    { token: fake('expired', 'fixture'), expires_at: '2026-01-03T09:00:00.000Z', permissions: { pull_requests: 'read' } },
    { token: 'bad token value', expires_at: expires, permissions: { pull_requests: 'read' } },
    null,
  ];
  for (const token of tokenCases) {
    const h = preflight({ token });
    await assert.rejects(h.destination.run(), /unverified|invalid/i);
    assertNoMessagePost(h.calls);
  }
  for (const options of [{ throwOnComments: true }, { transientOnComments: true }, { rootHasMore: true }, { app: null }]) {
    const h = preflight(options);
    await assert.rejects(h.destination.run());
    assertNoMessagePost(h.calls);
  }
});

test('destination preflight uses the real synthetic HTTP boundary for comments status, partial ranges and Link headers', async () => {
  const original = globalThis.fetch;
  const repo = { id: 101, private: true, visibility: 'private', full_name: repoSchemaName };
  const bot = { id: 22, login: 'fixture-agent[bot]', type: 'Bot' };
  const pr = {
    number: 2, state: 'open', merged: false, draft: true,
    base: { repo, ref: refs.baseRef }, head: { repo, ref: refs.headRef },
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  let commentsResponse = () => json([]);
  const calls: string[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url.pathname}${url.search}`);
      if (method === 'GET' && url.pathname === '/app') return json({ id: 55, slug: 'fixture-agent' });
      if (method === 'POST' && url.pathname === '/app/installations/77/access_tokens') {
        return json({
          token: ['synthetic', 'http', 'fixture'].join('-'),
          expires_at: expires,
          permissions: { pull_requests: 'read', metadata: 'read' },
        }, 201);
      }
      if (method === 'GET' && url.pathname === '/installation/repositories') {
        return json({ total_count: 1, repositories: [repo] });
      }
      if (method === 'GET' && url.pathname === '/users/fixture-agent%5Bbot%5D') return json(bot);
      if (method === 'GET' && url.pathname === '/repos/fixture/private-destination') return json(repo);
      if (method === 'GET' && url.pathname === '/repos/fixture/private-destination/pulls/2') return json(pr);
      if (method === 'GET' && url.pathname === '/repos/fixture/private-destination/issues/2/comments') {
        return commentsResponse();
      }
      throw new Error('unexpected synthetic HTTP fixture request');
    };
    const observed = await createRelayDestinationPreflight(cfg, refs, pem, { clock }).run();
    assert.equal(observed.state, 'observed');
    assert.equal(observed.capacity.completePagination, true);
    assert(calls.includes('POST /app/installations/77/access_tokens'));
    assert(!calls.some(c => c.startsWith('POST /repos/')));
    const badResponses: Array<() => Response> = [
      () => json([], 201),
      () => json([], 206),
      () => json([], 200, { 'content-range': 'items 0-0/1' }),
      () => new Response(null, { status: 204 }),
      () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json', link: 'garbage' } }),
      () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json', link: '<https://api.github.com/x>; rel="next"' } }),
      () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json', link: '<https://api.github.com/x>; rel="prev"' } }),
      () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json', link: '<https://api.github.com/x>; rel="next,prev"' } }),
    ];
    for (const make of badResponses) {
      calls.length = 0;
      commentsResponse = make;
      await assert.rejects(createRelayDestinationPreflight(cfg, refs, pem, { clock }).run(), /unverified|denied|invalid/i);
      assert(calls.every(c => !c.startsWith('POST /repos/')));
    }
    calls.length = 0;
    commentsResponse = () => new Response('{}', {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '7', 'content-range': 'items 0-0/1', link: 'garbage' },
    });
    await assert.rejects(createRelayDestinationPreflight(cfg, refs, pem, { clock }).run(), error => {
      assert(error instanceof GitHubRelayTransientError);
      assert.equal(error.retryAfterMs, 7000);
      return true;
    });
    assert(calls.every(c => !c.startsWith('POST /repos/')));
  } finally {
    globalThis.fetch = original;
  }
});

test('synthetic HTTP duplicate permission keys fail closed before identity checks and never publish', async () => {
  const original = globalThis.fetch;
  const repo = { id: 101, private: true, visibility: 'private', full_name: repoSchemaName };
  const bot = { id: 22, login: 'fixture-agent[bot]', type: 'Bot' };
  const pr = {
    number: 2, state: 'open', merged: false, draft: true,
    base: { repo, ref: refs.baseRef }, head: { repo, ref: refs.headRef },
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const calls: string[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url.pathname}${url.search}`);
      if (method === 'GET' && url.pathname === '/app') return json({ id: 55, slug: 'fixture-agent' });
      if (method === 'POST' && url.pathname === '/app/installations/77/access_tokens') {
        return new Response(
          `{"token":"synthetic-http-fixture","expires_at":"${expires}","permissions":{"pull_requests":"write","pull_requests":"read"}}`,
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'GET' && url.pathname === '/installation/repositories') {
        return json({ total_count: 1, repositories: [repo] });
      }
      if (method === 'GET' && url.pathname === '/users/fixture-agent%5Bbot%5D') return json(bot);
      if (method === 'GET' && url.pathname === '/repos/fixture/private-destination') return json(repo);
      if (method === 'GET' && url.pathname === '/repos/fixture/private-destination/pulls/2') return json(pr);
      if (method === 'GET' && url.pathname === '/repos/fixture/private-destination/issues/2/comments') return json([]);
      throw new Error('unexpected synthetic HTTP fixture request');
    };
    await assert.rejects(createRelayDestinationPreflight(cfg, refs, pem, { clock }).run(), /unverified|invalid/i);
    assert.deepEqual(calls, ['GET /app', 'POST /app/installations/77/access_tokens']);
    assert(calls.every(c => !c.startsWith('POST /repos/')));
  } finally {
    globalThis.fetch = original;
  }
});

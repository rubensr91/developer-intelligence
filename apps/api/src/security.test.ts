import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import type { INestApplication, ExecutionContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { ApiSecurityGuard, securityConfig } from './security';
import { sanitizePlainText, sanitizePublicUrl } from './radar-metadata';

const exampleCredential = createHash('sha256').update('synthetic credential for offline test only').digest('hex');
const authorization = 'Basic ' + Buffer.from('operator:' + exampleCredential).toString('base64');
const wrong = 'Basic ' + Buffer.from('operator:example-wrong-value').toString('base64');
const envBase = { RADAR_SOURCES: 'angular-releases', JOBS_LEVER_SOURCES: 'none' };
const envAuth = { ...envBase, DI_AUTH_MODE: 'single-user', DI_AUTH_PASSWORD: exampleCredential };
const response = () => new Response(JSON.stringify([{ draft: false, prerelease: false, html_url: 'https://github.com/angular/angular/releases/tag/example?ignore=private-demo#fragment', published_at: '2026-01-01T00:00:00Z', tag_name: 'example', name: 'Synthetic release' }]), { status: 200 });
async function withApi(env: NodeJS.ProcessEnv, run: (base: string, callCount: () => number) => Promise<void>) {
  let app: INestApplication | undefined;
  let calls = 0;
  try {
    app = await NestFactory.create(AppModule.register({ env, pool: null, fetcher: async () => { calls++; return response(); } }), { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    assert.ok(address && typeof address === 'object');
    await run(`http://127.0.0.1:${address.port}`, () => calls);
  } finally { if (app) await app.close(); }
}

// Node fetch normalizes Host and some browser headers. Exercise raw HTTP without that normalization.
async function rawHttp(url: string, headers: Record<string, string>) {
  return new Promise<{ status: number; headers: Headers; body: string }>((resolve, reject) => {
    const req = request(url, { method: 'GET', headers }, res => {
      const out = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) out.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: out, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('security config default local, rejects shared/invalid mode and refuses unnoticed auth downgrade', () => {
  assert.deepEqual(securityConfig({}), { mode: 'local' });
  assert.equal(securityConfig(envAuth).mode, 'single-user');
  const config = securityConfig({ ...envAuth, DI_HTTPS_ORIGIN: 'https://di.example.test:8443' });
  assert.equal(config.mode === 'single-user' && config.origin, 'https://di.example.test:8443');
  for (const env of [
    { DI_AUTH_MODE: 'shared' }, { DI_AUTH_MODE: 'none' },
    { DI_AUTH_PASSWORD: exampleCredential }, { DI_HTTPS_ORIGIN: 'https://di.example.test' },
    { DI_AUTH_MODE: 'single-user' }, { ...envAuth, DI_AUTH_PASSWORD: 'example-short' },
    { ...envAuth, DI_HTTPS_ORIGIN: 'http://di.example.test' }, { ...envAuth, DI_HTTPS_ORIGIN: 'https://di.example.test/path' },
    { ...envAuth, DI_HTTPS_ORIGIN: 'https://operator:example@di.example.test' },
  ]) assert.throws(() => securityConfig(env), /Invalid DI_AUTH_MODE/);
  assert.throws(() => AppModule.register({ env: { DI_AUTH_MODE: 'shared' } }), /Invalid DI_AUTH_MODE/);
});

test('local HTTP rejects DNS rebinding, forwarding, cross-site, mismatched origin and referrer; zero outbound requests', async () => {
  await withApi(envBase, async (base, count) => {
    const path = base + '/api/radar';
    const badHeaders: Record<string, string>[] = [
      { Host: 'outside.example' }, { Host: '127.0.0.1.outside.example' }, { Host: '127.0.0.1:99999' },
      { 'X-Forwarded-For': '127.0.0.1' }, { Forwarded: 'for=127.0.0.1' }, { 'X-Forwarded-Host': 'outside.example' },
      { Origin: 'https://outside.example' }, { Origin: 'null' }, { Origin: 'http://127.0.0.1:12345' },
      { Referer: 'https://outside.example/path' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' },
    ];
    for (const headers of badHeaders) {
      const result = await rawHttp(path, headers);
      assert.equal(result.status, 403, JSON.stringify(headers));
      assert.equal(result.headers.get('cache-control'), 'no-store');
      assert.equal(result.headers.get('access-control-allow-origin'), null);
    }
    assert.equal(count(), 0);
    const valid = await rawHttp(path, { Origin: base, Referer: base + '/', 'Sec-Fetch-Site': 'same-origin' });
    assert.equal(valid.status, 200);
    assert.equal(count(), 1);
    assert.equal(valid.headers.get('cache-control'), 'no-store');
    assert.equal(valid.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(valid.headers.get('x-powered-by'), null);
    assert.equal(valid.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(valid.headers.get('x-frame-options'), 'DENY');
    assert.match(valid.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    const body = JSON.parse(valid.body) as { items: { url: string }[] };
    assert.deepEqual(body.items[0].url, 'https://github.com/angular/angular/releases/tag/example');
  });
});

test('single-user auth protects every API route before service execution and accepts only correct operator credential', async () => {
  await withApi(envAuth, async (base, count) => {
    for (const path of ['health', 'radar', 'jobs', 'skills', 'config']) {
      const denied = await fetch(base + '/api/' + path);
      assert.equal(denied.status, 401);
      assert.match(denied.headers.get('www-authenticate') ?? '', /^Basic realm=/);
      assert.equal(denied.headers.get('cache-control'), 'no-store');
    }
    for (const headers of [{ Authorization: wrong }, { Authorization: 'Bearer example' }, { Authorization: 'Basic !!!' }, { Authorization: authorization + 'invalid' }]) {
      const denied = await fetch(base + '/api/radar', { headers });
      assert.equal(denied.status, 401);
      assert.doesNotMatch(await denied.text(), /example-wrong-value|synthetic credential/);
    }
    assert.equal(count(), 0);
    // Credential in a URL/query is never accepted; a valid credential does not relax query checks.
    assert.equal((await fetch(base + '/api/radar?credential=example')).status, 401);
    assert.equal((await fetch(base + '/api/radar?source=https://127.0.0.1/private', { headers: { Authorization: authorization } })).status, 400);
    assert.equal(count(), 0);
    for (const path of ['health', 'radar', 'jobs', 'skills', 'config']) {
      const valid = await fetch(base + '/api/' + path, { headers: { Authorization: authorization } });
      assert.equal(valid.status, 200);
      assert.equal(valid.headers.get('cache-control'), 'no-store');
      assert.ok(!(await valid.text()).includes(exampleCredential));
    }
    assert.equal(count(), 1);
  });
});

test('single-user mode rejects cross-origin even with valid credential, HTTPS origin is explicit', async () => {
  await withApi({ ...envAuth, DI_HTTPS_ORIGIN: 'https://di.example.test' }, async (base, count) => {
    const headers = { Authorization: authorization, Host: 'di.example.test', Origin: 'https://di.example.test', 'Sec-Fetch-Site': 'same-origin' };
    const accepted = await rawHttp(base + '/api/health', headers);
    assert.equal(accepted.status, 200);
    for (const changes of [{ Origin: 'http://di.example.test' }, { Host: 'outside.example' }, { Origin: 'https://outside.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      const denied = await rawHttp(base + '/api/radar', { ...headers, ...changes });
      assert.equal(denied.status, 403);
    }
    assert.equal(count(), 0);
    assert.equal((await rawHttp(base + '/api/radar', { Host: 'di.example.test', Origin: 'https://di.example.test' })).status, 401);
  });
});

test('rejected guesses are rate limited; valid operator is not locked out and window resets', () => {
  let now = 120_000;
  const guard = new ApiSecurityGuard(securityConfig(envAuth), () => now);
  const headers: Record<string, string> = {};
  const request = (auth: string | null, remoteAddress = '127.0.0.1') => ({
    method: 'GET', headers: { host: 'localhost:3000', ...(auth ? { authorization: auth } : {}) },
    rawHeaders: ['Host', 'localhost:3000', ...(auth ? ['Authorization', auth] : [])], socket: { remoteAddress },
  });
  const ctx = (auth: string | null, address?: string) => ({
    switchToHttp: () => ({
      getRequest: () => request(auth, address),
      getResponse: () => ({ setHeader: (name: string, value: string) => { headers[name] = value; }, removeHeader: () => undefined }),
    }),
  }) as unknown as ExecutionContext;
  for (let i = 0; i < 12; i++) assert.throws(() => guard.canActivate(ctx(wrong)), { status: 401 });
  assert.throws(() => guard.canActivate(ctx(wrong)), { status: 429 });
  assert.equal(headers['Retry-After'], '60');
  assert.equal(guard.canActivate(ctx(authorization)), true);
  assert.throws(() => guard.canActivate(ctx(authorization, '192.0.2.1')), { status: 403 });
  now += 60_000;
  assert.throws(() => guard.canActivate(ctx(wrong)), { status: 401 });
});

test('untrusted display metadata strips C1, bidi, fragments, tracking queries, and rejects unsafe URL types', () => {
  assert.equal(sanitizePlainText('Example\u202e title\u0085 <b>safe</b>', 100), 'Example title safe');
  assert.equal(sanitizePublicUrl('https://blog.python.org/example?tracking=demo#fragment', ['blog.python.org']), 'https://blog.python.org/example');
  for (const url of ['http://blog.python.org/post', 'https://name:demo@blog.python.org/post', 'https://blog.python.org.evil.example/post', 'https://blog.python.org:1234/post', 'javascript:example']) assert.equal(sanitizePublicUrl(url, ['blog.python.org']), null);
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CONTEXT_GATEWAY_LIMITS, ContextGatewayError, ContextGatewayResponseV1Schema,
  sealContextGatewayResponse, serializeContextGatewayResponse,
} from './delivery/context-gateway';
import {
  CONTEXT_GATEWAY_SEARCH_LIMITS, createContextGatewaySearchState, searchRequest,
} from './delivery/context-gateway-search';
import {
  createContextGatewayReader, openContextGatewaySnapshot, type ContextGatewaySealResponse,
} from './delivery/context-gateway-reader';

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const byteLength = (value: string) => Buffer.byteLength(value, 'utf8');
const revision = { algorithm: 'sha1' as const, hash: 'c'.repeat(40) };

function setTree(root: string, dirMode: number, fileMode: number): void {
  const visit = (dir: string) => {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile()) chmodSync(target, fileMode);
    }
    chmodSync(dir, dirMode);
  };
  visit(root);
}

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'di-gateway-search-')));
  const seal = () => setTree(root, 0o500, 0o400);
  const unseal = () => setTree(root, 0o700, 0o600);
  t.after(() => {
    try { unseal(); } catch { /* cleanup best effort */ }
    rmSync(root, { recursive: true, force: true });
  });
  const files = new Map<string, string | Buffer>();
  const write = (path: string, content: string | Buffer) => {
    unseal();
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, content, { mode: 0o600 });
    files.set(path, content);
    seal();
  };
  const writeUnlisted = (path: string, content: string | Buffer) => {
    unseal();
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, content, { mode: 0o600 });
    seal();
  };
  const manifest = () => [...files.entries()].map(([path, content]) => {
    const bytes = Buffer.from(content);
    return { path, size: bytes.length, sha256: sha256(bytes) };
  });
  const config = (options: { overrides?: Record<string, unknown>; caps?: Record<string, unknown>; scope?: string[] } = {}) => ({
    schemaVersion: 1 as const,
    projectId: 'PROJECT-SEARCH',
    sessionId: 'SESSION-SEARCH',
    contextRef: 'CTX-SEARCH',
    snapshot: { root, revision: { ...revision }, files: manifest() },
    scope: { allowedPrefixes: options.scope ?? ['src'] },
    ...(options.caps ? { caps: options.caps } : {}),
    ...options.overrides,
  });
  const search = (query: string, extra: Record<string, unknown> = {}) => ({
    schemaVersion: 1 as const,
    contextRef: 'CTX-SEARCH',
    operation: 'search' as const,
    query,
    budget: { maxResponseBytes: 4096 },
    ...extra,
  });
  return { root, files, write, writeUnlisted, manifest, config, search, seal, unseal };
}

type SearchResponse = ReturnType<ReturnType<typeof createContextGatewayReader>['execute']>;
type SearchItem = {
  path: string; fileDigest: string; trust: string;
  matches: Array<{ line: number; column: number; offset: number; length: number; text: string; truncated: boolean }>;
};

function searchItems(response: SearchResponse): SearchItem[] {
  return (response.data as { items: SearchItem[] }).items;
}

test('literal search defaults, preserves Unicode/CRLF offsets, groups deterministically by file and is untrusted data', t => {
  const f = fixture(t);
  const aContent = 'const café = "🙂";\r\nconst demo = 1;\r\nalpha demo beta demo\n';
  const bContent = 'export const demo = "demo";\n';
  const notesContent = 'demo path/notes\n';
  f.write('src/a.ts', aContent);
  f.write('src/b.ts', bContent);
  f.write('src/notes.md', notesContent);
  const reader = createContextGatewayReader(f.config());
  const request = f.search('demo', { mode: 'literal' });
  const response = reader.execute(request);
  assert.equal(response.status, 'ok');
  assert.equal(response.operation, 'search');
  assert.equal(response.completeness.complete, true);
  assert.equal(response.completeness.omittedCount, 0);
  assert.equal(response.completeness.reason, null);
  assert.equal(response.nextCursor, null);
  assert.equal(response.executionAuthorized, false);
  assert.equal(response.networkAuthorized, false);
  assert.equal(ContextGatewayResponseV1Schema.safeParse(response).success, true);
  const serialized = serializeContextGatewayResponse(response);
  assert.equal(response.metrics.responseBytes, byteLength(serialized));
  assert.ok(!serialized.includes(f.root));
  assert.equal(serialized, serializeContextGatewayResponse(reader.execute(request)));

  const items = searchItems(response);
  assert.deepEqual(items.map(item => item.path), ['src/a.ts', 'src/b.ts', 'src/notes.md']);
  for (const item of items) assert.equal(item.trust, 'untrusted-data');
  const aItem = items[0]!;
  assert.equal(aItem.fileDigest, sha256(aContent));
  assert.equal(aItem.matches.length, 3);
  const lines = aContent.split(/(?<=\n)/);
  const line2Start = byteLength(lines[0]!);
  const line3Start = line2Start + byteLength(lines[1]!);
  assert.deepEqual(aItem.matches[0], {
    line: 2, column: 7, offset: line2Start + 6, length: 4, text: 'const demo = 1;', truncated: false,
  });
  assert.equal(aItem.matches[1]!.line, 3);
  assert.equal(aItem.matches[1]!.column, 7);
  assert.equal(aItem.matches[1]!.offset, line3Start + 'alpha '.length);
  assert.equal(aItem.matches[1]!.text, 'alpha demo beta demo');
  assert.equal(aItem.matches[2]!.column, 17);
  assert.equal(aItem.matches[2]!.offset, line3Start + 'alpha demo beta '.length);
  const bItem = items[1]!;
  assert.equal(bItem.matches.length, 2);
  assert.equal(bItem.matches[0]!.text, 'export const demo = "demo";');
  assert.equal(bItem.matches[0]!.column, 'export const '.length + 1);
  assert.equal(bItem.matches[1]!.column, 'export const demo = "'.length + 1);
  assert.equal(items[2]!.matches.length, 1);

  // Omitted mode is literal by default and Unicode matches use real byte offsets
  // with code-point columns.
  const unicode = reader.execute(f.search('café'));
  assert.equal(unicode.status, 'ok');
  const unicodeMatch = searchItems(unicode)[0]!.matches[0]!;
  assert.equal(unicodeMatch.line, 1);
  assert.equal(unicodeMatch.column, 7);
  assert.equal(unicodeMatch.offset, 'const '.length);
  assert.equal(unicodeMatch.length, byteLength('café'));
  const emoji = reader.execute(f.search('🙂'));
  const emojiMatch = searchItems(emoji)[0]!.matches[0]!;
  assert.equal(emojiMatch.column, 'const café = "'.length + 1);
  assert.equal(emojiMatch.offset, byteLength('const café = "'));
  assert.equal(emojiMatch.length, byteLength('🙂'));

  // A leading BOM stays in offsets/text but is not counted as a column.
  f.write('src/bom.ts', '\uFEFFconst demo = 1;\n');
  const bom = createContextGatewayReader(f.config()).execute(f.search('demo'));
  const bomMatch = searchItems(bom).find(item => item.path === 'src/bom.ts')!.matches[0]!;
  assert.equal(bomMatch.line, 1);
  assert.equal(bomMatch.column, 7);
  assert.equal(bomMatch.offset, byteLength('\uFEFFconst '));
  assert.equal(bomMatch.text, '\uFEFFconst demo = 1;');

  // Literal metacharacters are not interpreted as regex.
  f.write('src/literal.ts', 'value = "(a+)+$";\n');
  const literalRegex = createContextGatewayReader(f.config()).execute(f.search('(a+)+$'));
  assert.equal(literalRegex.status, 'ok');
  assert.equal(searchItems(literalRegex)[0]!.matches.length, 1);
});

test('long lines use explicit truncation with exact match range recoverable via offset slice', t => {
  const f = fixture(t);
  const longLine = `${'a'.repeat(3000)}needle${'b'.repeat(3000)}`;
  const content = `${longLine}\n`;
  f.write('src/long.txt', content);
  const reader = createContextGatewayReader(f.config());
  const response = reader.execute(f.search('needle', { budget: { maxResponseBytes: 4096 } }));
  assert.equal(response.status, 'partial');
  assert.equal(ContextGatewayResponseV1Schema.safeParse(response).success, true);
  assert.equal(response.completeness.complete, false);
  assert.equal(response.completeness.reason, 'range-limit');
  assert.equal(response.completeness.omittedCount, null);
  assert.equal(response.nextCursor, null);
  const item = searchItems(response)[0]!;
  const match = item.matches[0]!;
  assert.equal(match.line, 1);
  assert.equal(match.column, 3001);
  assert.equal(match.offset, 3000);
  assert.equal(match.length, 6);
  assert.equal(match.truncated, true);
  assert.ok(match.text.length <= CONTEXT_GATEWAY_SEARCH_LIMITS.maxSnippetChars);
  assert.ok(match.text.includes('needle'));
  assert.ok(byteLength(match.text) <= 2048);
  assert.ok(!serializeContextGatewayResponse(response).includes('a'.repeat(200)));
  const slice = reader.execute({
    schemaVersion: 1, contextRef: 'CTX-SEARCH', operation: 'slice', path: 'src/long.txt',
    sourceDigest: item.fileDigest, startOffset: match.offset, endOffset: match.offset + match.length,
    budget: { maxResponseBytes: 4096 },
  });
  assert.equal(slice.status, 'ok');
  assert.equal((slice.data.items[0] as { content: string }).content, 'needle');

  const tiny = createContextGatewayReader(f.config()).execute(
    f.search('needle', { budget: { maxResponseBytes: 1024 } }),
  );
  assert.equal(tiny.status, 'blocked');
  assert.equal(tiny.completeness.reason, 'budget-too-small');
  assert.deepEqual(searchItems(tiny), []);
});

test('regex-safe mode supports bounded linear patterns and rejects unsupported or costly ones before evaluation', t => {
  const f = fixture(t);
  const content = [
    'const value = 123;', 'function demo(arg) { return arg; }', 'not matching line', 'const other = 456;', '',
  ].join('\n');
  f.write('src/regex.ts', content);
  const reader = createContextGatewayReader(f.config());
  const anchored = reader.execute(f.search('^const\\s+\\w+\\s*=\\s*\\d+;', { mode: 'regex-safe' }));
  assert.equal(anchored.status, 'ok');
  const anchoredMatches = searchItems(anchored)[0]!.matches;
  assert.deepEqual(anchoredMatches.map(match => match.line), [1, 4]);
  assert.equal(anchoredMatches[0]!.text, 'const value = 123;');
  assert.equal(anchoredMatches[1]!.text, 'const other = 456;');
  const call = reader.execute(f.search('demo\\(arg\\)', { mode: 'regex-safe' }));
  assert.equal(call.status, 'ok');
  assert.equal(searchItems(call)[0]!.matches[0]!.line, 2);
  const digits = reader.execute(f.search('[0-9]{3}', { mode: 'regex-safe' }));
  assert.equal(digits.status, 'ok');
  assert.equal(searchItems(digits)[0]!.matches.length, 2);

  f.write('src/greedy.txt', 'aaa\nab\n12345\n');
  const greedyReader = createContextGatewayReader(f.config());
  const greedy = (query: string) => greedyReader.execute(
    f.search(query, { mode: 'regex-safe', pathFilter: 'src/greedy.txt' }),
  );
  const plus = greedy('a+');
  assert.equal(plus.status, 'ok');
  const plusMatches = searchItems(plus)[0]!.matches;
  assert.equal(plusMatches.length, 2);
  assert.equal(plusMatches[0]!.text, 'aaa');
  assert.equal(plusMatches[0]!.length, 3);
  assert.equal(plusMatches[1]!.text, 'ab');
  assert.equal(plusMatches[1]!.length, 1);
  const optional = greedy('ab?');
  assert.equal(optional.status, 'ok');
  const optionalMatches = searchItems(optional)[0]!.matches;
  assert.equal(optionalMatches.length, 4);
  assert.ok(optionalMatches.slice(0, 3).every(match => match.length === 1));
  assert.equal(optionalMatches[3]!.length, 2);
  assert.equal(optionalMatches[3]!.text, 'ab');
  const alternation = greedy('ab|a');
  assert.equal(alternation.status, 'ok');
  const altMatches = searchItems(alternation)[0]!.matches;
  assert.equal(altMatches.length, 4);
  assert.ok(altMatches.slice(0, 3).every(match => match.length === 1));
  assert.equal(altMatches[3]!.length, 2);
  assert.equal(altMatches[3]!.text, 'ab');
  // Leftmost-longest differs from JavaScript leftmost-first alternation order.
  const divergent = greedy('a|ab');
  assert.equal(divergent.status, 'ok');
  const divergentMatches = searchItems(divergent)[0]!.matches;
  assert.equal(divergentMatches.length, 4);
  assert.equal(divergentMatches[3]!.line, 2);
  assert.equal(divergentMatches[3]!.length, 2);
  assert.equal(divergentMatches[3]!.text, 'ab');
  const bounded = greedy('[0-9]{2,4}');
  assert.equal(bounded.status, 'ok');
  const boundedMatches = searchItems(bounded)[0]!.matches;
  assert.equal(boundedMatches.length, 1);
  assert.equal(boundedMatches[0]!.length, 4);
  assert.equal(boundedMatches[0]!.text, '12345');

  for (const pattern of ['(a+)+$', '(a)\\1', '(?=a)', 'a{99}', '[', 'a**', 'a+?', '\\x41', '*a', '']) {
    const request = f.search(pattern, { mode: 'regex-safe' });
    const rejected = reader.execute(request);
    assert.equal(rejected.status, 'blocked', pattern);
    assert.equal(rejected.completeness.reason, 'invalid-request', pattern);
    assert.deepEqual(searchItems(rejected), []);
    assert.equal(ContextGatewayResponseV1Schema.safeParse(rejected).success, true);
  }
  const tooLong = reader.execute(f.search('a'.repeat(200), { mode: 'regex-safe' }));
  assert.equal(tooLong.status, 'blocked');
  assert.equal(tooLong.completeness.reason, 'invalid-request');

  f.write('src/slow.txt', `${'a'.repeat(60_000)}\n`);
  const slowReader = createContextGatewayReader(f.config());
  const slow = slowReader.execute(f.search('a+b', { mode: 'regex-safe', pathFilter: 'src/slow.txt' }));
  assert.equal(slow.status, 'blocked');
  assert.equal(slow.completeness.reason, 'limit-exceeded');
});

test('pathFilter stays inside the authorized allowlist, rejects traversal/sensitive/missing paths and never reads unlisted files', t => {
  const f = fixture(t);
  f.write('src/a.ts', 'const demo = 1;\n');
  f.write('src/b.ts', 'const demo = 2;\n');
  f.write('docs/readme.md', 'demo docs\n');
  f.writeUnlisted('src/unlisted.ts', 'demo unlisted\n');
  const reader = createContextGatewayReader(f.config({ scope: ['src', 'docs'] }));

  const exact = reader.execute(f.search('demo', { pathFilter: 'src/a.ts' }));
  assert.equal(exact.status, 'ok');
  assert.deepEqual(searchItems(exact).map(item => item.path), ['src/a.ts']);

  const srcOnly = reader.execute(f.search('demo', { pathFilter: 'src' }));
  assert.equal(srcOnly.status, 'ok');
  assert.deepEqual(searchItems(srcOnly).map(item => item.path), ['src/a.ts', 'src/b.ts']);

  const all = reader.execute(f.search('demo'));
  assert.equal(all.status, 'ok');
  assert.deepEqual(searchItems(all).map(item => item.path), ['docs/readme.md', 'src/a.ts', 'src/b.ts']);
  assert.ok(!serializeContextGatewayResponse(all).includes('unlisted'));

  for (const [pathFilter, status, reason] of [
    ['../escape.ts', 'blocked', 'invalid-path'],
    ['/etc/passwd', 'blocked', 'invalid-path'],
    ['src/*.ts', 'blocked', 'invalid-path'],
    ['src\\.env', 'blocked', 'invalid-path'],
    ['src/.env', 'blocked', 'sensitive-path'],
    ['src/node_modules/x.ts', 'blocked', 'sensitive-path'],
    ['outside/file.ts', 'blocked', 'path-not-allowed'],
    ['src/missing.ts', 'unavailable', 'path-not-found'],
  ] as const) {
    const response = reader.execute(f.search('demo', { pathFilter }));
    assert.equal(response.status, status, pathFilter);
    assert.equal(response.completeness.reason, reason, pathFilter);
    assert.deepEqual(searchItems(response), []);
    assert.equal(ContextGatewayResponseV1Schema.safeParse(response).success, true);
    const text = serializeContextGatewayResponse(response);
    assert.ok(!text.includes(f.root));
    assert.ok(!text.includes('unlisted'));
  }

  const wrongContext = reader.execute(f.search('demo', { contextRef: 'CTX-OTHER' }));
  assert.equal(wrongContext.status, 'unavailable');
  assert.equal(wrongContext.completeness.reason, 'context-unavailable');
  assert.equal(wrongContext.source, null);
  const wrongText = serializeContextGatewayResponse(wrongContext);
  for (const value of ['CTX-SEARCH', revision.hash, 'demo']) assert.ok(!wrongText.includes(value));

  for (const extra of [
    { query: 'demo\nnext' }, { mode: 'glob' }, { regex: '.*' }, { root: '/private/root' },
  ]) {
    const raw = { ...f.search('demo'), ...extra };
    const rejected = reader.execute(raw);
    assert.equal(rejected.status, 'blocked', JSON.stringify(extra));
    assert.equal(rejected.completeness.reason, 'invalid-request', JSON.stringify(extra));
    assert.ok(!serializeContextGatewayResponse(rejected).includes('/private/root'));
  }
  assert.throws(() => reader.execute(f.search('demo', { budget: { maxResponseBytes: 512 } })), (error: unknown) =>
    error instanceof ContextGatewayError && error.code === 'invalid-input');
});

test('pagination is deterministic, bound to scope/revision/query and cursor expiry, and preview CLI does not continue', t => {
  const f = fixture(t);
  const count = 22;
  for (let index = 0; index < count; index++) {
    f.write(`src/f${String(index).padStart(2, '0')}.ts`, `const demo = ${index};\n`);
  }
  const config = f.config();
  let now = 0;
  const reader = createContextGatewayReader(config, { now: () => now });
  const request = f.search('demo', { budget: { maxResponseBytes: 16_384 } });
  const first = reader.execute(request);
  assert.equal(first.status, 'partial');
  assert.equal(ContextGatewayResponseV1Schema.safeParse(first).success, true);
  assert.equal(first.completeness.reason, 'file-limit');
  assert.equal(first.completeness.omittedCount, null);
  assert.equal(searchItems(first).length, CONTEXT_GATEWAY_SEARCH_LIMITS.maxFilesPerPage);
  assert.equal(typeof first.nextCursor, 'string');
  assert.ok(first.metrics.responseBytes <= 16_384);
  const second = reader.execute({ ...request, cursor: first.nextCursor! });
  assert.equal(second.status, 'ok');
  assert.equal(second.completeness.complete, true);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(searchItems(second).map(item => item.path), ['src/f20.ts', 'src/f21.ts']);

  const nextRequest = { ...request, cursor: first.nextCursor! };
  for (const [changed, reason] of [
    [{ query: 'other' }, 'cursor-stale'],
    [{ mode: 'regex-safe' }, 'cursor-stale'],
    [{ pathFilter: 'src' }, 'cursor-stale'],
    [{ cursor: first.nextCursor!.slice(0, -1) + (first.nextCursor!.endsWith('0') ? '1' : '0') }, 'cursor-invalid'],
    [{ cursor: `CUR-${'B'.repeat(32)}` }, 'cursor-invalid'],
  ] as const) {
    const response = reader.execute({ ...nextRequest, ...changed });
    assert.equal(response.status, 'blocked', reason);
    assert.equal(response.completeness.reason, reason);
    assert.deepEqual(searchItems(response), []);
  }
  const otherReader = createContextGatewayReader(config, { now: () => now });
  const crossReader = otherReader.execute(nextRequest);
  assert.equal(crossReader.status, 'blocked');
  assert.equal(crossReader.completeness.reason, 'cursor-invalid');
  const changedRevision = createContextGatewayReader(f.config({
    overrides: { snapshot: { root: f.root, revision: { algorithm: 'sha1', hash: 'd'.repeat(40) }, files: f.manifest() } },
  }));
  const crossRevision = changedRevision.execute(nextRequest);
  assert.equal(crossRevision.status, 'blocked');
  assert.equal(crossRevision.completeness.reason, 'cursor-invalid');

  const sharedState = createContextGatewaySearchState();
  const clock = { now: () => 0 };
  const baseSnapshot = openContextGatewaySnapshot(config, clock);
  const cursorResponse = searchRequest(baseSnapshot, request, 0, sharedState, clock, sealContextGatewayResponse);
  assert.equal(cursorResponse.status, 'partial');
  assert.equal(typeof cursorResponse.nextCursor, 'string');
  for (const variant of [
    f.config({ scope: ['src', 'docs'] }),
    f.config({ caps: { timeoutMs: 1000 } }),
  ]) {
    const variantSnapshot = openContextGatewaySnapshot(variant, clock);
    const stale = searchRequest(
      variantSnapshot,
      { ...request, cursor: cursorResponse.nextCursor! },
      0, sharedState, clock, sealContextGatewayResponse,
    );
    assert.equal(stale.status, 'blocked');
    assert.equal(stale.completeness.reason, 'cursor-stale');
  }

  now = 1000;
  const within = reader.execute(nextRequest);
  assert.equal(within.status, 'ok');
  now = CONTEXT_GATEWAY_SEARCH_LIMITS.cursorTtlMs + 1;
  const expired = reader.execute(nextRequest);
  assert.equal(expired.status, 'blocked');
  assert.equal(expired.completeness.reason, 'cursor-stale');

  const cliRequest = f.search('demo', { budget: { maxResponseBytes: 1024 } });
  const run = (input: string) => spawnSync(
    process.execPath, ['--import', 'tsx', 'src/context-gateway-cli.ts', '--stdin'],
    { cwd: process.cwd(), input, encoding: 'utf8', timeout: 15_000 },
  );
  const cliFirst = run(JSON.stringify({ schemaVersion: 1, config, request: cliRequest }));
  assert.equal(cliFirst.status, 0, cliFirst.stderr);
  const cliResponse = JSON.parse(cliFirst.stdout);
  assert.equal(cliResponse.operation, 'search');
  assert.equal(ContextGatewayResponseV1Schema.safeParse(cliResponse).success, true);
  assert.equal(cliResponse.status, 'partial');
  assert.equal(typeof cliResponse.nextCursor, 'string');
  assert.ok(!cliFirst.stdout.includes(f.root));
  const cliNext = run(JSON.stringify({
    schemaVersion: 1, config, request: { ...cliRequest, cursor: cliResponse.nextCursor },
  }));
  assert.equal(cliNext.status, 0, cliNext.stderr);
  const next = JSON.parse(cliNext.stdout);
  assert.equal(next.status, 'blocked');
  assert.equal(next.completeness.reason, 'cursor-invalid');
});

test('per-file result limits paginate without pathFilter, but required pathFilter evidence never truncates silently', t => {
  const f = fixture(t);
  const lines = Array.from({ length: 8 }, (_, index) => `const demo${index + 1} = ${index + 1};\n`).join('');
  f.write('src/many.ts', lines);
  const reader = createContextGatewayReader(f.config());
  const request = f.search('demo', { budget: { maxResponseBytes: 4096 } });
  const first = reader.execute(request);
  assert.equal(first.status, 'partial');
  assert.equal(first.completeness.reason, 'result-limit');
  assert.equal(first.completeness.omittedCount, null);
  const firstItem = searchItems(first)[0]!;
  assert.equal(firstItem.matches.length, CONTEXT_GATEWAY_SEARCH_LIMITS.maxMatchesPerFile);
  assert.deepEqual(firstItem.matches.map(match => match.line), [1, 2, 3, 4, 5]);
  assert.equal(typeof first.nextCursor, 'string');
  const second = reader.execute({ ...request, cursor: first.nextCursor! });
  assert.equal(second.status, 'ok');
  assert.equal(second.completeness.complete, true);
  assert.deepEqual(searchItems(second)[0]!.matches.map(match => match.line), [6, 7, 8]);

  const required = reader.execute(f.search('demo', { pathFilter: 'src/many.ts' }));
  assert.equal(required.status, 'blocked');
  assert.equal(required.completeness.reason, 'limit-exceeded');
  assert.deepEqual(searchItems(required), []);
  assert.equal(ContextGatewayResponseV1Schema.safeParse(required).success, true);

  f.write('src/small.ts', 'const demo = 1;\n');
  const requiredOk = createContextGatewayReader(f.config()).execute(f.search('demo', { pathFilter: 'src/small.ts' }));
  assert.equal(requiredOk.status, 'ok');
  assert.deepEqual(searchItems(requiredOk).map(item => item.path), ['src/small.ts']);

  const longLine = `${'a'.repeat(3000)}needle${'b'.repeat(3000)}\n`;
  f.write('src/long.txt', longLine);
  const requiredBudget = createContextGatewayReader(f.config()).execute(f.search('needle', {
    pathFilter: 'src/long.txt', budget: { maxResponseBytes: 1024 },
  }));
  assert.equal(requiredBudget.status, 'blocked');
  assert.equal(requiredBudget.completeness.reason, 'limit-exceeded');
  assert.deepEqual(searchItems(requiredBudget), []);
  const requiredTruncated = createContextGatewayReader(f.config()).execute(f.search('needle', {
    pathFilter: 'src/long.txt', budget: { maxResponseBytes: 4096 },
  }));
  assert.equal(requiredTruncated.status, 'blocked');
  assert.equal(requiredTruncated.completeness.reason, 'limit-exceeded');
  assert.deepEqual(searchItems(requiredTruncated), []);
  assert.ok(!serializeContextGatewayResponse(requiredTruncated).includes('needle'));

  f.write('src/budget.txt', Array.from({ length: 5 }, (_, index) =>
    `budgettoken ${index} ${'q'.repeat(150)}\n`).join(''));
  const tightBudget = createContextGatewayReader(f.config()).execute(
    f.search('budgettoken', { budget: { maxResponseBytes: 1024 } }),
  );
  assert.equal(tightBudget.status, 'partial');
  assert.equal(ContextGatewayResponseV1Schema.safeParse(tightBudget).success, true);
  assert.equal(tightBudget.completeness.reason, 'budget');
  assert.equal(tightBudget.completeness.omittedCount, null);
  assert.ok(tightBudget.metrics.responseBytes <= 1024);
  assert.equal(typeof tightBudget.nextCursor, 'string');

  const massiveLines = Array.from({ length: 2000 }, (_, index) => `needle ${index} and needle again\n`).join('');
  f.write('src/massive.txt', massiveLines);
  const massiveFirst = createContextGatewayReader(f.config()).execute(f.search('needle '));
  assert.equal(massiveFirst.status, 'partial');
  assert.equal(massiveFirst.completeness.reason, 'result-limit');
  assert.equal(massiveFirst.completeness.omittedCount, null);
  const massiveItem = searchItems(massiveFirst)[0]!;
  assert.equal(massiveItem.matches.length, CONTEXT_GATEWAY_SEARCH_LIMITS.maxMatchesPerFile);
  assert.ok(massiveFirst.metrics.responseBytes <= 4096);
  assert.equal(typeof massiveFirst.nextCursor, 'string');
});

test('byte/time budgets, concurrency per scope and timeout checkpoint sealing are enforced', t => {
  const f = fixture(t);
  f.write('src/a.ts', `demo\n${'x'.repeat(50)}\n`);
  f.write('src/b.ts', `demo\n${'y'.repeat(50)}\n`);
  f.write('src/c.ts', `demo\n${'z'.repeat(50)}\n`);
  const config = f.config({ caps: { maxFileBytes: 80, maxTotalReadBytes: 100 } });
  const reader = createContextGatewayReader(config);
  const request = f.search('demo', { budget: { maxResponseBytes: 4096 } });
  const first = reader.execute(request);
  assert.equal(first.status, 'partial');
  assert.equal(first.completeness.reason, 'scan-limit');
  assert.equal(first.completeness.omittedCount, null);
  assert.deepEqual(searchItems(first).map(item => item.path), ['src/a.ts']);
  assert.equal(typeof first.nextCursor, 'string');
  const second = reader.execute({ ...request, cursor: first.nextCursor! });
  assert.equal(second.status, 'partial');
  assert.equal(second.completeness.reason, 'scan-limit');
  assert.deepEqual(searchItems(second).map(item => item.path), ['src/b.ts']);
  assert.equal(typeof second.nextCursor, 'string');
  const third = reader.execute({ ...request, cursor: second.nextCursor! });
  assert.equal(third.status, 'ok');
  assert.deepEqual(searchItems(third).map(item => item.path), ['src/c.ts']);
  const required = reader.execute(f.search('demo', { pathFilter: 'src' }));
  assert.equal(required.status, 'blocked');
  assert.equal(required.completeness.reason, 'limit-exceeded');

  let calls = 0;
  const timedReader = createContextGatewayReader(f.config({ caps: { timeoutMs: 100 } }), {
    now: () => (calls++ === 0 ? 0 : 1000),
  });
  const timed = timedReader.execute(f.search('demo'));
  assert.equal(timed.status, 'blocked');
  assert.equal(timed.completeness.reason, 'limit-exceeded');
  assert.deepEqual(searchItems(timed), []);

  f.write('src/many.ts', Array.from({ length: 8 }, (_, index) => `const demo${index + 1} = ${index + 1};\n`).join(''));
  const sealNow = { value: 0 };
  let capturedCursor: string | null = null;
  const previewCursor = `CUR-${'A'.repeat(32)}`;
  const sealFinalPartial: ContextGatewaySealResponse = (draft, limit) => {
    const sealed = sealContextGatewayResponse(draft, limit);
    const candidate = draft as unknown as { status?: unknown; nextCursor?: unknown };
    if (candidate.status === 'partial' && typeof candidate.nextCursor === 'string' &&
        candidate.nextCursor !== previewCursor) {
      capturedCursor = candidate.nextCursor;
      sealNow.value += 101;
    }
    return sealed;
  };
  const expiredReader = createContextGatewayReader(
    f.config({ caps: { timeoutMs: 100 } }), { now: () => sealNow.value }, sealFinalPartial,
  );
  const expired = expiredReader.execute(f.search('demo'));
  assert.equal(expired.status, 'blocked');
  assert.equal(expired.completeness.reason, 'limit-exceeded');
  assert.deepEqual(searchItems(expired), []);
  assert.equal(expired.nextCursor, null);
  assert.equal(typeof capturedCursor, 'string');
  const retry = expiredReader.execute({ ...f.search('demo'), cursor: capturedCursor! });
  assert.equal(retry.status, 'blocked');
  assert.equal(retry.completeness.reason, 'cursor-invalid');

  // In-process concurrency is limited to two search operations per scope.
  const c = fixture(t);
  c.write('src/one.ts', 'const only = 1;\n');
  let nestedDepth = 0;
  let sawBusy = false;
  const holder: { reader: ReturnType<typeof createContextGatewayReader> | null } = { reader: null };
  const reentrantSeal: ContextGatewaySealResponse = (draft, limit) => {
    if (nestedDepth < 2) {
      nestedDepth++;
      try {
        const nested = holder.reader!.execute(c.search('only'));
        if (nested.status === 'unavailable' && nested.completeness.reason === 'busy') sawBusy = true;
      } finally {
        nestedDepth--;
      }
    }
    return sealContextGatewayResponse(draft, limit);
  };
  const concurrentReader = createContextGatewayReader(c.config(), undefined, reentrantSeal);
  holder.reader = concurrentReader;
  const outer = concurrentReader.execute(c.search('only'));
  assert.equal(outer.status, 'ok');
  assert.equal(sawBusy, true);
  assert.equal(CONTEXT_GATEWAY_LIMITS.maxConcurrencyPerScope, 2);
});

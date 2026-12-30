import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSkeletonComputeCache, SKELETON_CACHE_LIMITS } from './delivery/context-gateway-cache';
import { createContextGatewayReader, snapshotMountTopologyAllowed, supportsAnchoredNofollowRead } from './delivery/context-gateway-reader';
import { ContextGatewayError, sealContextGatewayResponse, serializeContextGatewayResponse } from './delivery/context-gateway';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const input = (path: string, text = 'export function fixture() { return 7; }\n') => ({ path, text, sha256: digest(text) });
const noDeadline = () => false;

test('complete compute hits are per reader, content hash, path and docs; entries cannot be mutated', () => {
  const cache = createSkeletonComputeCache();
  const file = input('src/example.ts', '/** Documentation */\nexport function fixture() { return 7; }\n');
  const first = cache.compute(file, false, noDeadline);
  assert.equal(first.extraction.ok, true);
  assert.equal(cache.stats().entries, 0);
  first.commit();
  assert.equal(cache.stats().entries, 1);
  const latter = cache.compute(file, false, noDeadline);
  assert.deepEqual(latter.extraction, first.extraction);
  assert.notEqual(latter.extraction, first.extraction);
  assert.equal(cache.stats().hits, 1);
  if (!latter.extraction.ok) throw new Error('expected projection');
  (latter.extraction.symbols as unknown[]).length = 0;
  assert.deepEqual(cache.compute(file, false, noDeadline).extraction, first.extraction);
  for (const [other, docs] of [[file, true], [input('src/other.ts', file.text), false], [input(file.path, file.text.replace('7', '8')), false]] as const) {
    const next = cache.compute(other, docs, noDeadline);
    assert.ok(next.extraction.ok);
    next.commit();
  }
  assert.equal(cache.stats().misses, 4);
  const fresh = createSkeletonComputeCache();
  fresh.compute(file, false, noDeadline).commit();
  assert.equal(fresh.stats().hits, 0);
  assert.equal(fresh.stats().misses, 1);
  assert.deepEqual(Object.keys(cache.stats()).sort(), ['entries', 'evictions', 'hits', 'invalidations', 'misses', 'schemaVersion', 'serializedBytes']);
  assert.ok(Object.isFrozen(cache.stats()));
  assert.doesNotMatch(JSON.stringify(cache.stats()), /example|fixture|Documentation|src|token/i);
});

test('LRU entry and serialized byte limits, no admission of oversized or truncated projections', () => {
  const cache = createSkeletonComputeCache();
  const files = Array.from({ length: 9 }, (_, i) => input('src/file' + i + '.ts'));
  for (const file of files.slice(0, 8)) cache.compute(file, false, noDeadline).commit();
  cache.compute(files[0], false, noDeadline).commit(); // mark most recent
  cache.compute(files[8], false, noDeadline).commit();
  assert.equal(cache.stats().entries, SKELETON_CACHE_LIMITS.entries);
  assert.equal(cache.stats().evictions, 1);
  cache.compute(files[0], false, noDeadline);
  assert.equal(cache.stats().hits, 2);
  cache.compute(files[1], false, noDeadline);
  assert.equal(cache.stats().misses, 10);
  const large = createSkeletonComputeCache();
  // Many short, complete declarations force aggregate byte eviction.
  for (let i = 0; i < 8; i++) {
    const text = Array.from({ length: 300 }, (_, n) => 'export interface Item' + n + ' { field: string; }').join('\n');
    const result = large.compute(input('src/large' + i + '.ts', text), false, noDeadline);
    assert.ok(result.extraction.ok);
    result.commit();
  }
  assert.ok(large.stats().entries < 8);
  assert.ok(large.stats().evictions > 0);
  assert.ok(large.stats().serializedBytes <= SKELETON_CACHE_LIMITS.serializedBytes);
  const oversize = createSkeletonComputeCache();
  const text = Array.from({ length: 1000 }, (_, n) => 'export type Item' + n + ' = "' + 'x'.repeat(140) + '";').join('\n');
  const result = oversize.compute(input('src/oversize.ts', text), false, noDeadline);
  assert.ok(result.extraction.ok);
  result.commit();
  assert.equal(oversize.stats().entries, 0);
  const truncated = 'export type Long = "' + 'y'.repeat(3000) + '";';
  const projection = oversize.compute(input('src/trunc.ts', truncated), false, noDeadline);
  assert.ok(projection.extraction.ok && projection.extraction.truncatedSignatures > 0);
  projection.commit();
  assert.equal(oversize.stats().entries, 0);
});

test('parse failure, deadlines and invalidation never admit a prepared cache entry', () => {
  const cache = createSkeletonComputeCache();
  const file = input('src/demo.ts');
  const invalid = cache.compute(input('src/bad.ts', 'export function ('), false, noDeadline);
  assert.equal(invalid.extraction.ok, false);
  invalid.commit();
  assert.equal(cache.stats().entries, 0);
  assert.equal(cache.compute(file, false, () => true).extraction.ok, false);
  let exhausted = false;
  const prepared = cache.compute(file, false, () => exhausted);
  exhausted = true;
  prepared.commit();
  assert.equal(cache.stats().entries, 0);
  exhausted = false;
  const stale = cache.compute(file, false, noDeadline);
  cache.clear();
  stale.commit();
  assert.equal(cache.stats().entries, 0);
  cache.compute(file, false, noDeadline).commit();
  exhausted = true;
  assert.equal(cache.compute(file, false, () => exhausted).extraction.ok, false);
  assert.equal(cache.stats().hits, 0);
  cache.clear();
  assert.equal(cache.stats().invalidations, 1);
  assert.equal(cache.stats().serializedBytes, 0);
});

test('sealed reader rechecks verified bytes before hit, seals fresh response, and isolates generations', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'di-gateway-cache-')));
  const src = join(root, 'src'), path = join(src, 'example.ts');
  const fixture = input('src/example.ts', '/** Documentation */\nexport function fixture() { return 7; }\n');
  const many = input('src/many.ts', Array.from({ length: 30 }, (_, i) =>
    'export function fixture' + i + '(value: string): string { return value; }\n').join(''));
  mkdirSync(src, { mode: 0o700 });
  writeFileSync(path, fixture.text, { mode: 0o400 });
  writeFileSync(join(src, 'many.ts'), many.text, { mode: 0o400 });
  chmodSync(src, 0o500); chmodSync(root, 0o500);
  t.after(() => {
    chmodSync(root, 0o700); chmodSync(src, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  const conf = { schemaVersion: 1, projectId: 'PROJECT-CACHE', sessionId: 'SESSION-CACHE', contextRef: 'CTX-CACHE',
    snapshot: { root, revision: { algorithm: 'sha1', hash: 'c'.repeat(40) }, files: [fixture, many].map(file => ({ path: file.path, size: Buffer.byteLength(file.text), sha256: file.sha256 })) },
    scope: { allowedPrefixes: ['src'] }, caps: { timeoutMs: 2000 } };
  const supported = supportsAnchoredNofollowRead() && snapshotMountTopologyAllowed(readFileSync('/proc/self/mountinfo', 'utf8'), root);
  const request = { schemaVersion: 1, contextRef: conf.contextRef, operation: 'skeleton', path: fixture.path, budget: { maxResponseBytes: 4096 } };
  if (!supported && process.env.GITHUB_ACTIONS !== 'true') {
    // A runtime without the safe anchored mount topology must never serve
    // projections. CI is required to exercise the real positive path.
    if (supportsAnchoredNofollowRead()) {
      assert.throws(() => createContextGatewayReader(conf), (error: unknown) =>
        error instanceof ContextGatewayError && error.code === 'invalid-config');
    } else {
      const unavailable = createContextGatewayReader(conf);
      assert.equal(unavailable.execute(request).status, 'blocked');
      assert.equal(unavailable.skeletonCacheStats().entries, 0);
    }
    t.diagnostic('Unsupported source mount topology; positive reader required in CI.');
    return;
  }
  let now = 0, forceLate = false;
  const reader = createContextGatewayReader(conf, { now: () => now }, (draft, limit) => {
    const result = sealContextGatewayResponse(draft, limit);
    if (forceLate) now += 2001;
    return result;
  });
  const first = reader.execute(request);
  assert.equal(first.status, 'ok');
  assert.equal(reader.skeletonCacheStats().misses, 1);
  assert.equal(reader.skeletonCacheStats().entries, 1);
  const second = reader.execute(request);
  assert.equal(serializeContextGatewayResponse(first), serializeContextGatewayResponse(second));
  assert.equal(reader.skeletonCacheStats().hits, 1);
  assert.equal(reader.execute({ ...request, includeDocs: true }).status, 'ok');
  assert.equal(reader.skeletonCacheStats().misses, 2);
  const fresh = createContextGatewayReader(conf);
  assert.equal(fresh.execute(request).status, 'ok');
  assert.equal(fresh.skeletonCacheStats().hits, 0);
  forceLate = true;
  assert.equal(reader.execute(request).completeness.reason, 'limit-exceeded');
  forceLate = false;
  // A new computation that times out during sealing must not warm the cache.
  forceLate = true;
  const pagedRequest = { ...request, path: many.path, budget: { maxResponseBytes: 1024 } };
  const oldEntries = reader.skeletonCacheStats().entries;
  assert.equal(reader.execute(pagedRequest).completeness.reason, 'limit-exceeded');
  assert.equal(reader.skeletonCacheStats().entries, oldEntries);
  forceLate = false;
  const page = reader.execute(pagedRequest);
  assert.equal(page.status, 'partial');
  assert.ok(page.nextCursor);
  const hitsBefore = reader.skeletonCacheStats().hits;
  const secondPage = reader.execute(pagedRequest);
  assert.equal(secondPage.status, 'partial');
  assert.notEqual(page.nextCursor, secondPage.nextCursor);
  assert.ok(secondPage.metrics.responseBytes <= 1024);
  assert.equal(reader.skeletonCacheStats().hits, hitsBefore + 1);
  assert.equal(fresh.execute({ ...pagedRequest, cursor: page.nextCursor }).completeness.reason, 'cursor-invalid');
  const next = reader.execute({ ...pagedRequest, cursor: page.nextCursor });
  assert.equal(next.status, 'partial');
  assert.notDeepEqual(next.data.items, page.data.items);
  const hitsBeforeStale = reader.skeletonCacheStats().hits;
  // Same-size replacement cannot be served from the warm cache.
  chmodSync(path, 0o600); writeFileSync(path, fixture.text.replace('7', '8')); chmodSync(path, 0o400);
  const stale = reader.execute(request);
  assert.equal(stale.completeness.reason, 'stale-source');
  assert.deepEqual(stale.data.items, []);
  assert.equal(reader.skeletonCacheStats().entries, 0);
  assert.equal(reader.skeletonCacheStats().hits, hitsBeforeStale);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OPENCODE_CONTEXT_SOURCE_COMMIT, OPENCODE_CONTEXT_VERSION, reviewOpenCodeContextFixture,
  type OpenCodeContextSelection, type OpenCodeContextNumericFixture,
} from './delivery/opencode-context-contract';

const binding = {
  sourceCommit: OPENCODE_CONTEXT_SOURCE_COMMIT as typeof OPENCODE_CONTEXT_SOURCE_COMMIT,
  engineVersion: OPENCODE_CONTEXT_VERSION as typeof OPENCODE_CONTEXT_VERSION,
  serverDigest: 'a'.repeat(64), port: 49166, sessionDigest: 'b'.repeat(64), epochDigest: 'c'.repeat(64),
};
const selection: OpenCodeContextSelection = { ...binding, selected: true, nowMs: 2000, maxAgeMs: 1000 };
const fixture: OpenCodeContextNumericFixture = {
  ...binding, schemaVersion: 1, source: 'sanitized-synthetic-fixture', includeText: false,
  observedAtMs: 1500, throughSeq: 20, lastStepSeq: 15, compactionCount: 1,
  window: { measured: 1200, limit: 2000 }, estimatedTotal: 1350,
  buckets: [{ id: 'shell', tokens: 350 }, { id: 'chat', tokens: 1000 }],
};
const run = (patch: Partial<OpenCodeContextNumericFixture> = {}) =>
  reviewOpenCodeContextFixture(selection, Buffer.from(JSON.stringify({ ...fixture, ...patch })));

test('pinned source numeric descriptions never become occupancy, capacity, cumulative or billed usage', () => {
  const result = run();
  assert.equal(result.status, 'abstained');
  assert.equal(result.reason, 'raw-contract-not-metadata-only');
  assert.deepEqual(result.descriptive, {
    lastPositiveRecordedPromptTokens: 1200, configuredInputWindowTokens: 2000, estimatedBucketSubtotalTokens: 1350,
    estimatedBuckets: [{ id: 'chat', tokens: 1000 }, { id: 'shell', tokens: 350 }],
  });
  assert.equal(result.currentOccupancyTokens, null);
  assert.equal(result.currentCapacityTokens, null);
  assert.equal(result.occupancyBps, null);
  assert.equal(result.normalizedBuckets, null);
  assert.equal(result.cumulativeUsageTokens, null);
  assert.equal(result.billedUsageTokens, null);
  assert.equal(result.endpointMetadataOnly, false);
  assert.equal(result.realObservation, false);
  assert.equal(result.executionAuthorized, false);
  assert.deepEqual(result, run({ buckets: [...fixture.buckets].reverse() }));
  assert.ok(!JSON.stringify(result).includes(binding.sessionDigest));
});

test('zero limit and zero measured step mean unknown, no inferred occupancy from estimates or model catalog', () => {
  const result = run({ window: { measured: 0, limit: 0 }, lastStepSeq: null });
  assert.equal(result.descriptive?.lastPositiveRecordedPromptTokens, null);
  assert.equal(result.descriptive?.configuredInputWindowTokens, null);
  assert.equal(result.descriptive?.estimatedBucketSubtotalTokens, 1350);
  assert.equal(result.occupancyBps, null);
  // A reported last prompt can exceed a newly resolved window. Do not invent a denominator or ratio.
  const changedModel = run({ window: { measured: 1200, limit: 1000 } });
  assert.equal(changedModel.descriptive?.configuredInputWindowTokens, 1000);
  assert.equal(changedModel.occupancyBps, null);
});

test('exact source pin, version, selected session, server, port, epoch and read freshness required', () => {
  for (const patch of [
    { serverDigest: 'e'.repeat(64) }, { sessionDigest: 'e'.repeat(64) }, { epochDigest: 'e'.repeat(64) }, { port: 49167 },
  ]) assert.equal(run(patch).reason, 'identity-mismatch');
  const mismatch = reviewOpenCodeContextFixture({ ...selection, engineVersion: '2.6.7' }, Buffer.from(JSON.stringify(fixture)));
  assert.equal(mismatch.reason, 'selection-invalid');
  assert.equal(reviewOpenCodeContextFixture(selection, Buffer.from(JSON.stringify({ ...fixture, sourceCommit: 'd'.repeat(40) }))).reason, 'fixture-invalid');
  assert.equal(run({ observedAtMs: 999 }).reason, 'stale-fixture');
  assert.equal(run({ observedAtMs: 2001 }).reason, 'stale-fixture');
});

test('numeric fixture only: raw fields, text, step or bucket labels, unknown categories and duplicate keys fail closed', () => {
  const invalid = [
    { data: fixture },
    { ...fixture, prompt: { system: ['private prompt'] } },
    { ...fixture, cache: { session: { input: 1000 } } },
    { ...fixture, steps: [{ label: 'private command' }] },
    { ...fixture, buckets: [{ id: 'shell', tokens: 350, items: [{ label: 'private path' }] }] },
    { ...fixture, buckets: [{ id: 'unknown-category', tokens: 350 }] },
    { ...fixture, window: { ...fixture.window, model: 'private model' } },
    { ...fixture, includeText: true },
  ];
  for (const input of invalid) {
    const result = reviewOpenCodeContextFixture(selection, Buffer.from(JSON.stringify(input)));
    assert.equal(result.reason, 'fixture-invalid');
    assert.equal(result.descriptive, null);
    assert.ok(!JSON.stringify(result).includes('private'));
  }
  assert.equal(reviewOpenCodeContextFixture(selection, Buffer.alloc(16385, 'x')).reason, 'fixture-invalid');
  assert.equal(reviewOpenCodeContextFixture(selection, Buffer.from('{"schemaVersion":1,"schemaVersion":1}')).reason, 'fixture-invalid');
});

test('bounded estimate subtotal, last step relation and unique categories; no unsafe overflow or fabricated count', () => {
  for (const patch of [
    { estimatedTotal: 1200 }, { lastStepSeq: 21 }, { lastStepSeq: null },
    { window: { measured: 0, limit: 2000 } },
    { buckets: [{ id: 'chat' as const, tokens: 1000 }, { id: 'chat' as const, tokens: 350 }] },
    { buckets: [{ id: 'chat' as const, tokens: 1_000_000_000 }, { id: 'shell' as const, tokens: 1_000_000_000 }] },
  ]) assert.equal(run(patch).reason, 'inconsistent-numeric-metadata');
  assert.equal(run({ window: { measured: Number.MAX_SAFE_INTEGER, limit: 2000 } }).reason, 'fixture-invalid');
});

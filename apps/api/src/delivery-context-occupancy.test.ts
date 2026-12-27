import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_OCCUPANCY_CAPABILITY, MAX_CONTEXT_FIXTURE_BYTES, projectContextOccupancy,
  type ContextSelection, type ContextCapabilityFixture, type ContextOccupancyFixture,
} from './delivery/context-occupancy';

const binding = {
  adapter: 'portable' as const, serverDigest: 'a'.repeat(64), port: 49166, version: '0.0.1',
  sessionDigest: 'b'.repeat(64), epochDigest: 'c'.repeat(64),
};
const selection: ContextSelection = { ...binding, selected: true, nowMs: 2000, maxAgeMs: 1000 };
const capability: ContextCapabilityFixture = {
  ...binding, origin: 'fixture', capability: CONTEXT_OCCUPANCY_CAPABILITY, supported: true,
  probedAtMs: 1200, includeText: false,
};
const snapshot: ContextOccupancyFixture = {
  ...binding, schemaVersion: 1, origin: 'fixture', kind: 'active-epoch-context', includeText: false,
  observedAtMs: 1500, coverage: 'complete', capacityTokens: 10000, occupiedTokens: 5000,
  buckets: { system: 1000, tools: 2000, user: 800, assistant: 100, toolResults: 1000, other: 100 },
};
const run = (patch: Partial<ContextOccupancyFixture> = {}) =>
  projectContextOccupancy(selection, capability, JSON.stringify({ ...snapshot, ...patch }));

test('complete occupancy measures only active epoch, returns no source/session/epoch identity, never real or cumulative', () => {
  const actual = run();
  assert.equal(actual.status, 'observed');
  assert.equal(actual.occupancyBps, 5000);
  assert.equal(actual.occupiedTokens, 5000);
  assert.equal(actual.capacityTokens, 10000);
  assert.equal(actual.coverage, 'complete');
  assert.deepEqual(actual.buckets, snapshot.buckets);
  assert.equal(actual.realObservation, false);
  assert.equal(actual.source, 'fixture');
  assert.equal(actual.cumulativeUsageTokens, null);
  assert.equal(actual.executionAuthorized, false);
  assert.equal(actual.readOnly, true);
  const serialized = JSON.stringify(actual);
  for (const secret of [binding.serverDigest, binding.sessionDigest, binding.epochDigest, '49166', '0.0.1']) {
    assert.equal(serialized.includes(secret), false);
  }
});

test('missing capacity and partial bucket attribution are explicit; no inferred total or zero', () => {
  const withoutCapacity = run({ capacityTokens: null });
  assert.equal(withoutCapacity.status, 'observed');
  assert.equal(withoutCapacity.occupancyBps, null);
  assert.equal(withoutCapacity.occupiedTokens, 5000);
  const partial = run({
    occupiedTokens: null, coverage: 'partial',
    buckets: { ...snapshot.buckets, system: null, tools: null },
  });
  assert.equal(partial.status, 'observed');
  assert.equal(partial.occupiedTokens, null);
  assert.equal(partial.occupancyBps, null);
  assert.equal(partial.buckets?.system, null);
  const empty = { system: null, tools: null, user: null, assistant: null, toolResults: null, other: null };
  const unknown = run({ coverage: 'unknown', occupiedTokens: null, buckets: empty });
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.buckets, null);
});

test('only exact fixture capability and selected identity, port, session, epoch and version are accepted', () => {
  for (const patch of [
    { serverDigest: 'd'.repeat(64) }, { port: 49167 }, { sessionDigest: 'd'.repeat(64) },
    { epochDigest: 'd'.repeat(64) }, { version: '0.0.2' },
  ]) {
    assert.equal(projectContextOccupancy(selection, { ...capability, ...patch }, JSON.stringify(snapshot)).status, 'unsupported');
    const result = run(patch);
    assert.equal(result.status, 'unknown');
    assert.equal(result.capacityTokens, null);
  }
  const unsupported = { ...binding, adapter: 'opencode-v2', version: '2.6.6' };
  const result = projectContextOccupancy({ ...selection, ...unsupported }, { ...capability, ...unsupported }, JSON.stringify({ ...snapshot, ...unsupported }));
  assert.equal(result.status, 'unsupported');
  if (result.status === 'unsupported') assert.equal(result.reason, 'version-unverified');
  assert.equal(projectContextOccupancy({ ...selection, selected: false }, capability, JSON.stringify(snapshot)).status, 'unknown');
  assert.equal(projectContextOccupancy(selection, null, JSON.stringify(snapshot)).status, 'unsupported');
  assert.equal(projectContextOccupancy(selection, { ...capability, supported: false }, JSON.stringify(snapshot)).status, 'unsupported');
});

test('freshness expires observations and probes, denies future samples and observation preceding probe', () => {
  const stale = projectContextOccupancy({ ...selection, nowMs: 2600 }, { ...capability, probedAtMs: 1600 }, JSON.stringify(snapshot));
  assert.equal(stale.status, 'stale');
  assert.equal(stale.occupiedTokens, null);
  assert.equal(stale.observedAtMs, 1500);
  assert.equal(run({ observedAtMs: 2001 }).status, 'stale');
  assert.equal(run({ observedAtMs: 1199 }).status, 'unknown');
  assert.equal(projectContextOccupancy(selection, { ...capability, probedAtMs: 999 }, JSON.stringify(snapshot)).status, 'stale');
  assert.equal(projectContextOccupancy(selection, { ...capability, probedAtMs: 2001 }, JSON.stringify(snapshot)).status, 'stale');
});

test('closed fixture schema rejects text, arbitrary labels, raw provider data, unknown keys and oversized UTF-8', () => {
  const unsafe = [
    { ...snapshot, prompt: { system: ['private prompt text'] } },
    { ...snapshot, buckets: { ...snapshot.buckets, privateLabel: 1 } },
    { ...snapshot, includeText: true }, { ...snapshot, model: 'private-model' },
    { ...snapshot, cumulativeUsageTokens: 90000 }, { ...snapshot, rawTool: { input: 'private arguments' } },
    { epoch: 1, prompt: { system: [] } },
  ];
  for (const value of unsafe) {
    const result = projectContextOccupancy(selection, capability, JSON.stringify(value));
    assert.equal(result.status, 'unknown');
    assert.equal(result.buckets, null);
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
  assert.equal(projectContextOccupancy(selection, capability, 'é'.repeat(MAX_CONTEXT_FIXTURE_BYTES / 2 + 1)).status, 'unknown');
  assert.equal(projectContextOccupancy(selection, capability, '{').status, 'unknown');
  assert.equal(projectContextOccupancy(selection, capability, '{"schemaVersion":1,"schemaVersion":1}').status, 'unknown');
  assert.equal(projectContextOccupancy(selection, capability, null).status, 'unknown');
});

test('safe bounded nonnegative numeric counts and coherent coverage, zero occupancy is valid', () => {
  for (const patch of [
    { capacityTokens: 0 }, { occupiedTokens: -1 }, { occupiedTokens: 1.5 },
    { occupiedTokens: 1_000_000_001 }, { occupiedTokens: Number.MAX_SAFE_INTEGER },
    { capacityTokens: 4000 }, { occupiedTokens: 4000 },
    { buckets: { ...snapshot.buckets, system: null } },
    { buckets: { ...snapshot.buckets, system: 1_000_000_000 } },
    { coverage: 'unknown' as const },
  ]) {
    assert.equal(run(patch).status, 'unknown');
  }
  const zero = run({ occupiedTokens: 0, buckets: { system: 0, tools: 0, user: 0, assistant: 0, toolResults: 0, other: 0 } });
  assert.equal(zero.status, 'observed');
  assert.equal(zero.occupancyBps, 0);
});

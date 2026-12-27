import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectOpenCodeQuestionMetadata, type QuestionMetadataSelection, type QuestionMetadataCapability, type QuestionMetadataFixture,
} from './delivery/opencode-question-metadata';

const binding = {
  adapter: 'opencode-v2-fixture' as const, adapterVersion: '1.0.0', engineVersion: '0.0.1',
  serverDigest: 'a'.repeat(64), port: 49166, sessionDigest: 'b'.repeat(64), sessionRevision: 7,
};
const selection: QuestionMetadataSelection = { ...binding, selected: true, nowMs: 2000, maxAgeMs: 1000 };
const capability: QuestionMetadataCapability = {
  ...binding, source: 'fixture', probedAtMs: 1200, formsMetadata: 'fixture-probed', permissionMetadata: 'fixture-probed',
};
const form = {
  requestDigest: 'c'.repeat(64), sessionDigest: binding.sessionDigest, revision: 1, state: 'pending' as const,
  createdAtMs: 1300, expiresAtMs: 3000, classification: 'ordinary' as const, fieldCount: 1, optionCount: 2,
};
const permission = {
  requestDigest: 'd'.repeat(64), sessionDigest: binding.sessionDigest, revision: 2, state: 'pending' as const,
  createdAtMs: 1400, expiresAtMs: 3100, scope: 'request-only' as const,
};
const snapshot: QuestionMetadataFixture = {
  ...binding, schemaVersion: 1, source: 'fixture', observedAtMs: 1500,
  forms: { coverage: 'complete', rows: [form] }, permissions: { coverage: 'complete', rows: [permission] },
};
const run = (patch: Partial<QuestionMetadataFixture> = {}) =>
  projectOpenCodeQuestionMetadata(selection, capability, Buffer.from(JSON.stringify({ ...snapshot, ...patch })));

test('distinct ordinary form and request-only permission metadata, content-free opaque correlation and no control', () => {
  const result = run();
  assert.equal(result.forms.status, 'observed');
  assert.equal(result.forms.totalRequests, 1);
  assert.equal(result.forms.rows[0].kind, 'ordinary');
  assert.equal(result.forms.rows[0].optionCount, 2);
  assert.equal(result.forms.rows[0].reviewIntent, 'answer-question');
  assert.equal(result.permissions.rows[0].kind, 'permission');
  assert.equal(result.permissions.rows[0].reviewIntent, 'deny-permission-only');
  assert.equal(result.permissions.rows[0].canRespond, false);
  assert.equal(result.canRespond, false);
  assert.equal(result.canApprovePermission, false);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.realObservation, false);
  assert.deepEqual(result, run());
  const serialized = JSON.stringify(result);
  for (const hidden of [binding.sessionDigest, binding.serverDigest, form.requestDigest, permission.requestDigest, '49166', '0.0.1']) {
    assert.equal(serialized.includes(hidden), false);
  }
  const changed = run({ forms: { coverage: 'complete', rows: [{ ...form, revision: 2 }] } });
  assert.equal(changed.forms.rows[0].opaqueRequestId, result.forms.rows[0].opaqueRequestId);
  assert.notEqual(changed.forms.rows[0].correlationDigest, result.forms.rows[0].correlationDigest);
});

test('unknown expiry/classification or scope cannot become answerable or denyable; expired row distinct', () => {
  const noExpiry = run({ forms: { coverage: 'complete', rows: [{ ...form, expiresAtMs: null }] } });
  assert.equal(noExpiry.forms.rows[0].state, 'unknown');
  assert.equal(noExpiry.forms.rows[0].reviewIntent, null);
  const expired = run({ forms: { coverage: 'complete', rows: [{ ...form, expiresAtMs: selection.nowMs }] } });
  assert.equal(expired.forms.rows[0].state, 'expired');
  assert.equal(expired.forms.rows[0].reviewIntent, null);
  const unknown = run({ forms: { coverage: 'complete', rows: [{ ...form, classification: 'unknown' }] },
    permissions: { coverage: 'complete', rows: [{ ...permission, scope: 'unknown' }] } });
  assert.equal(unknown.forms.rows[0].kind, 'unknown-form');
  assert.equal(unknown.forms.rows[0].optionCount, null);
  assert.equal(unknown.forms.rows[0].reviewIntent, null);
  assert.equal(unknown.permissions.rows[0].state, 'unknown');
  assert.equal(unknown.permissions.rows[0].reviewIntent, null);
  const broad = run({ permissions: { coverage: 'complete', rows: [{ ...permission, scope: 'session-wide' }] } });
  assert.equal(broad.permissions.rows[0].reviewIntent, null);
});

test('2.6.6 unsupported even with fixture probe, exact capability and per-channel independence', () => {
  const unsupported = { ...binding, engineVersion: '2.6.6' };
  const denied = projectOpenCodeQuestionMetadata({ ...selection, ...unsupported }, { ...capability, ...unsupported }, Buffer.from(JSON.stringify({ ...snapshot, ...unsupported })));
  assert.equal(denied.forms.reason, 'version-unverified');
  assert.equal(denied.permissions.status, 'unsupported');
  const partial = projectOpenCodeQuestionMetadata(selection, { ...capability, formsMetadata: 'unverified' }, Buffer.from(JSON.stringify(snapshot)));
  assert.equal(partial.forms.status, 'unsupported');
  assert.equal(partial.forms.totalRequests, null);
  assert.equal(partial.permissions.status, 'observed');
  for (const patch of [{ engineVersion: '0.0.2' }, { port: 49167 }, { serverDigest: 'f'.repeat(64) }, { sessionRevision: 6 }]) {
    const mismatch = projectOpenCodeQuestionMetadata(selection, { ...capability, ...patch }, Buffer.from(JSON.stringify(snapshot)));
    assert.equal(mismatch.forms.status, 'unsupported');
    assert.equal(run(patch).forms.status, 'unknown');
  }
  assert.equal(projectOpenCodeQuestionMetadata({ ...selection, selected: false }, capability, Buffer.from(JSON.stringify(snapshot))).forms.status, 'unknown');
});

test('foreign request, duplicates across kinds, and invalid timestamp fail closed', () => {
  assert.equal(run({ forms: { coverage: 'complete', rows: [{ ...form, sessionDigest: 'e'.repeat(64) }] } }).forms.reason, 'identity-mismatch');
  assert.equal(run({ forms: { coverage: 'complete', rows: [form, form] } }).forms.reason, 'duplicate-request');
  const both = run({ permissions: { coverage: 'complete', rows: [{ ...permission, requestDigest: form.requestDigest }] } });
  assert.equal(both.forms.status, 'unknown');
  assert.equal(both.permissions.status, 'unknown');
  assert.equal(run({ forms: { coverage: 'complete', rows: [{ ...form, createdAtMs: 1600 }] } }).forms.reason, 'invalid-timing');
  assert.equal(run({ forms: { coverage: 'complete', rows: [{ ...form, expiresAtMs: 1200 }] } }).forms.reason, 'invalid-timing');
});

test('absent/partial list is not zero, stale or future evidence denied, complete empty list explicitly observed', () => {
  const empty = run({ forms: { coverage: 'complete', rows: [] }, permissions: null });
  assert.equal(empty.forms.status, 'observed');
  assert.equal(empty.forms.totalRequests, 0);
  assert.equal(empty.permissions.status, 'unknown');
  assert.equal(empty.permissions.totalRequests, null);
  const partial = run({ forms: { coverage: 'partial', rows: [form] } });
  assert.equal(partial.forms.totalRequests, null);
  assert.equal(partial.forms.rows.length, 1);
  assert.equal(run({ observedAtMs: 2001 }).forms.status, 'stale');
  const old = projectOpenCodeQuestionMetadata({ ...selection, nowMs: 2600 }, { ...capability, probedAtMs: 1600 }, Buffer.from(JSON.stringify(snapshot)));
  assert.equal(old.forms.status, 'stale');
  assert.equal(projectOpenCodeQuestionMetadata(selection, { ...capability, probedAtMs: 999 }, Buffer.from(JSON.stringify(snapshot))).forms.reason, 'capability-stale');
  assert.equal(run({ observedAtMs: 1100 }).forms.reason, 'capability-unverified');
});

test('strict bounds and content rejection: no raw text, label, tools, resources, or approval data', () => {
  const invalid = [
    { ...snapshot, forms: { coverage: 'complete', rows: [{ ...form, question: 'private prompt' }] } },
    { ...snapshot, forms: { coverage: 'complete', rows: [{ ...form, options: ['private choice label'] }] } },
    { ...snapshot, forms: { coverage: 'complete', rows: [{ ...form, optionCount: 7 }] } },
    { ...snapshot, forms: { coverage: 'complete', rows: Array.from({ length: 17 }, () => form) } },
    { ...snapshot, permissions: { coverage: 'complete', rows: [{ ...permission, resources: ['private resource'] }] } },
    { ...snapshot, permissions: { coverage: 'complete', rows: [{ ...permission, approval: 'always' }] } },
    { ...snapshot, permissions: { coverage: 'complete', rows: [{ ...permission, state: 'acknowledged' }] } },
  ];
  for (const item of invalid) {
    const result = projectOpenCodeQuestionMetadata(selection, capability, Buffer.from(JSON.stringify(item)));
    assert.equal(result.forms.status, 'unknown');
    assert.equal(result.permissions.rows.length, 0);
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
  assert.equal(projectOpenCodeQuestionMetadata(selection, capability, Buffer.alloc(32769, 'x')).forms.status, 'unknown');
  assert.equal(projectOpenCodeQuestionMetadata(selection, capability, Buffer.from('{"schemaVersion":1,"schemaVersion":1}')).forms.status, 'unknown');
});

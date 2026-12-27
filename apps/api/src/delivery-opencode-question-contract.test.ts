import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OPENCODE_QUESTION_SOURCE_COMMIT, OPENCODE_QUESTION_SOURCE_VERSION, reviewOpenCodeQuestionContract,
  type OpenCodeQuestionContractSelection, type OpenCodeQuestionContractFixture,
} from './delivery/opencode-question-contract';

const binding = {
  sourceCommit: OPENCODE_QUESTION_SOURCE_COMMIT as typeof OPENCODE_QUESTION_SOURCE_COMMIT,
  engineVersion: OPENCODE_QUESTION_SOURCE_VERSION as typeof OPENCODE_QUESTION_SOURCE_VERSION,
  serverDigest: 'a'.repeat(64), port: 49166, sessionDigest: 'b'.repeat(64), sessionRevision: 7,
};
const selection: OpenCodeQuestionContractSelection = {
  ...binding, selected: true, nowMs: 2000, maxAgeMs: 1000, selectedPermissionDigest: 'c'.repeat(64),
};
const first = { requestDigest: 'c'.repeat(64), sessionDigest: binding.sessionDigest, sourceMessage: { status: 'known' as const, digest: 'e'.repeat(64) } };
const second = { ...first, requestDigest: 'd'.repeat(64) };
const third = { ...first, requestDigest: 'f'.repeat(64), sourceMessage: { status: 'known' as const, digest: '1'.repeat(64) } };
const fixture: OpenCodeQuestionContractFixture = {
  ...binding, schemaVersion: 1, source: 'sanitized-synthetic-fixture', observedAtMs: 1500,
  forms: { coverage: 'complete', rowCount: 2 },
  permissions: { coverage: 'complete', instance: 'live', rows: [first, second, third] },
};
const run = (patch: Partial<OpenCodeQuestionContractFixture> = {}, selected = selection) =>
  reviewOpenCodeQuestionContract(selected, Buffer.from(JSON.stringify({ ...fixture, ...patch })));

test('pinned read APIs leak metadata and rejection can affect a batch; even one observed request never permits denial', () => {
  const result = run();
  assert.equal(result.status, 'abstained');
  assert.equal(result.reason, 'raw-contract-and-batch-reject-no-go');
  assert.equal(result.formMetadataOnly, false);
  assert.equal(result.permissionMetadataOnly, false);
  assert.equal(result.rejectionScope, 'same-session-source-message-batch');
  assert.equal(result.requestOnlyDenyProven, false);
  assert.equal(result.canRespond, false);
  assert.equal(result.canApprovePermission, false);
  assert.equal(result.canDenyPermission, false);
  assert.equal(result.canResolveForm, false);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.realObservation, false);
  assert.deepEqual(result.descriptive, {
    syntheticFormCount: 2, syntheticPermissionCount: 3, syntheticOtherMatchingRequests: 1,
  });
  const singular = run({ permissions: { coverage: 'complete', instance: 'live', rows: [first] } });
  assert.equal(singular.descriptive?.syntheticOtherMatchingRequests, 0);
  assert.equal(singular.canDenyPermission, false);
  for (const hidden of [binding.serverDigest, binding.sessionDigest, first.requestDigest, first.sourceMessage.digest]) {
    assert.ok(!JSON.stringify(result).includes(hidden));
  }
});

test('same-session standalone requests with absent source message are another matching batch, not a single request', () => {
  const standalone = run({ permissions: { coverage: 'complete', instance: 'live', rows: [
    { ...first, sourceMessage: { status: 'absent' } }, { ...second, sourceMessage: { status: 'absent' } }, third,
  ] } });
  assert.equal(standalone.descriptive?.syntheticOtherMatchingRequests, 1);
  assert.equal(standalone.canDenyPermission, false);
  const unknown = run({ permissions: { coverage: 'complete', instance: 'live', rows: [
    first, { ...second, sourceMessage: { status: 'unknown' } },
  ] } });
  assert.equal(unknown.descriptive?.syntheticOtherMatchingRequests, null);
  const sourceUnknown = run({ permissions: { coverage: 'complete', instance: 'live', rows: [
    { ...first, sourceMessage: { status: 'unknown' } }, second,
  ] } });
  assert.equal(sourceUnknown.descriptive?.syntheticOtherMatchingRequests, null);
});

test('partial, unavailable or non-live lists are unknown, not zero; complete synthetic live empty is zero but not authority', () => {
  const partial = run({ forms: { coverage: 'partial', rowCount: 0 },
    permissions: { coverage: 'partial', instance: 'live', rows: [first] } });
  assert.deepEqual(partial.descriptive, {
    syntheticFormCount: null, syntheticPermissionCount: null, syntheticOtherMatchingRequests: null,
  });
  const noSelection = { ...selection, selectedPermissionDigest: null };
  const disconnected = run({ permissions: { coverage: 'complete', instance: 'not-live', rows: [] }, forms: null }, noSelection);
  assert.equal(disconnected.descriptive?.syntheticPermissionCount, null);
  assert.equal(disconnected.descriptive?.syntheticFormCount, null);
  const empty = run({ permissions: { coverage: 'complete', instance: 'live', rows: [] } }, noSelection);
  assert.equal(empty.descriptive?.syntheticPermissionCount, 0);
  assert.equal(empty.canDenyPermission, false);
  assert.equal(run({ permissions: { coverage: 'complete', instance: 'not-live', rows: [first] } }).reason, 'inconsistent-instance');
  assert.equal(run({ permissions: null }).reason, 'selected-request-unavailable');
});

test('exact pinned source, chosen session/revision, selected request, foreign row identity, duplicate and freshness fail closed', () => {
  for (const patch of [{ serverDigest: '9'.repeat(64) }, { sessionDigest: '9'.repeat(64) }, { sessionRevision: 8 }, { port: 49167 }]) {
    assert.equal(run(patch).reason, 'identity-mismatch');
  }
  assert.equal(run({}, { ...selection, engineVersion: '2.6.7' } as unknown as OpenCodeQuestionContractSelection).reason, 'selection-invalid');
  assert.equal(run({ permissions: { coverage: 'complete', instance: 'live', rows: [{ ...first, sessionDigest: '9'.repeat(64) }] } }).reason, 'identity-mismatch');
  assert.equal(run({ permissions: { coverage: 'complete', instance: 'live', rows: [first, first] } }).reason, 'duplicate-request');
  assert.equal(run({}, { ...selection, selectedPermissionDigest: '9'.repeat(64) }).reason, 'selected-request-unavailable');
  assert.equal(run({ observedAtMs: 999 }).reason, 'stale-fixture');
  assert.equal(run({ observedAtMs: 2001 }).reason, 'stale-fixture');
});

test('raw form/permission/detail/event data, IDs, answers, args, arbitrary text, oversized and duplicate keys denied with no echo', () => {
  const invalid = [
    { data: fixture },
    { ...fixture, forms: { coverage: 'complete', rowCount: 1, rows: [{ title: 'private form', fields: [] }] } },
    { ...fixture, permissions: { coverage: 'complete', instance: 'live', rows: [{ ...first, resources: ['private path'] }] } },
    { ...fixture, permissions: { coverage: 'complete', instance: 'live', rows: [{ ...first, source: { messageID: 'private-id' } }] } },
    { ...fixture, answer: 'private answer' },
    { ...fixture, forms: { coverage: 'complete', rowCount: 17 } },
    { ...fixture, sourceCommit: '0'.repeat(40) },
  ];
  for (const json of invalid) {
    const result = reviewOpenCodeQuestionContract(selection, Buffer.from(JSON.stringify(json)));
    assert.equal(result.reason, 'fixture-invalid');
    assert.equal(result.descriptive, null);
    assert.ok(!JSON.stringify(result).includes('private'));
  }
  assert.equal(reviewOpenCodeQuestionContract(selection, Buffer.alloc(16385, 'x')).reason, 'fixture-invalid');
  assert.equal(reviewOpenCodeQuestionContract(selection, Buffer.from('{"schemaVersion":1,"schemaVersion":1}')).reason, 'fixture-invalid');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertPlanReferences, parseDeliveryDocument } from './delivery/contracts';
import { deliveryFixture } from './delivery/fixtures';

const invalid = /Invalid delivery document/;
test('portable frontend and backend v1 fixtures serialize and keep stable references', () => {
  for (const profile of ['frontend', 'backend'] as const) {
    const f = deliveryFixture(profile);
    const roundtrip = (value: unknown) => JSON.parse(JSON.stringify(value));
    const spec = parseDeliveryDocument('specification', roundtrip(f.spec));
    const plan = parseDeliveryDocument('plan', roundtrip(f.plan));
    assert.deepEqual(spec, f.spec);
    assert.deepEqual(plan, f.plan);
    assertPlanReferences(spec, plan);
    assert.deepEqual(parseDeliveryDocument('receipt', roundtrip(f.receipt)), f.receipt);
    assert.deepEqual(parseDeliveryDocument('evidence', roundtrip(f.evidence)), f.evidence);
    assert.deepEqual(parseDeliveryDocument('capabilities', roundtrip(f.capabilities)), f.capabilities);
  }
});

test('unsupported schemas, extra keys, invalid IDs and digest lengths are rejected', () => {
  const f = deliveryFixture('backend');
  for (const input of [{ ...f.spec, schemaVersion: 2 }, { ...f.spec, taskId: 'private/session' },
    { ...f.spec, unexpected: 'untrusted' }, { ...f.spec, requirements: [{ ...f.spec.requirements[0], unexpected: 1 }] }])
    assert.throws(() => parseDeliveryDocument('specification', input), invalid);
  assert.throws(() => parseDeliveryDocument('plan', { ...f.plan, planDigest: 'abc' }), invalid);
  assert.throws(() => parseDeliveryDocument('plan', { ...f.plan, base: { algorithm: 'sha1', hash: 'a'.repeat(64) } }), invalid);
  assert.throws(() => parseDeliveryDocument('plan', { ...f.plan, base: { algorithm: 'sha1', hash: '0'.repeat(40) } }), invalid);
});
test('specification rejects duplicates, dangling references and missing required coverage', () => {
  const fresh = () => deliveryFixture('backend').spec;
  const mutations: Array<(s: ReturnType<typeof fresh>) => void> = [
    (s) => s.requirements.push({ ...s.requirements[0] }),
    (s) => s.criteria[0].requirementIds.push('REQ-01'),
    (s) => { s.criteria[0].requirementIds = ['REQ-MISSING']; },
    (s) => { s.criteria[0].contractIds = ['CT-MISSING']; },
    (s) => { s.criteria[0].gateIds = []; },
    (s) => { s.criteria[0].priority = 'advisory'; },
    (s) => { s.requirements[0].state = 'retired'; },
    (s) => { s.specVersion = 2; },
  ];
  for (const mutate of mutations) {
    const spec = fresh();
    mutate(spec);
    assert.throws(() => parseDeliveryDocument('specification', spec), invalid);
  }
});
test('bounded data rejects malformed Unicode, oversized values, non-JSON input and unsafe paths', () => {
  const { spec, plan } = deliveryFixture('frontend');
  for (const objective of ['\ud800', '\u202e', 'x'.repeat(300_000), '\n', '   '])
    assert.throws(() => parseDeliveryDocument('specification', { ...spec, objective }), invalid);
  let getterCalled = false;
  const impure = { ...spec };
  Object.defineProperty(impure, 'objective', { enumerable: true, get() { getterCalled = true; return 'hidden'; } });
  assert.throws(() => parseDeliveryDocument('specification', impure), invalid);
  assert.equal(getterCalled, false);
  assert.throws(() => parseDeliveryDocument('specification', { ...spec, openQuestions: Array(257).fill({ question: 'Q', blocking: false }) }), invalid);
  for (const path of ['../outside', '/root', 'src/*', 'src\\file', 'src//file', '.git/config', 'src/../other'])
    assert.throws(() => parseDeliveryDocument('plan', { ...plan, scope: { ...plan.scope, allowedPrefixes: [path] } }), invalid);
  for (const n of [-1, -0, Infinity, NaN, 1.1, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => parseDeliveryDocument('plan', { ...plan, budget: { ...plan.budget, maxCostMicroUsd: n } }), invalid);
});
test('plan cross-references cannot silently remove required gates or deliverables', () => {
  const { spec, plan } = deliveryFixture('backend');
  const fail = /references do not match/;
  assert.throws(() => assertPlanReferences(spec, { ...plan, taskId: 'TASK-OTHER' }), fail);
  assert.throws(() => assertPlanReferences(spec, { ...plan, gates: [{ ...plan.gates[0], id: 'GT-OTHER' }] }), fail);
  assert.throws(() => assertPlanReferences(spec, { ...plan, gates: [{ ...plan.gates[0], priority: 'advisory' }] }), fail);
  assert.throws(() => assertPlanReferences(spec, { ...plan, scope: { ...plan.scope, deliverableIds: ['DEL-OTHER'] } }), fail);
  assert.throws(() => parseDeliveryDocument('plan', { ...plan, gates: [{ ...plan.gates[0], independentRequired: false }] }), invalid);
});
test('receipt and evidence claims never accept imported approval or trust', () => {
  const { receipt, evidence, capabilities } = deliveryFixture('frontend');
  assert.throws(() => parseDeliveryDocument('receipt', { ...receipt, approved: true }), invalid);
  assert.throws(() => parseDeliveryDocument('evidence', { ...evidence, sourceClass: 'verified-runner' }), invalid);
  assert.throws(() => parseDeliveryDocument('receipt', { ...receipt, candidate: null }), invalid);
  assert.throws(() => parseDeliveryDocument('receipt', { ...receipt, finishedAt: '2026-02-30T10:00:00.000Z' }), invalid);
  assert.throws(() => parseDeliveryDocument('receipt', { ...receipt, finishedAt: '2026-01-01T09:00:00.000Z' }), invalid);
  assert.throws(() => parseDeliveryDocument('evidence', { ...evidence, outcome: 'pass' }), invalid);
  assert.throws(() => parseDeliveryDocument('evidence', { ...evidence, counts: { ...evidence.counts, passed: 2 } }), invalid);
  assert.throws(() => parseDeliveryDocument('capabilities', {
    ...capabilities, capabilities: [{ ...capabilities.capabilities[0], enforced: 'verified' }],
  }), invalid);
  assert.equal(parseDeliveryDocument('receipt', { ...receipt, status: 'unknown', candidate: null, finishedAt: null }).status, 'unknown');
});

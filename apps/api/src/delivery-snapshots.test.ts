import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deliveryFixture } from './delivery/fixtures';
import { parseDeliveryDocument } from './delivery/contracts';
import {
  canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest, policySnapshot, recordLocalPlanDecision,
  requireLocalPlanApproval, sealPlan, specificationSnapshot, validateSpecSuccessor, verifyPlanBundle,
} from './delivery/snapshots';

const bytes = (s: string) => Buffer.from(s, 'utf8');
const beforeExpiry = '2026-01-01T10:00:15.000Z';
const later = '2026-01-01T10:00:45.000Z';
const cmd = { actorId: 'ACTOR-LOCAL', id: 'APPROVAL-01', at: beforeExpiry, decision: 'approved' as const };
function bundleFixture() {
  const { spec, plan } = deliveryFixture('backend');
  const policy = {
    schemaVersion: 1, id: plan.policy.id, revision: 1, mode: 'manual', projectId: plan.projectId,
    scope: { allowedPrefixes: ['src'], excludedPrefixes: [], sensitivePrefixes: [], approvedSensitivePrefixes: [] }, risks: [],
    catalogDigest: 'f'.repeat(64), actorRosterDigest: 'e'.repeat(64), allowedProfileIds: [plan.profileId], allowedRoleIds: [...plan.roleIds],
    roleScopes: plan.roleIds.map((roleId) => ({ roleId, readPrefixes: ['src'], writePrefixes: [] })),
    gates: structuredClone(plan.gates), mandatoryGateIds: ['GT-01'], budget: { ...plan.budget },
  };
  const { planDigest: unused, ...preimage } = plan;
  void unused;
  preimage.specDigest = specificationSnapshot(spec).digest;
  preimage.policy = { id: policy.id, revision: policy.revision, digest: policySnapshot(policy).digest };
  const bundle = sealPlan(spec, policy, preimage);
  return { bundle, preimage, spec, policy };
}
test('strict JSON detects escaped duplicate keys before ordinary JSON parsing', () => {
  for (const raw of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"nested":{"a":1,"a":2}}',
    '{"x": [1,]}', '{"x":1,}', '{"x":01}', '{"x":-0}', '{"x":1.0}', '{"x":1e2}',
    '{"x":9007199254740992}', '{"x":"\\udc00"}', '{"x":"\\ud800"}', '{"x":"\\z"}',
    '{"__proto__":{}}', '{"x":NaN}', '{"x":1}{}', '\ufeff{}', '//comment\n{}',
    '['.repeat(18) + '0' + ']'.repeat(18), '[' + '0,'.repeat(256) + '0]',
    '"' + 'x'.repeat(256 * 1024) + '"']) {
    assert.throws(() => decodeDeliveryJson(bytes(raw)), /Invalid delivery JSON/);
  }
  assert.throws(() => decodeDeliveryJson(Uint8Array.from([0x22, 0xc3, 0x28, 0x22])), /Invalid delivery JSON/);
  assert.equal(canonicalDeliveryJson(decodeDeliveryJson(bytes(' {"x":"\\ud83d\\ude00", "n":-5} '))), '{"n":-5,"x":"😀"}');
  const spec = deliveryFixture('backend').spec;
  assert.deepEqual(parseDeliveryDocument('specification', decodeDeliveryJson(bytes(JSON.stringify(spec)))), spec);
});
test('canonical integer subset is deterministic, sorts raw UTF-16 keys and preserves array order', () => {
  const value = { '2': 2, '10': 10, 'é': 3, 'é': 4, '😀': 1, 'דּ': 5, a: [{ z: 2, a: 1 }, 3, false, null] };
  const expected = '{"10":10,"2":2,"a":[{"a":1,"z":2},3,false,null],"é":4,"é":3,"😀":1,"דּ":5}';
  assert.equal(canonicalDeliveryJson(value), expected);
  assert.equal(canonicalDeliveryJson(decodeDeliveryJson(bytes(expected))), expected);
  assert.notEqual(canonicalDeliveryJson(['é']), canonicalDeliveryJson(['é']));
  assert.notEqual(deliveryDigest('spec', [1,2]), deliveryDigest('spec', [2,1]));
  const sparse = Array(3); sparse[2] = 1;
  for (const v of [undefined, NaN, -0, 0.1, Infinity, new Date(), '\ud800', sparse]) {
    assert.throws(() => canonicalDeliveryJson(v), /Invalid delivery JSON/);
  }
  for (const domain of ['spec','policy','plan','evidence','approval'] as const) {
    const expectedHash = createHash('sha256').update('di:' + domain + ':v1\n' + expected, 'utf8').digest('hex');
    assert.equal(deliveryDigest(domain, value), expectedHash);
  }
  assert.notEqual(deliveryDigest('plan', value), deliveryDigest('policy', value));
});
test('snapshots are frozen copies, bind exact digests and reject altered or broadened plans', () => {
  const { bundle, preimage, spec, policy } = bundleFixture();
  assert.ok(Object.isFrozen(bundle.plan.gates[0].recipe));
  assert.ok(Object.isFrozen(bundle.specification.requirements));
  assert.equal(verifyPlanBundle(spec, policy, bundle.plan).plan.planDigest, bundle.plan.planDigest);
  assert.throws(() => verifyPlanBundle({ ...spec, objective: 'Changed' }, policy, bundle.plan), /mismatch/);
  assert.throws(() => verifyPlanBundle(spec, { ...policy, catalogDigest: '0'.repeat(64) }, bundle.plan), /mismatch/);
  assert.throws(() => verifyPlanBundle(spec, policy, { ...bundle.plan, base: { algorithm: 'sha1', hash: 'c'.repeat(40) } }), /mismatch/);
  assert.throws(() => sealPlan(spec, policy, bundle.plan), /preimage/);
  assert.throws(() => sealPlan(spec, policy, { ...preimage, budget: { ...preimage.budget, maxRequests: 1 } }), /mismatch/);
  assert.throws(() => sealPlan(spec, policy, { ...preimage, budget: { ...preimage.budget, maxRequests: null } }), /mismatch/);
  assert.throws(() => sealPlan(spec, policy, { ...preimage, gates: [{ ...preimage.gates[0], oracle: { ...preimage.gates[0].oracle, digest: 'c'.repeat(64) } }] }), /mismatch/);
  const narrower = sealPlan(spec, policy, { ...preimage, scope: { ...preimage.scope, excludedPrefixes: ['src/extra'] } });
  assert.notEqual(narrower.plan.planDigest, bundle.plan.planDigest);
  policy.gates[0].expected = 'New';
  assert.notEqual(bundle.policy.gates[0].expected, policy.gates[0].expected);
});
test('successor pins predecessor and preserves historical IDs and contract revisions', () => {
  const { spec } = bundleFixture();
  const next = structuredClone(spec);
  next.specVersion = 2; next.previousSpecDigest = specificationSnapshot(spec).digest;
  next.objective = 'Updated objective';
  validateSpecSuccessor(spec, next);
  assert.throws(() => validateSpecSuccessor(spec, { ...next, specVersion: 3 }), /successor/);
  assert.throws(() => validateSpecSuccessor(spec, { ...next, previousSpecDigest: '0'.repeat(64) }), /successor/);
  const contractChanged = structuredClone(next);
  contractChanged.contracts[0].contentDigest = '3'.repeat(64);
  assert.throws(() => validateSpecSuccessor(spec, contractChanged), /successor/);
  contractChanged.contracts[0].revision = 2;
  validateSpecSuccessor(spec, contractChanged);
  const withNew = structuredClone(next);
  withNew.requirements.push({ ...withNew.requirements[0], id: 'REQ-02' });
  withNew.criteria.push({ ...structuredClone(withNew.criteria[0]), id: 'AC-02', requirementIds: ['REQ-02'] });
  withNew.requirements[0].state = 'retired'; withNew.criteria[0].state = 'retired';
  validateSpecSuccessor(spec, withNew);
  const reopened = structuredClone(withNew);
  reopened.specVersion = 3; reopened.previousSpecDigest = specificationSnapshot(withNew).digest;
  reopened.requirements[0].state = 'active'; reopened.criteria[0].state = 'active';
  assert.throws(() => validateSpecSuccessor(withNew, reopened), /successor/);
});
test('approval requires explicit protected decision and rejects replay, revocation and changed plan', () => {
  const { bundle, preimage, spec, policy } = bundleFixture();
  assert.throws(() => requireLocalPlanApproval(bundle, [], later), /No current/);
  const approval = recordLocalPlanDecision(bundle, [], cmd);
  assert.equal(requireLocalPlanApproval(bundle, [approval], later).approvalDigest, approval.approvalDigest);
  assert.throws(() => requireLocalPlanApproval(bundle, [approval], '2026-01-01T10:01:00.000Z'), /not ready/);
  const changed = sealPlan(spec, policy, { ...preimage, scope: { ...preimage.scope, excludedPrefixes: ['src/private', 'src/extra'] } });
  assert.throws(() => requireLocalPlanApproval(changed, [approval], later), /chain mismatch/);
  assert.throws(() => requireLocalPlanApproval(bundle, [{ ...approval, actorId: 'ACTOR-OTHER' }], later), /chain mismatch/);
  assert.throws(() => requireLocalPlanApproval(bundle, [approval, approval], later), /chain mismatch/);
  const revocation = recordLocalPlanDecision(bundle, [approval], { ...cmd, id: 'APPROVAL-02', at: later, decision: 'revoked' });
  assert.equal(revocation.previousApprovalDigest, approval.approvalDigest);
  assert.throws(() => requireLocalPlanApproval(bundle, [approval, revocation], later), /No current/);
  assert.throws(() => recordLocalPlanDecision(bundle, [], { ...cmd, decision: 'revoked' }), /chain mismatch/);
  const rejected = recordLocalPlanDecision(bundle, [], { ...cmd, decision: 'rejected' });
  assert.throws(() => requireLocalPlanApproval(bundle, [rejected], later), /No current/);
  // A run receipt cannot transport an approval, even one whose digest matches.
  const receipt = deliveryFixture('backend').receipt;
  assert.throws(() => parseDeliveryDocument('receipt', { ...receipt, approval }), /Invalid delivery document/);
});
test('blocking assumptions or questions allow draft snapshots, never approval', () => {
  const { preimage, spec, policy } = bundleFixture();
  const incomplete = { ...spec, openQuestions: [{ question: 'Meaning unknown', blocking: true }] };
  const candidate = sealPlan(incomplete, policy, { ...preimage, specDigest: specificationSnapshot(incomplete).digest });
  assert.throws(() => recordLocalPlanDecision(candidate, [], cmd), /not ready/);
});

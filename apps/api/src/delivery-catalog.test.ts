import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogFixture as fixture } from './delivery/catalog-fixtures';
import { parseDeliveryDocument } from './delivery/contracts';
import {
  assertCatalogAdmission, assertManualRole, capabilityLevel, parseCatalog, recordCataloguedPlanDecision, requireCataloguedPlanApproval,
} from './delivery/catalog';
import { policySnapshot, sealPlan } from './delivery/snapshots';
import { candidatePathAllowed } from './delivery/policy-scope';

test('agnostic frontend/backend catalogues require base and profile gates and separate role responsibilities', () => {
  for (const kind of ['frontend', 'backend'] as const) {
    const { bundle, catalog, roster } = fixture(kind);
    assert.equal(assertCatalogAdmission(bundle, catalog).plan.planDigest, bundle.plan.planDigest);
    assertManualRole(bundle, catalog, roster, { actorId: 'ACTOR-0', roleId: 'ROLE-IMPLEMENTER', action: 'prepare-candidate', path: 'src/app/item.ts' });
    assertManualRole(bundle, catalog, roster, { actorId: 'ACTOR-1', roleId: 'ROLE-QA', action: 'record-qa' });
    assertManualRole(bundle, catalog, roster, { actorId: 'ACTOR-2', roleId: 'ROLE-AUDITOR', action: 'record-audit' });
  }
});
test('policy and scope are deny-by-default with exact prefixes, sensitive surfaces and role scopes', () => {
  const { bundle, catalog, roster, spec, preimage, policy } = fixture('frontend');
  const scope = bundle.policy.scope;
  for (const path of ['src/private/x', 'src/config/x', 'src/app2/x', 'src/.env', 'src/../other', 'src-other/file', 'src/app/package.json', 'src/app/.github/workflows/ci.yml', 'src/app/file.test.ts']) {
    assert.throws(() => assertManualRole(bundle, catalog, roster, { actorId: 'ACTOR-0', roleId: 'ROLE-IMPLEMENTER', action: 'prepare-candidate', path }), /denied/);
  }
  assert.equal(candidatePathAllowed(scope, bundle.plan.scope, 'src/tests/case.ts'), true);
  assert.equal(candidatePathAllowed(scope, bundle.plan.scope, 'src/config/case.ts'), false);
  assert.throws(() => sealPlan(spec, policy, { ...preimage, scope: { ...preimage.scope, allowedPrefixes: ['other'] } }), /scope/);
  assert.throws(() => sealPlan(spec, policy, { ...preimage, scope: { ...preimage.scope, excludedPrefixes: [] } }), /denial/);
  assert.throws(() => assertManualRole(bundle, catalog, roster, { actorId: 'ACTOR-1', roleId: 'ROLE-QA', action: 'prepare-candidate', path: 'src/app/a.ts' }), /denied/);
});
test('unregistered recipe, downgrading a required gate or dropping a risk gate cannot be admitted', () => {
  const { spec, preimage, policy, catalog, bundle } = fixture('backend');
  const wrong = structuredClone(catalog);
  wrong.recipes[0].digest = '5'.repeat(64);
  assert.throws(() => assertCatalogAdmission(bundle, wrong), /mismatch/);
  const incomplete = structuredClone(policy);
  incomplete.gates = incomplete.gates.filter((g) => g.kind !== 'architecture');
  incomplete.mandatoryGateIds = incomplete.gates.map((g) => g.id);
  const candidate = sealPlan(spec, incomplete, { ...preimage, gates: structuredClone(incomplete.gates),
    policy: { ...preimage.policy, digest: policySnapshot(incomplete).digest } });
  assert.throws(() => assertCatalogAdmission(candidate, catalog), /mismatch/);
  const risk = { ...policy, risks: ['performance'] as const };
  const riskPlan = sealPlan(spec, risk, { ...preimage, policy: { ...preimage.policy, digest: policySnapshot(risk).digest } });
  assert.throws(() => assertCatalogAdmission(riskPlan, catalog), /mismatch/);
});
test('roles cannot claim new powers or self-validate regardless of names', () => {
  const { catalog, bundle, roster } = fixture('backend');
  const overprivileged = structuredClone(catalog);
  overprivileged.roles[0].actions.push('record-qa');
  assert.throws(() => parseCatalog(overprivileged), /Invalid trusted/);
  const combined = structuredClone(roster);
  combined[0].roleIds.push('ROLE-QA');
  assert.throws(() => assertManualRole(bundle, catalog, combined, { actorId: 'ACTOR-0', roleId: 'ROLE-QA', action: 'record-qa' }), /denied/);
  assert.throws(() => assertManualRole(bundle, catalog, roster, { actorId: 'ACTOR-0', roleId: 'ROLE-OPERATOR', action: 'record-local-decision' }), /denied/);
  const local = { actorId: 'ACTOR-3', roleId: 'ROLE-OPERATOR', id: 'APPROVAL-01', at: '2026-01-01T10:00:15.000Z', decision: 'approved' as const };
  const approval = recordCataloguedPlanDecision(bundle, catalog, roster, [], local);
  assert.equal(requireCataloguedPlanApproval(bundle, catalog, roster, [approval], '2026-01-01T10:00:30.000Z').decision, 'approved');
  assert.throws(() => recordCataloguedPlanDecision(bundle, catalog, roster, [], { ...local, actorId: 'ACTOR-0' }), /denied/);
  const newRoster = structuredClone(roster); newRoster[3].id = 'ACTOR-NEW';
  assert.throws(() => requireCataloguedPlanApproval(bundle, catalog, newRoster, [approval], '2026-01-01T10:00:30.000Z'), /denied/);
});
test('engine claims and identity mismatch never prove capability', () => {
  const { capabilities } = fixture('frontend');
  const input = parseDeliveryDocument('capabilities', {
    ...capabilities, configState: 'configured', engineVersion: '1.0.0', capabilities: [{
      id: 'manual-plan', declared: 'supported', probed: 'pass', enforced: 'verified',
      observedAt: '2026-01-01T10:00:00.000Z', proofRef: 'REF-PROOF',
    }],
  });
  assert.equal(capabilityLevel(input, 'execution'), 'unknown');
  assert.equal(capabilityLevel(input, 'manual-plan'), 'declared');
  const proof = { adapterId: input.adapterId, adapterVersion: input.adapterVersion, engineVersion: '1.0.0',
    capability: 'manual-plan' as const, proofRef: 'REF-PROOF', observedAt: '2026-01-01T10:00:00.000Z', demonstrated: 'enforced' as const };
  assert.equal(capabilityLevel(input, 'manual-plan', { ...proof, adapterVersion: '2.0.0' }), 'declared');
  assert.equal(capabilityLevel(input, 'manual-plan', { ...proof, demonstrated: 'probed' }), 'probed');
  assert.equal(capabilityLevel(input, 'manual-plan', proof), 'enforced');
});

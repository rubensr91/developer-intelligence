import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliveryFixture } from './delivery/fixtures';
import { parseDeliveryDocument, type GateDefinitionV1 } from './delivery/contracts';
import {
  actorRosterDigest, assertCatalogAdmission, assertManualRole, capabilityLevel, catalogDigest, parseCatalog, recordCataloguedPlanDecision, requireCataloguedPlanApproval, type DeliveryCatalogV1,
} from './delivery/catalog';
import { policySnapshot, sealPlan, specificationSnapshot, type PolicySnapshotV1 } from './delivery/snapshots';
import { candidatePathAllowed } from './delivery/policy-scope';

function fixture(profile: 'frontend' | 'backend') {
  const { spec, plan, capabilities } = deliveryFixture(profile);
  const gates = structuredClone(plan.gates);
  const kinds: GateDefinitionV1['kind'][] = ['integrity', 'security', 'privacy', 'review', 'build', 'lint', 'unit', 'contract'];
  if (profile === 'backend') kinds.push('integration', 'architecture');
  else kinds.push('typecheck', 'e2e', 'accessibility');
  for (const kind of kinds) {
    if (gates.some((g) => g.kind === kind)) continue;
    const letter = kind.toUpperCase();
    gates.push({
      ...structuredClone(plan.gates[0]), id: 'GT-' + letter, kind, global: true, criterionIds: [],
      recipe: { id: 'RECIPE-' + letter, revision: 1, digest: '3'.repeat(64) },
      oracle: { id: 'ORACLE-' + letter, revision: 1, digest: '4'.repeat(64) },
    });
  }
  const roleIds = ['ROLE-IMPLEMENTER', 'ROLE-QA', 'ROLE-AUDITOR', 'ROLE-OPERATOR'];
  const catalog: DeliveryCatalogV1 = {
    schemaVersion: 1, id: 'CATALOG-FIXTURE', revision: 1,
    roles: [
      { id: roleIds[0], kind: profile, actions: ['read-plan', 'prepare-candidate', 'report-receipt'], requiredCapabilities: [] },
      { id: roleIds[1], kind: 'qa', actions: ['read-plan', 'record-qa', 'inspect-candidate'], requiredCapabilities: [] },
      { id: roleIds[2], kind: 'auditor', actions: ['read-plan', 'record-audit', 'inspect-candidate'], requiredCapabilities: [] },
      { id: roleIds[3], kind: 'operator', actions: ['read-plan', 'record-local-decision'], requiredCapabilities: [] },
    ],
    profiles: [{ id: plan.profileId, kind: profile, technologies: profile === 'frontend' ? ['Vue', 'TypeScript'] : ['Elixir'],
      roleIds: [...roleIds], requiredRoleIds: [...roleIds], extraGateKinds: [] }],
    recipes: gates.map((g) => ({ ...g.recipe, gateKind: g.kind })),
    oracles: gates.map((g) => ({ ...g.oracle })),
  };
  const roster = roleIds.map((id, i) => ({ id: 'ACTOR-' + i, roleIds: [id] }));
  const policy: PolicySnapshotV1 = {
    schemaVersion: 1, id: plan.policy.id, revision: 1, mode: 'manual', projectId: plan.projectId,
    scope: { allowedPrefixes: ['src'], excludedPrefixes: ['src/private'], sensitivePrefixes: ['src/tests', 'src/config'],
      approvedSensitivePrefixes: ['src/tests'] },
    risks: [], catalogDigest: catalogDigest(catalog), actorRosterDigest: actorRosterDigest(roster),
    allowedProfileIds: [plan.profileId], allowedRoleIds: [...roleIds],
    roleScopes: roleIds.map((id) => ({ roleId: id, readPrefixes: ['src'], writePrefixes: id === 'ROLE-IMPLEMENTER' ? ['src/app', 'src/tests'] : [] })),
    gates: structuredClone(gates), mandatoryGateIds: gates.map((g) => g.id), budget: { ...plan.budget },
  };
  const { planDigest: unused, ...preimage } = structuredClone(plan);
  void unused;
  preimage.roleIds = [...roleIds]; preimage.gates = structuredClone(gates);
  preimage.policy = { id: policy.id, revision: 1, digest: policySnapshot(policy).digest };
  preimage.specDigest = specificationSnapshot(spec).digest;
  const bundle = sealPlan(spec, policy, preimage);
  return { spec, preimage, policy, catalog, bundle, roster, capabilities };
}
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

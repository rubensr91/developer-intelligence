import { deliveryFixture } from './fixtures';
import { type GateDefinitionV1 } from './contracts';
import { actorRosterDigest, catalogDigest, type DeliveryCatalogV1 } from './catalog';
import { policySnapshot, sealPlan, specificationSnapshot, type PolicySnapshotV1 } from './snapshots';

export function catalogFixture(profile: 'frontend' | 'backend') {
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
  const roleIds = ['ROLE-IMPLEMENTER', 'ROLE-QA', 'ROLE-AUDITOR', 'ROLE-OPERATOR', 'ROLE-SUPERVISOR'];
  const catalog: DeliveryCatalogV1 = {
    schemaVersion: 1, id: 'CATALOG-FIXTURE', revision: 1,
    roles: [
      { id: roleIds[0], kind: profile, actions: ['read-plan', 'prepare-candidate', 'report-receipt'], requiredCapabilities: [] },
      { id: roleIds[1], kind: 'qa', actions: ['read-plan', 'record-qa', 'inspect-candidate'], requiredCapabilities: [] },
      { id: roleIds[2], kind: 'auditor', actions: ['read-plan', 'record-audit', 'inspect-candidate'], requiredCapabilities: [] },
      { id: roleIds[3], kind: 'operator', actions: ['read-plan', 'record-local-decision'], requiredCapabilities: [] },
      { id: roleIds[4], kind: 'supervisor', actions: ['read-plan', 'inspect-candidate', 'record-stop'], requiredCapabilities: [] },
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

import { z } from 'zod';
import { parseDeliveryDocument, sha256, type EngineCapabilitiesV1, type GateDefinitionV1 } from './contracts';
import {
  canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest, verifyPlanBundle, recordLocalPlanDecision, requireLocalPlanApproval,
  type VerifiedPlanBundleV1,
} from './snapshots';
import { candidatePathAllowed, withinPrefix, type DeliveryRisk } from './policy-scope';

const safeId = (prefix: string) => z.string().regex(new RegExp('^' + prefix + '-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const revision = z.number().int().min(1).max(1_000_000);
const ids = <T extends z.ZodType<string>>(item: T, min = 0) => z.array(item).min(min).max(256)
  .refine((v) => new Set(v).size === v.length);
const rows = <T extends z.ZodType<{ id: string }>>(item: T) => z.array(item).min(1).max(256)
  .refine((v) => new Set(v.map((r) => r.id)).size === v.length);
const gateKinds = ['integrity', 'build', 'lint', 'typecheck', 'unit', 'integration', 'e2e', 'contract',
  'security', 'architecture', 'accessibility', 'visual', 'performance', 'privacy', 'review'] as const;
type GateKind = typeof gateKinds[number];
export const roleKinds = ['coordinator', 'frontend', 'backend', 'full-stack', 'mobile', 'data', 'platform', 'devops',
  'design', 'qa', 'auditor', 'supervisor', 'operator'] as const;
type RoleKind = typeof roleKinds[number];
const actionIds = ['read-plan', 'propose-plan', 'propose-design', 'prepare-candidate', 'report-receipt',
  'inspect-candidate', 'record-qa', 'record-audit', 'record-stop', 'record-local-decision'] as const;
export type ManualAction = typeof actionIds[number];
const implementation: readonly ManualAction[] = ['read-plan', 'prepare-candidate', 'report-receipt'];
// Maximum logical responsibility. Even a trusted catalogue cannot make the
// candidate writer a QA/auditor or make an ordinary role an operator.
const actionCeiling: Record<RoleKind, readonly ManualAction[]> = {
  coordinator: ['read-plan', 'propose-plan'],
  frontend: implementation, backend: implementation, 'full-stack': implementation,
  mobile: implementation, data: implementation, platform: implementation, devops: implementation,
  design: ['read-plan', 'propose-design'],
  qa: ['read-plan', 'inspect-candidate', 'record-qa'],
  auditor: ['read-plan', 'inspect-candidate', 'record-audit'],
  supervisor: ['read-plan', 'inspect-candidate', 'record-stop'],
  operator: ['read-plan', 'inspect-candidate', 'record-local-decision'],
};
const profileKinds = ['frontend', 'backend', 'full-stack', 'mobile', 'data', 'platform', 'devops', 'documentation'] as const;
type ProfileKind = typeof profileKinds[number];
const baseGates: readonly GateKind[] = ['integrity', 'security', 'privacy', 'review'];
const executableGates: readonly GateKind[] = ['build', 'lint', 'unit'];
const perProfile: Record<ProfileKind, readonly GateKind[]> = {
  frontend: ['typecheck', 'e2e', 'accessibility', 'contract'],
  backend: ['integration', 'contract', 'architecture'],
  'full-stack': ['typecheck', 'e2e', 'accessibility', 'integration', 'contract', 'architecture'],
  mobile: ['e2e', 'accessibility'], data: ['integration', 'contract'], platform: ['integration', 'architecture'],
  devops: ['integration', 'architecture'], documentation: [],
};
const riskGates: Record<DeliveryRisk, readonly GateKind[]> = {
  ui: ['e2e', 'accessibility'], 'public-contract': ['contract', 'integration'],
  persistence: ['integration', 'contract', 'architecture'], security: ['security', 'architecture'],
  privacy: ['privacy', 'security'], dependencies: ['security', 'architecture'], performance: ['performance'],
  infrastructure: ['integration', 'architecture', 'security'], visual: ['visual', 'accessibility'], 'documentation-only': [],
};
const capabilityKinds = ['manual-plan', 'execution', 'isolation', 'evidence', 'telemetry', 'cancellation',
  'concurrency', 'budget-enforcement'] as const;
type CapabilityKind = typeof capabilityKinds[number];
const roleSchema = z.strictObject({
  id: safeId('ROLE'), kind: z.enum(roleKinds), actions: ids(z.enum(actionIds), 1),
  requiredCapabilities: ids(z.enum(capabilityKinds)),
}).refine((r) => r.actions.every((a) => actionCeiling[r.kind].includes(a)), 'Role exceeds responsibility');
const profileSchema = z.strictObject({
  id: safeId('PROFILE'), kind: z.enum(profileKinds),
  // Short stack labels only, not executable paths or commands.
  technologies: ids(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/)),
  roleIds: ids(safeId('ROLE'), 1), requiredRoleIds: ids(safeId('ROLE'), 1),
  extraGateKinds: ids(z.enum(gateKinds)),
});
const recipeSchema = z.strictObject({
  id: safeId('RECIPE'), revision, digest: sha256, gateKind: z.enum(gateKinds),
  // Metadata only; a trusted registry will have to resolve a recipe by ID
  // and digest. No commands, URLs or dynamic dispatch from this object.
});
const oracleSchema = z.strictObject({ id: safeId('ORACLE'), revision, digest: sha256 });
export const DeliveryCatalogV1Schema = z.strictObject({
  schemaVersion: z.literal(1), id: safeId('CATALOG'), revision,
  roles: rows(roleSchema), profiles: rows(profileSchema), recipes: rows(recipeSchema), oracles: rows(oracleSchema),
}).superRefine((c, ctx) => {
  const roleMap = new Map(c.roles.map((r) => [r.id, r]));
  const matches = (kind: ProfileKind, required: Array<z.infer<typeof roleSchema> | undefined>): boolean => {
    const writers = required.filter((r) => r?.actions.includes('prepare-candidate')).map((r) => r!.kind);
    if (kind === 'documentation') return writers.length > 0;
    if (kind === 'full-stack') return writers.includes('full-stack') || (writers.includes('frontend') && writers.includes('backend'));
    if (kind === 'frontend' || kind === 'backend') return writers.includes(kind) || writers.includes('full-stack');
    if (kind === 'platform' || kind === 'devops') return writers.includes('platform') || writers.includes('devops');
    return writers.includes(kind);
  };
  for (const p of c.profiles) {
    const roles = p.roleIds.map((id) => roleMap.get(id));
    const required = p.requiredRoleIds.map((id) => roleMap.get(id));
    if (roles.some((r) => !r) || p.requiredRoleIds.some((id) => !p.roleIds.includes(id)) ||
        !required.some((r) => r?.kind === 'qa') || !required.some((r) => r?.kind === 'auditor') ||
        !required.some((r) => r?.kind === 'operator') || !required.some((r) => r?.kind === 'supervisor') ||
        !matches(p.kind, required))
      ctx.addIssue({ code: 'custom', message: 'Profile needs valid distinct responsibilities' });
  }
});
export type DeliveryCatalogV1 = z.infer<typeof DeliveryCatalogV1Schema>;
export function parseCatalog(input: unknown): DeliveryCatalogV1 {
  const safe = decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input), 'utf8'));
  const r = DeliveryCatalogV1Schema.safeParse(safe);
  if (!r.success) throw new Error('Invalid trusted delivery catalogue');
  return r.data;
}
export function catalogDigest(input: unknown): string {
  // A catalogue is a separate policy input object; use the policy domain
  // over a typed envelope so its digest cannot equal a bare policy digest.
  return deliveryDigest('policy', { catalog: parseCatalog(input) });
}
function requiredGateKinds(profile: z.infer<typeof profileSchema>, selectedRisks: readonly DeliveryRisk[]): Set<GateKind> {
  const result = new Set<GateKind>([...baseGates, ...profile.extraGateKinds, ...perProfile[profile.kind]]);
  if (profile.kind !== 'documentation') for (const g of executableGates) result.add(g);
  if (profile.kind !== 'documentation' && selectedRisks.includes('documentation-only'))
    throw new Error('Documentation-only risk contradicts executable profile');
  if (profile.kind === 'documentation' && !selectedRisks.includes('documentation-only'))
    throw new Error('Documentation-only profile requires explicit approval');
  for (const risk of selectedRisks) for (const g of riskGates[risk]) result.add(g);
  return result;
}
function registeredGate(catalog: DeliveryCatalogV1, gate: GateDefinitionV1): boolean {
  const recipe = catalog.recipes.find((r) => r.id === gate.recipe.id);
  const oracle = catalog.oracles.find((o) => o.id === gate.oracle.id);
  return !!recipe && recipe.revision === gate.recipe.revision && recipe.digest === gate.recipe.digest && recipe.gateKind === gate.kind
    && !!oracle && oracle.revision === gate.oracle.revision && oracle.digest === gate.oracle.digest
    && (!gate.verification || gate.verification.inventoryDigest === deliveryDigest('evidence', { slots: gate.verification.slots }));
}
export function assertCatalogAdmission(input: VerifiedPlanBundleV1, trustedCatalog: unknown): VerifiedPlanBundleV1 {
  const bundle = verifyPlanBundle(input.specification, input.policy, input.plan);
  const catalog = parseCatalog(trustedCatalog);
  const fail = (): never => { throw new Error('Delivery catalogue or profile policy mismatch'); };
  if (catalogDigest(catalog) !== bundle.policy.catalogDigest) fail();
  const profile = catalog.profiles.find((p) => p.id === bundle.plan.profileId);
  if (!profile) return fail();
  if (bundle.plan.roleIds.some((r) => !profile.roleIds.includes(r)) ||
      profile.requiredRoleIds.some((r) => !bundle.plan.roleIds.includes(r))) fail();
  if (bundle.policy.allowedProfileIds.some((p) => !catalog.profiles.some((x) => x.id === p)) ||
      bundle.policy.allowedRoleIds.some((r) => !catalog.roles.some((x) => x.id === r))) fail();
  if (bundle.policy.gates.some((g) => !registeredGate(catalog, g))) fail();
  if (bundle.policy.roleScopes.some((s) => s.writePrefixes.length > 0 &&
      !catalog.roles.find((r) => r.id === s.roleId)?.actions.includes('prepare-candidate'))) fail();
  const required = requiredGateKinds(profile, bundle.policy.risks);
  const actual = new Set(bundle.plan.gates.filter((g) => g.priority === 'required' && g.independentRequired &&
    bundle.policy.mandatoryGateIds.includes(g.id)).map((g) => g.kind));
  if ([...required].some((g) => !actual.has(g))) fail();
  return bundle;
}

// These are observations derived by a future trusted local supervisor, not
// claims imported with EngineCapabilitiesV1. The caller must prove origin.
export type LocalCapabilityProof = {
  adapterId: string; adapterVersion: string; engineVersion: string; capability: CapabilityKind;
  proofRef: string; observedAt: string; demonstrated: 'probed' | 'enforced';
};
export function capabilityLevel(
  engine: EngineCapabilitiesV1, capability: CapabilityKind, trustedProof?: LocalCapabilityProof,
): 'unsupported' | 'unknown' | 'declared' | 'probed' | 'enforced' {
  try { engine = parseDeliveryDocument('capabilities', engine); } catch { return 'unknown'; }
  const claim = engine.capabilities.find((c) => c.id === capability);
  if (!claim || claim.declared === 'unknown') return 'unknown';
  if (claim.declared === 'unsupported') return 'unsupported';
  if (!trustedProof || !engine.engineVersion || engine.configState !== 'configured' ||
      trustedProof.adapterId !== engine.adapterId || trustedProof.adapterVersion !== engine.adapterVersion ||
      trustedProof.engineVersion !== engine.engineVersion || trustedProof.capability !== capability ||
      trustedProof.proofRef !== claim.proofRef || trustedProof.observedAt !== claim.observedAt ||
      claim.probed !== 'pass') return 'declared';
  if (trustedProof.demonstrated !== 'enforced' && trustedProof.demonstrated !== 'probed') return 'declared';
  if (trustedProof.demonstrated === 'enforced' && claim.enforced === 'verified') return 'enforced';
  return 'probed';
}

// Actor list comes from trusted operator configuration, NOT a receipt. A/B
// records logical responsibility only; no capability grants a shell, network,
// deploy, merge or model execution permission.
const rosterSchema = rows(z.strictObject({ id: safeId('ACTOR'), roleIds: ids(safeId('ROLE'), 1) }));
export type ManualActor = z.infer<typeof rosterSchema>[number];
export function actorRosterDigest(input: unknown): string {
  const roster = rosterSchema.safeParse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input), 'utf8')));
  if (!roster.success) throw new Error('Invalid trusted actor roster');
  return deliveryDigest('policy', { roster: roster.data });
}
export function assertManualRole(
  input: VerifiedPlanBundleV1, trustedCatalog: unknown, trustedRoster: unknown,
  request: { actorId: string; roleId: string; action: ManualAction; path?: string },
  capabilityContext?: { engine: EngineCapabilitiesV1; trustedProofs: LocalCapabilityProof[] },
): void {
  const bundle = assertCatalogAdmission(input, trustedCatalog);
  const catalog = parseCatalog(trustedCatalog);
  const roster = rosterSchema.safeParse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(trustedRoster), 'utf8')));
  const fail = (): never => { throw new Error('Manual role or scope denied'); };
  if (!roster.success || actorRosterDigest(roster.data) !== bundle.policy.actorRosterDigest) return fail();
  const actor = roster.data.find((r) => r.id === request.actorId);
  const role = catalog.roles.find((r) => r.id === request.roleId);
  if (!actor || !role || !actor.roleIds.includes(role.id) || !bundle.plan.roleIds.includes(role.id) ||
      !role.actions.includes(request.action)) return fail();
  for (const capability of role.requiredCapabilities) {
    if (!capabilityContext || capability === 'execution' ||
        !['probed', 'enforced'].includes(capabilityLevel(capabilityContext.engine, capability,
          capabilityContext.trustedProofs.find((p) => p.capability === capability)))) fail();
  }
  for (const member of roster.data) {
    if (member.roleIds.some((id) => !bundle.plan.roleIds.includes(id))) fail();
    const actions = catalog.roles.filter((r) => member.roleIds.includes(r.id)).flatMap((r) => r.actions);
    if (actions.includes('prepare-candidate') && actions.some((a) => a === 'record-qa' || a === 'record-audit' || a === 'record-stop' || a === 'record-local-decision')) fail();
    if (actions.includes('record-qa') && actions.includes('record-audit')) fail();
    if (actions.includes('record-local-decision') && actions.some((a) => ['propose-plan', 'propose-design', 'prepare-candidate', 'record-qa', 'record-audit', 'record-stop'].includes(a))) fail();
  }
  if (bundle.plan.roleIds.some((id) => !roster.data.some((r) => r.roleIds.includes(id)))) fail();
  if (request.path !== undefined) {
    const scope = bundle.policy.roleScopes.find((r) => r.roleId === request.roleId);
    const prefixes = request.action === 'prepare-candidate' ? scope?.writePrefixes : scope?.readPrefixes;
    if (request.action === 'prepare-candidate' && bundle.policy.risks.includes('documentation-only') && !request.path.endsWith('.md')) fail();
    if (!prefixes?.some((p) => withinPrefix(request.path!, p)) ||
      !candidatePathAllowed(bundle.policy.scope, bundle.plan.scope, request.path)) fail();
  }
  if (request.action === 'prepare-candidate' && request.path === undefined) fail();
}

// High-level operator entry point; dispatch remains unimplemented. Use these
// wrappers (not the low-level record reducer) for catalogue-admitted plans.
export function recordCataloguedPlanDecision(
  bundle: VerifiedPlanBundleV1, trustedCatalog: unknown, trustedRoster: unknown,
  history: readonly unknown[],
  local: Parameters<typeof recordLocalPlanDecision>[2] & { roleId: string },
) {
  assertManualRole(bundle, trustedCatalog, trustedRoster, {
    actorId: local.actorId, roleId: local.roleId, action: 'record-local-decision',
  });
  return recordLocalPlanDecision(bundle, history, local);
}
export function requireCataloguedPlanApproval(
  bundle: VerifiedPlanBundleV1, trustedCatalog: unknown, trustedRoster: unknown,
  protectedHistory: readonly unknown[], at: string,
) {
  assertCatalogAdmission(bundle, trustedCatalog);
  if (actorRosterDigest(trustedRoster) !== bundle.policy.actorRosterDigest) throw new Error('Manual role or scope denied');
  const approval = requireLocalPlanApproval(bundle, protectedHistory, at);
  const roster = rosterSchema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(trustedRoster), 'utf8')));
  const catalog = parseCatalog(trustedCatalog);
  const operator = roster.find((a) => a.id === approval.actorId)?.roleIds.find((id) =>
    catalog.roles.some((r) => r.id === id && r.actions.includes('record-local-decision')));
  if (!operator) throw new Error('Manual role or scope denied');
  assertManualRole(bundle, trustedCatalog, trustedRoster, { actorId: approval.actorId, roleId: operator, action: 'record-local-decision' });
  return approval;
}

export function assertTrustedActorAction(
  bundle: VerifiedPlanBundleV1, trustedCatalog: unknown, trustedRoster: unknown,
  actorId: string, action: ManualAction,
): void {
  const roster = rosterSchema.safeParse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(trustedRoster), 'utf8')));
  if (!roster.success || actorRosterDigest(roster.data) !== bundle.policy.actorRosterDigest)
    throw new Error('Manual role or scope denied');
  const catalogue = parseCatalog(trustedCatalog);
  const role = roster.data.find((r) => r.id === actorId)?.roleIds.find((id) =>
    catalogue.roles.some((r) => r.id === id && r.actions.includes(action)));
  if (!role) throw new Error('Manual role or scope denied');
  assertManualRole(bundle, trustedCatalog, trustedRoster, { actorId, roleId: role, action });
}

// Selection only: a roster actor must have an implementation role with a
// nonempty write scope intersecting the plan, but no actual write is granted.
export function assertTrustedImplementer(
  bundle: VerifiedPlanBundleV1, trustedCatalog: unknown, trustedRoster: unknown, actorId: string,
): void {
  const roster = rosterSchema.safeParse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(trustedRoster), 'utf8')));
  if (!roster.success || actorRosterDigest(roster.data) !== bundle.policy.actorRosterDigest)
    throw new Error('Manual role or scope denied');
  const catalogue = parseCatalog(trustedCatalog);
  const role = roster.data.find((r) => r.id === actorId)?.roleIds.find((id) =>
    catalogue.roles.some((r) => r.id === id && r.actions.includes('prepare-candidate') && r.actions.includes('report-receipt')) &&
    bundle.policy.roleScopes.some((s) => s.roleId === id && s.writePrefixes.some((p) =>
      bundle.plan.scope.allowedPrefixes.some((allowed) => withinPrefix(p, allowed) || withinPrefix(allowed, p)))));
  if (!role) throw new Error('Manual role or scope denied');
  assertManualRole(bundle, trustedCatalog, trustedRoster, { actorId, roleId: role, action: 'report-receipt' });
}

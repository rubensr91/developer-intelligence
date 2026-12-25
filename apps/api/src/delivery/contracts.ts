import { z } from 'zod';

// Pure v1 wire contracts. Validation establishes shape and internal references,
// not authority, digest authenticity, a verified Git revision or a passed gate.
export const DELIVERY_MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 256;
const MAX_TEXT = 512;
const version = z.literal(1);
const revision = z.number().int().min(1).max(1_000_000);
const count = z.number().int().min(0).max(1_000_000_000);
const safeAmount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveAmount = safeAmount.min(1);
export const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

function safeText(value: string): boolean {
  for (const char of value) {
    const cp = char.codePointAt(0)!;
    if (cp < 32 || (cp >= 127 && cp <= 159) || (cp >= 0xd800 && cp <= 0xdfff)
      || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) return false;
  }
  return value.trim().length > 0;
}
const note = z.string().min(1).max(MAX_TEXT).refine(safeText);
const opaque = (prefix: string) => z.string().regex(new RegExp(`^${prefix}-[A-Z0-9][A-Z0-9_-]{0,62}$`));
const taskId = opaque('TASK');
const projectId = opaque('PROJECT');
const runId = opaque('RUN');
const reqId = opaque('REQ');
const acId = opaque('AC');
const ctId = opaque('CT');
const gtId = opaque('GT');
const evidenceId = opaque('EV');
const actorId = opaque('ACTOR');
const profileId = opaque('PROFILE');
const roleId = opaque('ROLE');
const deliverableId = opaque('DEL');
const refId = opaque('REF');
const slotId = opaque('SLOT');
const caseId = opaque('CASE');
const verificationId = opaque('VER');
const adapterId = opaque('ADAPTER');
const toolVersion = z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => {
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value;
  });
const priority = z.enum(['required', 'advisory']);
const lifecycle = z.enum(['active', 'retired']);
const outcome = z.enum(['pass', 'fail', 'not-run', 'unknown', 'blocked']);
const list = <T extends z.ZodType>(item: T, min = 0) => z.array(item).min(min).max(MAX_ENTRIES);
const uniqueRefs = <T extends z.ZodType<string>>(item: T, min = 0) =>
  list(item, min).refine((xs) => new Set(xs).size === xs.length, 'Duplicate reference');
const uniqueRows = <T extends z.ZodType<{ id: string }>>(item: T, min = 0) =>
  list(item, min).refine((xs) => new Set(xs.map((x) => x.id)).size === xs.length, 'Duplicate ID');
const object = z.strictObject;
export const GitRevisionV1Schema = z.discriminatedUnion('algorithm', [
  object({ algorithm: z.literal('sha1'), hash: z.string().regex(/^[0-9a-f]{40}$/).refine((s) => /[1-9a-f]/.test(s)) }),
  object({ algorithm: z.literal('sha256'), hash: sha256.refine((s) => /[1-9a-f]/.test(s)) }),
]);
const gitRevision = GitRevisionV1Schema;
export const RelativePrefixV1Schema = z.string().min(1).max(240).refine((path) =>
  path.split('/').every((part) => /^[A-Za-z0-9_.-]+(?: +[A-Za-z0-9_.-]+)*$/.test(part)
    && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
'Expected a literal relative prefix; internal spaces allowed, no globs, traversal or Git internals');
const relativePrefix = RelativePrefixV1Schema;

export const RequirementV1Schema = object({
  id: reqId, kind: z.enum(['functional', 'contract', 'security', 'privacy', 'accessibility',
    'performance', 'maintenance', 'operation']), statement: note, rationale: note, priority, state: lifecycle,
});
export const CriterionV1Schema = object({
  id: acId, requirementIds: uniqueRefs(reqId, 1), priority, state: lifecycle,
  context: note, stimulus: note, expected: note, boundary: note,
  contractIds: uniqueRefs(ctId), gateIds: uniqueRefs(gtId),
  method: z.enum(['automated', 'manual', 'measurement']), oracleId: opaque('ORACLE'),
  measure: object({ unit: z.enum(['ms', 'bytes', 'count', 'basis-points']), comparison: z.enum(['lte', 'gte', 'eq']),
    threshold: safeAmount, tolerance: safeAmount }).nullable(),
}).refine((c) => c.state !== 'active' || c.priority !== 'required' || c.gateIds.length > 0,
  'Required criterion needs verification gates')
  .refine((c) => c.method !== 'measurement' || c.measure !== null, 'Measurement needs a declared threshold');
export const ContractRefV1Schema = object({
  id: ctId, kind: z.enum(['http', 'event', 'schema', 'data', 'ux', 'security', 'other']),
  revision, contentDigest: sha256, localRef: refId, constraints: list(note),
});
export const GateDefinitionV1Schema = object({
  id: gtId, kind: z.enum(['build', 'lint', 'typecheck', 'unit', 'integration', 'e2e', 'contract',
    'security', 'architecture', 'accessibility', 'visual', 'performance', 'privacy', 'review', 'integrity']),
  priority, global: z.boolean(), criterionIds: uniqueRefs(acId),
  independentRequired: z.boolean(),
  recipe: object({ id: opaque('RECIPE'), revision, digest: sha256 }),
  oracle: object({ id: opaque('ORACLE'), revision, digest: sha256 }),
  slotIds: uniqueRefs(slotId, 1), expected: note, limitMs: positiveAmount,
  // Optional for phase-A drafts already sealed before B1. Without this pinned
  // inventory a gate can never count as independently passed.
  verification: object({
    environmentDigest: sha256, fixtureDigest: sha256, inventoryDigest: sha256,
    slots: uniqueRows(object({ id: slotId, criterionIds: uniqueRefs(acId), caseIds: uniqueRefs(caseId, 1) }), 1),
  }).optional(),
}).superRefine((g, ctx) => {
  if (!g.global && !g.criterionIds.length) ctx.addIssue({ code: 'custom', message: 'Gate needs criteria or global scope' });
  if (g.verification) {
    const slots = g.verification.slots;
    if (g.slotIds.length !== slots.length || slots.some((s, i) => s.id !== g.slotIds[i]) ||
      slots.some((s) => s.criterionIds.some((id) => !g.criterionIds.includes(id))) ||
      g.criterionIds.some((id) => !slots.some((s) => s.criterionIds.includes(id))))
      ctx.addIssue({ code: 'custom', message: 'Verification inventory does not cover gate slots and criteria' });
  }
  if (g.priority === 'required' && !g.independentRequired) ctx.addIssue({ code: 'custom', message: 'Required gate needs independent evidence' });
});
export const SpecificationV1Schema = object({
  schemaVersion: version, taskId, projectId, specVersion: revision,
  previousSpecDigest: sha256.nullable(), objective: note,
  requirements: uniqueRows(RequirementV1Schema, 1), criteria: uniqueRows(CriterionV1Schema, 1),
  contracts: uniqueRows(ContractRefV1Schema),
  assumptions: list(object({ statement: note, confirmed: z.boolean() })),
  openQuestions: list(object({ question: note, blocking: z.boolean() })),
  deliverables: uniqueRows(object({ id: deliverableId, description: note }), 1),
  exclusions: list(note),
}).superRefine((spec, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  if ((spec.specVersion === 1) !== (spec.previousSpecDigest === null)) fail('Invalid previous specification digest');
  const requirements = new Map(spec.requirements.map((r) => [r.id, r]));
  const contracts = new Set(spec.contracts.map((c) => c.id));
  const coverage = new Map<string, { active: number; required: number }>();
  for (const criterion of spec.criteria) {
    for (const id of criterion.contractIds) if (!contracts.has(id)) fail('Unknown contract reference');
    for (const id of criterion.requirementIds) {
      const r = requirements.get(id);
      if (!r || (criterion.state === 'active' && r.state !== 'active')) fail('Unknown or retired requirement reference');
      if (criterion.state === 'active') {
        const c = coverage.get(id) ?? { active: 0, required: 0 };
        c.active++;
        if (criterion.priority === 'required') c.required++;
        coverage.set(id, c);
      }
    }
  }
  for (const r of spec.requirements.filter((r) => r.state === 'active')) {
    if (!coverage.get(r.id)?.active || (r.priority === 'required' && !coverage.get(r.id)?.required))
      fail('Active requirement lacks applicable criteria');
  }
  if (!spec.requirements.some((r) => r.state === 'active')) fail('At least one active requirement required');
});
export const BudgetLimitsV1Schema = object({
  maxAttempts: z.number().int().min(1).max(100),
  maxVerificationsPerCandidate: z.number().int().min(1).max(100),
  maxInfrastructureRepeats: z.number().int().min(0).max(100),
  maxTaskWallMs: positiveAmount, maxAttemptWallMs: positiveAmount, expiresAt: utc,
  maxTokens: safeAmount.nullable(), maxRequests: safeAmount.nullable(),
  maxCostMicroUsd: safeAmount.nullable(), maxActiveSlots: z.literal(1),
  maxDepth: count, maxFanOut: count,
}).refine((b) => b.maxAttemptWallMs <= b.maxTaskWallMs, 'Attempt deadline exceeds task limit');
const planScope = object({
  allowedPrefixes: uniqueRefs(relativePrefix), excludedPrefixes: uniqueRefs(relativePrefix),
  deliverableIds: uniqueRefs(deliverableId, 1), preserve: list(note),
});
const policyRef = object({ id: opaque('POLICY'), revision, digest: sha256 });
export const TaskPlanV1Schema = object({
  schemaVersion: version, taskId, projectId, specVersion: revision, specDigest: sha256,
  policy: policyRef, base: gitRevision, mode: z.literal('manual'),
  scope: planScope, profileId, roleIds: uniqueRefs(roleId, 1),
  gates: uniqueRows(GateDefinitionV1Schema, 1), budget: BudgetLimitsV1Schema,
  planDigest: sha256,
});
export const EngineCapabilitiesV1Schema = object({
  schemaVersion: version, adapterId, adapterVersion: toolVersion, engineVersion: toolVersion.nullable(),
  configState: z.enum(['unconfigured', 'configured', 'unknown']),
  capabilities: uniqueRows(object({
    id: z.enum(['manual-plan', 'execution', 'isolation', 'evidence', 'telemetry', 'cancellation', 'concurrency', 'budget-enforcement']),
    declared: z.enum(['supported', 'unsupported', 'unknown']),
    probed: z.enum(['pass', 'fail', 'not-run', 'unknown']),
    enforced: z.enum(['verified', 'not-verified', 'unknown']),
    observedAt: utc.nullable(),
    proofRef: refId.nullable(),
  }).superRefine((c, ctx) => {
    if ((c.probed === 'pass' || c.probed === 'fail' || c.enforced === 'verified') &&
      (!c.observedAt || !c.proofRef)) ctx.addIssue({ code: 'custom', message: 'Observation requires proof reference and timestamp' });
    if (c.enforced === 'verified' && (c.probed !== 'pass' || c.declared !== 'supported'))
      ctx.addIssue({ code: 'custom', message: 'Enforcement claim lacks successful probe' });
  })),
  limitations: list(note),
});
// Versioned identities only; a receipt or capability claim is always reported,
// and cannot import approval/verified authority.
const correlation = {
  schemaVersion: version, taskId, projectId, runId, attempt: revision,
  specDigest: sha256, planDigest: sha256, policyDigest: sha256, base: gitRevision,
};
export const RunReceiptV1Schema = object({
  ...correlation, adapterId, adapterVersion: toolVersion, profileId, candidate: gitRevision.nullable(),
  startedAt: utc, finishedAt: utc.nullable(),
  status: z.enum(['completed', 'failed', 'blocked', 'cancelled', 'unknown']),
  evidenceIds: uniqueRefs(evidenceId), metricsRefs: uniqueRefs(refId),
}).superRefine((r, ctx) => {
  if (r.finishedAt !== null && r.finishedAt < r.startedAt) ctx.addIssue({ code: 'custom', message: 'Receipt time reversed' });
  if (r.status !== 'unknown' && r.finishedAt === null) ctx.addIssue({ code: 'custom', message: 'Terminal receipt requires end time' });
  if (r.status === 'completed' && !r.candidate) ctx.addIssue({ code: 'custom', message: 'Completed receipt needs candidate' });
  if (r.candidate && r.candidate.algorithm !== r.base.algorithm) ctx.addIssue({ code: 'custom', message: 'Git algorithm mismatch' });
});
const coverage = object({
  expected: count.nullable(), selected: count.nullable(), executed: count.nullable(),
  passed: count.nullable(), failed: count.nullable(), skipped: count.nullable(), unknown: count.nullable(),
}).superRefine((c, ctx) => {
  const exceeds = (a: number | null, b: number | null) => a !== null && b !== null && a > b;
  if (exceeds(c.selected, c.expected) || exceeds(c.executed, c.selected)
      || exceeds(c.passed, c.executed) || exceeds(c.failed, c.executed)
      || exceeds(c.skipped, c.selected)) ctx.addIssue({ code: 'custom', message: 'Inconsistent evidence counts' });
  if (c.executed !== null && c.passed !== null && c.failed !== null && c.passed + c.failed > c.executed)
    ctx.addIssue({ code: 'custom', message: 'Inconsistent evidence outcomes' });
});
export const EvidenceRefV1Schema = object({
  ...correlation, id: evidenceId, verificationId, gateId: gtId, slotId,
  criterionIds: uniqueRefs(acId), candidate: gitRevision, manifestDigest: sha256,
  recipeDigest: sha256, oracleDigest: sha256, environmentDigest: sha256,
  fixtureDigest: sha256, inventoryDigest: sha256,
  claimedActorId: actorId, claimedRoleId: roleId,
  startedAt: utc, finishedAt: utc.nullable(), durationMs: safeAmount.nullable(),
  outcome, reason: z.enum(['completed', 'assertion-failed', 'policy-violation', 'skipped', 'missing-results',
    'timeout', 'cancelled', 'infrastructure-error', 'evidence-mismatch', 'unsupported',
    'cleanup-error', 'conflicting-results', 'unverified-origin']),
  artifactDigest: sha256.nullable(), localRef: refId.nullable(), counts: coverage,
  caseResults: uniqueRows(object({ id: caseId, outcome })).optional(),
}).superRefine((e, ctx) => {
  if (e.finishedAt !== null && e.finishedAt < e.startedAt) ctx.addIssue({ code: 'custom', message: 'Evidence time reversed' });
  if (e.candidate.algorithm !== e.base.algorithm) ctx.addIssue({ code: 'custom', message: 'Git algorithm mismatch' });
  if (e.outcome === 'pass' && (e.reason !== 'completed' || !e.finishedAt || !e.artifactDigest || (e.counts.failed ?? 0) > 0))
    ctx.addIssue({ code: 'custom', message: 'Inconsistent reported pass' });
});
export const schemas = {
  specification: SpecificationV1Schema, plan: TaskPlanV1Schema,
  capabilities: EngineCapabilitiesV1Schema, receipt: RunReceiptV1Schema, evidence: EvidenceRefV1Schema,
} as const;
export type SpecificationV1 = z.infer<typeof SpecificationV1Schema>;
export type RequirementV1 = z.infer<typeof RequirementV1Schema>;
export type CriterionV1 = z.infer<typeof CriterionV1Schema>;
export type ContractRefV1 = z.infer<typeof ContractRefV1Schema>;
export type GateDefinitionV1 = z.infer<typeof GateDefinitionV1Schema>;
export type TaskPlanV1 = z.infer<typeof TaskPlanV1Schema>;
export type EngineCapabilitiesV1 = z.infer<typeof EngineCapabilitiesV1Schema>;
export type RunReceiptV1 = z.infer<typeof RunReceiptV1Schema>;
export type EvidenceRefV1 = z.infer<typeof EvidenceRefV1Schema>;
export type BudgetLimitsV1 = z.infer<typeof BudgetLimitsV1Schema>;
export type GitRevisionV1 = z.infer<typeof GitRevisionV1Schema>;

// The public parser accepts *already decoded data*, not arbitrary JSON text.
// Bound depth, elements and string bytes before schema evaluation. The next
// issue implements strict UTF-8 JSON decoding (including duplicate keys).
function assertBoundedData(input: unknown): void {
  let remaining = DELIVERY_MAX_BYTES;
  let nodes = 0;
  const seen = new WeakSet<object>();
  function visit(value: unknown, depth: number): void {
    if (++nodes > 20_000 || depth > 16 || --remaining < 0) throw new Error('Invalid delivery document');
    if (typeof value === 'string') {
      remaining -= Buffer.byteLength(value, 'utf8');
      if (remaining < 0 || !safeText(value)) throw new Error('Invalid delivery document');
    } else if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Error('Invalid delivery document');
      remaining -= 20;
    } else if (value !== null && typeof value === 'object') {
      if (seen.has(value)) throw new Error('Invalid delivery document');
      seen.add(value);
      const isArray = Array.isArray(value);
      const proto = Object.getPrototypeOf(value);
      if (isArray ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
        throw new Error('Invalid delivery document');
      if (isArray && (value.length > MAX_ENTRIES || Object.keys(value).length !== value.length))
        throw new Error('Invalid delivery document');
      const keys = Reflect.ownKeys(value);
      if (keys.length > MAX_ENTRIES + 1) throw new Error('Invalid delivery document');
      for (const key of keys) {
        if (isArray && key === 'length') continue;
        if (typeof key !== 'string' || (isArray && !/^(0|[1-9][0-9]*)$/.test(key))
          || key === '__proto__' || key === 'constructor' || key === 'prototype' || !safeText(key))
          throw new Error('Invalid delivery document');
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new Error('Invalid delivery document');
        remaining -= Buffer.byteLength(key, 'utf8');
        visit(descriptor.value, depth + 1);
      }
    } else if (value !== null && typeof value !== 'boolean') throw new Error('Invalid delivery document');
    if (remaining < 0) throw new Error('Invalid delivery document');
  }
  visit(input, 0);
}
export function parseDeliveryDocument<K extends keyof typeof schemas>(kind: K, input: unknown): z.infer<(typeof schemas)[K]> {
  assertBoundedData(input);
  if (!Object.hasOwn(schemas, kind)) throw new Error('Unknown delivery document kind');
  const schema = schemas[kind];
  if (!schema) throw new Error('Unknown delivery document kind');
  const result = schema.safeParse(input);
  // Never include values/paths supplied by an untrusted document in error output.
  if (!result.success) throw new Error('Invalid delivery document');
  return result.data as z.infer<(typeof schemas)[K]>;
}

// Structural consistency only. The next issue adds plan/spec digest and
// approval checking; callers must not use this function to authorize an action.
export function assertPlanReferences(spec: SpecificationV1, plan: TaskPlanV1): void {
  const fail = () => { throw new Error('Delivery plan references do not match specification'); };
  if (spec.taskId !== plan.taskId || spec.projectId !== plan.projectId || spec.specVersion !== plan.specVersion) fail();
  const deliverables = new Set(spec.deliverables.map((d) => d.id));
  if (plan.scope.deliverableIds.some((id) => !deliverables.has(id)) ||
      plan.scope.deliverableIds.length !== deliverables.size) fail();
  const criteria = new Map(spec.criteria.filter((c) => c.state === 'active').map((c) => [c.id, c]));
  const gates = new Map(plan.gates.map((g) => [g.id, g]));
  for (const c of criteria.values()) {
    if (c.gateIds.length && !c.gateIds.some((id) => gates.get(id)?.oracle.id === c.oracleId)) fail();
    for (const id of c.gateIds) {
      const gate = gates.get(id);
      if (!gate || !gate.criterionIds.includes(c.id) || (c.priority === 'required' &&
        (gate.priority !== 'required' || !gate.independentRequired))) fail();
    }
  }
  for (const g of gates.values()) {
    for (const id of g.criterionIds) if (!criteria.get(id)?.gateIds.includes(g.id)) fail();
  }
}

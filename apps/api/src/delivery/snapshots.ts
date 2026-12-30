import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  assertPlanReferences, BudgetLimitsV1Schema, DELIVERY_MAX_BYTES, GateDefinitionV1Schema,
  GitRevisionV1Schema, parseDeliveryDocument, sha256, type SpecificationV1, type TaskPlanV1,
} from './contracts';
import { assertScopeNarrowing, PolicyScopeV1Schema, RiskListV1Schema, RelativePrefixListV1Schema, withinPrefix } from './policy-scope';

// A bounded JSON subset for versioned delivery documents. All numbers are
// safe integer literals; no floats/exponents, -0, lone surrogates or duplicate
// keys. Built-in JSON parsing/serialization handles individual strings and
// primitives; the small structural parser enforces our additional rules.
const MAX_DEPTH = 16;
const MAX_NODES = 20_000;
const MAX_ENTRIES = 256;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const invalid = (): never => { throw new Error('Invalid delivery JSON'); };

function validUnicode(s: string): boolean {
  for (const char of s) {
    const cp = char.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) return false;
  }
  return true;
}
const permittedKey = (s: string) => validUnicode(s) && !['__proto__', 'constructor', 'prototype'].includes(s);

export function decodeDeliveryJson(bytes: Uint8Array, maxBytes = DELIVERY_MAX_BYTES): Json {
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) invalid();
  let src: string;
  try { src = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return invalid(); }
  let pos = 0;
  let nodes = 0;
  const ws = () => { while (pos < src.length && ' \t\r\n'.includes(src[pos])) pos++; };
  const expected = (c: string) => { ws(); if (src[pos++] !== c) invalid(); };
  const string = (): string => {
    ws();
    if (src[pos] !== '"') return invalid();
    const start = pos++;
    while (pos < src.length) {
      const c = src[pos++];
      if (c === '\\') { if (pos >= src.length) return invalid(); pos++; continue; }
      if (c === '"') {
        let value: string;
        try { value = JSON.parse(src.slice(start, pos)); } catch { return invalid(); }
        return validUnicode(value) ? value : invalid();
      }
    }
    return invalid();
  };
  function value(depth: number): Json {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) return invalid();
    ws();
    const c = src[pos];
    if (c === '"') return string();
    if (c === '{') {
      pos++;
      const out: { [key: string]: Json } = Object.create(null);
      const keys = new Set<string>();
      ws();
      if (src[pos] === '}') { pos++; return out; }
      do {
        const name = string();
        if (!permittedKey(name) || keys.has(name) || keys.size >= MAX_ENTRIES) return invalid();
        keys.add(name);
        expected(':'); out[name] = value(depth + 1);
        ws();
        if (src[pos] === '}') { pos++; return out; }
        expected(',');
      } while (pos < src.length);
      return invalid();
    }
    if (c === '[') {
      pos++;
      const out: Json[] = [];
      ws();
      if (src[pos] === ']') { pos++; return out; }
      do {
        if (out.length >= MAX_ENTRIES) return invalid();
        out.push(value(depth + 1));
        ws();
        if (src[pos] === ']') { pos++; return out; }
        expected(',');
      } while (pos < src.length);
      return invalid();
    }
    for (const [literal, data] of [['true', true], ['false', false], ['null', null]] as const) {
      if (src.startsWith(literal, pos)) { pos += literal.length; return data; }
    }
    const start = pos;
    if (src[pos] === '-') pos++;
    while (pos < src.length && src[pos] >= '0' && src[pos] <= '9') pos++;
    const integerLiteral = src.slice(start, pos);
    if (!/^(0|-?[1-9][0-9]*)$/.test(integerLiteral)) return invalid();
    const number = Number(integerLiteral);
    return Number.isSafeInteger(number) ? number : invalid();
  }
  const result = value(0);
  ws();
  if (pos !== src.length) invalid();
  return result;
}

// RFC 8785 serialization on the above integer-only JSON subset. Sort
// unescaped property names as UTF-16 code units (default JS sort, not locale).
// Explicitly emit key/value pairs so integer-like keys do not reorder.
export function canonicalDeliveryJson(input: unknown): string {
  let nodes = 0;
  let bytes = 0;
  const seen = new WeakSet<object>();
  const append = (s: string) => {
    bytes += Buffer.byteLength(s, 'utf8');
    if (bytes > DELIVERY_MAX_BYTES) invalid();
    return s;
  };
  function serialize(value: unknown, depth: number): string {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) return invalid();
    if (value === null || typeof value === 'boolean') return append(JSON.stringify(value));
    if (typeof value === 'string') return value.length <= DELIVERY_MAX_BYTES && validUnicode(value) ? append(JSON.stringify(value)) : invalid();
    if (typeof value === 'number') return Number.isSafeInteger(value) && !Object.is(value, -0)
      ? append(JSON.stringify(value)) : invalid();
    if (typeof value !== 'object' || value === null || seen.has(value)) return invalid();
    seen.add(value);
    const arr = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (arr ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return invalid();
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string')) return invalid();
    if (arr) {
      if (value.length > MAX_ENTRIES || keys.length !== value.length + 1) return invalid();
      const parts: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, String(i));
        if (!desc || !desc.enumerable || !('value' in desc)) return invalid();
        parts.push(serialize(desc.value, depth + 1));
      }
      append('[' + ']'); append(','.repeat(Math.max(0, parts.length - 1)));
      return '[' + parts.join(',') + ']';
    }
    if (keys.length > MAX_ENTRIES) return invalid();
    const parts: string[] = [];
    for (const key of (keys as string[]).sort()) {
      if (key.length > DELIVERY_MAX_BYTES || !permittedKey(key)) return invalid();
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !desc.enumerable || !('value' in desc)) return invalid();
      parts.push(append(JSON.stringify(key) + ':') + serialize(desc.value, depth + 1));
    }
    append('{}'); append(','.repeat(Math.max(0, parts.length - 1)));
    return '{' + parts.join(',') + '}';
  }
  return serialize(input, 0);
}

const domains = ['spec', 'policy', 'plan', 'evidence', 'approval', 'event'] as const;
type DigestDomain = typeof domains[number];
export function deliveryDigest(domain: DigestDomain, input: unknown): string {
  if (!domains.includes(domain)) return invalid();
  return createHash('sha256').update('di:' + domain + ':v1\n', 'utf8')
    .update(canonicalDeliveryJson(input), 'utf8').digest('hex');
}
function dataCopy(value: unknown): Json {
  return decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(value), 'utf8'));
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
}
const safeId = (prefix: string) => z.string().regex(new RegExp('^' + prefix + '-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const revision = z.number().int().min(1).max(1_000_000);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value);
const ids = <T extends z.ZodType<string>>(item: T) => z.array(item).max(MAX_ENTRIES)
  .refine((items) => new Set(items).size === items.length);

// Frozen policy input; #71 supplies trusted catalogue resolution, permissions,
// profile/risk-specific gate selection and effective scope enforcement.
export const PolicySnapshotV1Schema = z.strictObject({
  schemaVersion: z.literal(1), id: safeId('POLICY'), revision,
  mode: z.literal('manual'), projectId: safeId('PROJECT'),
  scope: PolicyScopeV1Schema, risks: RiskListV1Schema,
  catalogDigest: sha256, actorRosterDigest: sha256,
  allowedProfileIds: ids(safeId('PROFILE')), allowedRoleIds: ids(safeId('ROLE')),
  roleScopes: z.array(z.strictObject({ roleId: safeId('ROLE'), readPrefixes: RelativePrefixListV1Schema,
    writePrefixes: RelativePrefixListV1Schema })).max(MAX_ENTRIES),
  gates: z.array(GateDefinitionV1Schema).min(1).max(MAX_ENTRIES),
  mandatoryGateIds: ids(safeId('GT')),
  budget: BudgetLimitsV1Schema,
}).superRefine((p, ctx) => {
  const all = new Map(p.gates.map((g) => [g.id, g]));
  const scoped = new Set(p.roleScopes.map((r) => r.roleId));
  if (scoped.size !== p.roleScopes.length || scoped.size !== p.allowedRoleIds.length ||
      p.allowedRoleIds.some((id) => !scoped.has(id)) ||
      p.roleScopes.some((r) => [...r.readPrefixes, ...r.writePrefixes].some((prefix) =>
        !p.scope.allowedPrefixes.some((allowed) => withinPrefix(prefix, allowed)))))
    ctx.addIssue({ code: 'custom', message: 'Invalid role scope references' });
  if (all.size !== p.gates.length || p.mandatoryGateIds.some((id) => all.get(id)?.priority !== 'required'))
    ctx.addIssue({ code: 'custom', message: 'Invalid policy gate references' });
  if (p.gates.some((g) => g.global && g.priority === 'required' && !p.mandatoryGateIds.includes(g.id)))
    ctx.addIssue({ code: 'custom', message: 'Global gate missing from policy' });
});
export type PolicySnapshotV1 = z.infer<typeof PolicySnapshotV1Schema>;
function validatedPolicy(input: unknown): PolicySnapshotV1 {
  const copied = dataCopy(input);
  const check = PolicySnapshotV1Schema.safeParse(copied);
  if (!check.success) throw new Error('Invalid delivery policy snapshot');
  return check.data;
}
function planPreimage(plan: TaskPlanV1): Omit<TaskPlanV1, 'planDigest'> {
  const { planDigest: _digest, ...payload } = plan;
  void _digest;
  return payload;
}
export function specificationSnapshot(input: unknown): { specification: SpecificationV1; digest: string } {
  const specification = parseDeliveryDocument('specification', dataCopy(input));
  return freeze({ specification, digest: deliveryDigest('spec', specification) });
}
export function validateSpecSuccessor(previousInput: unknown, nextInput: unknown): void {
  const previous = specificationSnapshot(previousInput);
  const next = specificationSnapshot(nextInput);
  const a = previous.specification;
  const b = next.specification;
  const fail = (): never => { throw new Error('Invalid specification successor'); };
  if (a.taskId !== b.taskId || a.projectId !== b.projectId || b.specVersion !== a.specVersion + 1
      || b.previousSpecDigest !== previous.digest) fail();
  // Requirements and criteria use permanent IDs, including retired entries.
  for (const [oldRows, newRows] of [[a.requirements, b.requirements], [a.criteria, b.criteria]] as const) {
    const byId = new Map<string, { id: string; state: 'active' | 'retired' }>(newRows.map((r) => [r.id, r]));
    for (const old of oldRows) {
      const current = byId.get(old.id);
      if (!current || (old.state === 'retired' && deliveryDigest('spec', old) !== deliveryDigest('spec', current))) fail();
    }
  }
  for (const old of a.contracts) {
    const current = b.contracts.find((c) => c.id === old.id);
    if (!current || current.revision < old.revision ||
        (current.revision === old.revision && deliveryDigest('spec', old) !== deliveryDigest('spec', current))) fail();
  }
}
export function policySnapshot(input: unknown): { policy: PolicySnapshotV1; digest: string } {
  const policy = validatedPolicy(input);
  return freeze({ policy, digest: deliveryDigest('policy', policy) });
}
export type VerifiedPlanBundleV1 = {
  specification: SpecificationV1; policy: PolicySnapshotV1; plan: TaskPlanV1;
};
export function verifyPlanBundle(specInput: unknown, policyInput: unknown, planInput: unknown): VerifiedPlanBundleV1 {
  const spec = specificationSnapshot(specInput);
  const policy = policySnapshot(policyInput);
  const plan = parseDeliveryDocument('plan', dataCopy(planInput));
  const fail = (): never => { throw new Error('Delivery snapshot or binding mismatch'); };
  if (plan.specDigest !== spec.digest || plan.policy.digest !== policy.digest ||
    plan.policy.id !== policy.policy.id || plan.policy.revision !== policy.policy.revision ||
    plan.planDigest !== deliveryDigest('plan', planPreimage(plan))) fail();
  assertPlanReferences(spec.specification, plan);
  if (policy.policy.projectId !== plan.projectId) fail();
  assertScopeNarrowing(policy.policy.scope, plan.scope);
  if (!policy.policy.allowedProfileIds.includes(plan.profileId) ||
      plan.roleIds.some((r) => !policy.policy.allowedRoleIds.includes(r))) fail();
  const gates = new Map(policy.policy.gates.map((g) => [g.id, g]));
  for (const gate of plan.gates) {
    const trusted = gates.get(gate.id);
    if (!trusted || canonicalDeliveryJson(gate) !== canonicalDeliveryJson(trusted)) fail();
  }
  if (policy.policy.mandatoryGateIds.some((id) => !plan.gates.some((g) => g.id === id))) fail();
  const limits = policy.policy.budget;
  for (const key of Object.keys(limits) as Array<keyof typeof limits>) {
    if (key === 'expiresAt') { if (plan.budget.expiresAt > limits.expiresAt) fail(); continue; }
    const policyLimit = limits[key];
    const planLimit = plan.budget[key];
    if (policyLimit !== null && (planLimit === null || planLimit > policyLimit)) fail();
  }
  return freeze({ specification: spec.specification, policy: policy.policy, plan });
}
export function sealPlan(specInput: unknown, policyInput: unknown, planInput: unknown): VerifiedPlanBundleV1 {
  const copied = dataCopy(planInput);
  if (!copied || typeof copied !== 'object' || Array.isArray(copied) || Object.hasOwn(copied, 'planDigest'))
    throw new Error('Expected plan preimage without its own digest');
  return verifyPlanBundle(specInput, policyInput, { ...copied, planDigest: deliveryDigest('plan', copied) });
}

// Pure record API for a future *trusted local* command and protected store.
// The wire document parser never imports an approval. A hash authenticates
// neither the operator nor the place these records came from.
const ApprovalRecordV1Schema = z.strictObject({
  schemaVersion: z.literal(1), id: safeId('APPROVAL'), sequence: revision,
  previousApprovalDigest: sha256.nullable(), kind: z.literal('plan'),
  actorId: safeId('ACTOR'), taskId: safeId('TASK'), projectId: safeId('PROJECT'),
  specDigest: sha256, planDigest: sha256, policyDigest: sha256, base: GitRevisionV1Schema,
  at: utc, decision: z.enum(['approved', 'rejected', 'revoked']), reasonCode: z.enum(['operator-confirmed', 'operator-rejected', 'operator-revoked']),
  approvalDigest: sha256,
}).superRefine((r, ctx) => {
  if ((r.sequence === 1) !== (r.previousApprovalDigest === null) ||
    r.reasonCode !== ({ approved: 'operator-confirmed', rejected: 'operator-rejected', revoked: 'operator-revoked' } as const)[r.decision])
    ctx.addIssue({ code: 'custom', message: 'Invalid approval sequence or reason' });
});
export type ApprovalRecordV1 = z.infer<typeof ApprovalRecordV1Schema>;
function approvalPreimage(r: ApprovalRecordV1) {
  const { approvalDigest: _digest, ...payload } = r;
  void _digest;
  return payload;
}
function verifiedHistory(bundle: VerifiedPlanBundleV1, records: readonly unknown[]): ApprovalRecordV1[] {
  if (records.length > MAX_ENTRIES) throw new Error('Approval history too large');
  const history: ApprovalRecordV1[] = [];
  const seen = new Set<string>();
  for (const input of records) {
    const check = ApprovalRecordV1Schema.safeParse(dataCopy(input));
    if (!check.success) throw new Error('Invalid protected approval record');
    const r = check.data;
    const prev = history.at(-1);
    const p = bundle.plan;
    if (r.sequence !== history.length + 1 || r.previousApprovalDigest !== (prev?.approvalDigest ?? null) ||
      seen.has(r.id) || r.approvalDigest !== deliveryDigest('approval', approvalPreimage(r)) ||
      r.taskId !== p.taskId || r.projectId !== p.projectId || r.specDigest !== p.specDigest ||
      r.planDigest !== p.planDigest || r.policyDigest !== p.policy.digest ||
      canonicalDeliveryJson(r.base) !== canonicalDeliveryJson(p.base) || (prev && r.at < prev.at) ||
      (prev ? prev.decision !== 'approved' || r.decision !== 'revoked' : r.decision === 'revoked'))
      throw new Error('Approval chain mismatch');
    seen.add(r.id); history.push(r);
  }
  return history;
}
export function validateProtectedApprovalHistory(input: VerifiedPlanBundleV1, records: readonly unknown[]): ApprovalRecordV1[] {
  const bundle = verifyPlanBundle(input.specification, input.policy, input.plan);
  return freeze(verifiedHistory(bundle, records));
}
function assertReady(bundle: VerifiedPlanBundleV1, at: string): void {
  if (!utc.safeParse(at).success || at >= bundle.plan.budget.expiresAt ||
    bundle.specification.assumptions.some((s) => !s.confirmed) ||
    bundle.specification.openQuestions.some((q) => q.blocking))
    throw new Error('Plan not ready for local approval');
}
export function recordLocalPlanDecision(
  input: VerifiedPlanBundleV1, protectedHistory: readonly unknown[],
  local: { actorId: string; id: string; at: string; decision: 'approved' | 'rejected' | 'revoked' },
): ApprovalRecordV1 {
  const bundle = verifyPlanBundle(input.specification, input.policy, input.plan);
  const history = verifiedHistory(bundle, protectedHistory);
  if (local.decision === 'approved') assertReady(bundle, local.at);
  const plan = bundle.plan;
  const payload = {
    schemaVersion: 1, id: local.id, sequence: history.length + 1,
    previousApprovalDigest: history.at(-1)?.approvalDigest ?? null, kind: 'plan',
    actorId: local.actorId, taskId: plan.taskId, projectId: plan.projectId,
    specDigest: plan.specDigest, planDigest: plan.planDigest, policyDigest: plan.policy.digest,
    base: { ...plan.base }, at: local.at, decision: local.decision,
    reasonCode: ({ approved: 'operator-confirmed', rejected: 'operator-rejected', revoked: 'operator-revoked' } as const)[local.decision],
  };
  const record = { ...payload, approvalDigest: deliveryDigest('approval', payload) };
  return freeze(verifiedHistory(bundle, [...history, record]).at(-1)!);
}
export function requireLocalPlanApproval(
  input: VerifiedPlanBundleV1, protectedHistory: readonly unknown[], at: string,
): ApprovalRecordV1 {
  const bundle = verifyPlanBundle(input.specification, input.policy, input.plan);
  assertReady(bundle, at);
  const latest = verifiedHistory(bundle, protectedHistory).at(-1);
  if (!latest || latest.decision !== 'approved' || latest.at > at) throw new Error('No current local plan approval');
  return freeze(latest);
}

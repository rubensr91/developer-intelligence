import { z } from 'zod';
import { GitRevisionV1Schema, RunReceiptV1Schema, sha256, type GitRevisionV1, type RunReceiptV1 } from './contracts';
import {
  canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest, verifyPlanBundle, type VerifiedPlanBundleV1,
} from './snapshots';

const id = (prefix: string) => z.string().regex(new RegExp('^' + prefix + '-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value);
const counter = z.number().int().min(0).max(10_000);
const positive = counter.min(1);
const ref = id('REF');
const actor = id('ACTOR');
const run = id('RUN');
const reason = z.enum(['operator-stop', 'timeout', 'revoked', 'scope-changed', 'policy-changed', 'budget',
  'missing-evidence', 'critical-finding', 'no-progress', 'uncertain', 'infrastructure', 'rejected']);
const result = z.enum(['pass', 'fail', 'not-run', 'unknown', 'blocked']);
const baseEvent = {
  schemaVersion: z.literal(1), id: id('EVENT'), taskId: id('TASK'), projectId: id('PROJECT'),
  specDigest: sha256, planDigest: sha256, policyDigest: sha256,
  sequence: positive, expectedStateVersion: counter, previousEventDigest: sha256.nullable(), at: utc, actorId: actor,
} as const;
const bindingSchema = z.strictObject({
  taskId: id('TASK'), projectId: id('PROJECT'), specVersion: positive,
  specDigest: sha256, planDigest: sha256, policyDigest: sha256, base: GitRevisionV1Schema,
  profileId: id('PROFILE'), maxAttempts: z.number().int().min(1).max(100), expiresAt: utc,
});
type Binding = z.infer<typeof bindingSchema>;
function event<K extends string, C extends string, S extends z.ZodRawShape>(kind: K, channel: C, shape: S) {
  return z.strictObject({ ...baseEvent, kind: z.literal(kind), channel: z.literal(channel), ...shape });
}
const candidate = { runId: run, candidate: GitRevisionV1Schema };
const assessment = { ...candidate, assessmentRef: ref, assessmentDigest: sha256,
  outcome: result, blockingFindings: counter, terminationRef: ref, settlementRef: ref };
export const ExecutionEventV1Schema = z.discriminatedUnion('kind', [
  event('approve-plan', 'local-operator', { approvalId: id('APPROVAL'), approvalDigest: sha256 }),
  event('reserve-attempt', 'local-operator', { runId: run, attempt: positive, reservationRef: ref,
    dispatchAuthorizationRef: ref, implementerActorId: actor }),
  event('dispatch-manual', 'local-operator', { runId: run, reservationRef: ref }),
  event('record-receipt', 'local-operator', { receipt: RunReceiptV1Schema }),
  event('freeze-candidate', 'local-supervisor', { ...candidate, manifestDigest: sha256, terminationRef: ref, settlementRef: ref }),
  event('begin-validation', 'local-verifier', { ...candidate, reservationRef: ref }),
  event('record-validation', 'local-verifier', assessment),
  event('begin-audit', 'local-auditor', { ...candidate, reservationRef: ref }),
  event('record-audit', 'local-auditor', { ...assessment, evidenceBundleDigest: sha256 }),
  event('approve-review', 'local-operator', { ...candidate, approvalId: id('APPROVAL'),
    approvalDigest: sha256, evidenceBundleDigest: sha256, settlementRef: ref }),
  event('propose-correction', 'local-operator', { ...candidate, findingRef: ref,
    assessmentDigest: sha256, progressRef: ref, settlementRef: ref }),
  event('request-cancel', 'local-operator', { reason }),
  event('confirm-stop', 'local-supervisor', { runId: run, terminationRef: ref, settlementRef: ref }),
  event('mark-unknown', 'local-supervisor', { runId: run, reason }),
  event('reconcile-unknown', 'local-supervisor', { runId: run, terminationRef: ref, settlementRef: ref }),
  event('block', 'local-operator', { reason, settlementRef: ref.nullable() }),
  event('fail', 'local-operator', { reason }),
  event('invalidate', 'local-operator', { reason: z.enum(['revoked', 'scope-changed', 'policy-changed']), settlementRef: ref.nullable() }),
  event('replace-plan', 'local-operator', { next: bindingSchema }),
]);
export type ExecutionEventV1 = z.infer<typeof ExecutionEventV1Schema>;
export type ExecutionPhase = 'draft' | 'plan_approved' | 'attempt_reserved' | 'dispatched_manually' |
  'receipt_received' | 'validation_pending' | 'validating' | 'audit_pending' | 'auditing' |
  'review_required' | 'approved_for_review' | 'correction_proposed' | 'blocked' | 'failed' |
  'cancel_requested' | 'unknown' | 'cancelled';
type Assessment = { ref: string; digest: string; outcome: z.infer<typeof result>; blockingFindings: number; actorId: string };
export interface AttemptV1 {
  runId: string; number: number; planDigest: string; base: GitRevisionV1; reservationRef: string; dispatchAuthorizationRef: string;
  implementerActorId: string; dispatchedAt: string | null; receiptDigest: string | null;
  receiptStatus: RunReceiptV1['status'] | null; candidate: GitRevisionV1 | null; manifestDigest: string | null;
  terminationRef: string | null; settlementRef: string | null; validationActorId: string | null;
  auditActorId: string | null; validation: Assessment | null; audit: Assessment | null;
  validationReservationRef: string | null; auditReservationRef: string | null;
  validationStopRef: string | null; auditStopRef: string | null;
  evidenceBundleDigest: string | null; outcome: 'open' | 'not-accepted' | 'review-ready' | 'cancelled' | 'blocked';
}
export interface ExecutionStateV1 {
  schemaVersion: 1; binding: Binding; phase: ExecutionPhase;
  stateVersion: number; lastEventDigest: string | null; lastAt: string | null;
  applied: Array<{ id: string; digest: string }>; attempts: AttemptV1[];
  activeRunId: string | null; planApproval: { id: string; digest: string; actorId: string } | null;
  reviewApproval: { id: string; digest: string; actorId: string; candidate: GitRevisionV1; evidenceBundleDigest: string } | null;
  reason: z.infer<typeof reason> | null; cancellationReason: z.infer<typeof reason> | null;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
}
export function executionBinding(bundle: VerifiedPlanBundleV1): Binding {
  const { plan } = verifyPlanBundle(bundle.specification, bundle.policy, bundle.plan);
  return freeze(bindingSchema.parse({
    taskId: plan.taskId, projectId: plan.projectId, specVersion: plan.specVersion,
    specDigest: plan.specDigest, planDigest: plan.planDigest, policyDigest: plan.policy.digest,
    base: plan.base, profileId: plan.profileId, maxAttempts: plan.budget.maxAttempts, expiresAt: plan.budget.expiresAt,
  }));
}
export function newExecution(bundle: VerifiedPlanBundleV1): ExecutionStateV1 {
  return freeze({ schemaVersion: 1, binding: executionBinding(bundle), phase: 'draft', stateVersion: 0,
    lastEventDigest: null, lastAt: null, applied: [], attempts: [], activeRunId: null,
    planApproval: null, reviewApproval: null, reason: null, cancellationReason: null });
}
const denied = (): never => { throw new Error('Invalid execution transition'); };
const same = (a: unknown, b: unknown) => canonicalDeliveryJson(a) === canonicalDeliveryJson(b);
const working = (p: ExecutionPhase) => ['attempt_reserved', 'dispatched_manually', 'validating', 'auditing', 'receipt_received'].includes(p);
const terminal = (p: ExecutionPhase) => ['failed', 'cancelled', 'approved_for_review'].includes(p);
export function parseExecutionEvent(input: unknown): ExecutionEventV1 {
  const decoded = decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input), 'utf8'));
  const check = ExecutionEventV1Schema.safeParse(decoded);
  if (!check.success) return denied();
  return check.data;
}

// Only trusted local journal events may reach this reducer. The caller must
// establish channel/identity, actual protected approval, resource reservation,
// independent evidence and supervisor settlement; the reducer checks bindings
// and order, not claims' real-world authenticity. A/B does not launch anything.
export function reduceExecution(previous: ExecutionStateV1, input: unknown): ExecutionStateV1 {
  const e = parseExecutionEvent(input);
  const eventDigest = deliveryDigest('event', e);
  const replay = previous.applied.find((r) => r.id === e.id);
  if (replay) { if (replay.digest !== eventDigest) return denied(); return previous; }
  const b = previous.binding;
  if (previous.stateVersion >= 10_000 || e.taskId !== b.taskId || e.projectId !== b.projectId ||
    e.specDigest !== b.specDigest || e.planDigest !== b.planDigest || e.policyDigest !== b.policyDigest ||
    e.sequence !== previous.stateVersion+1 || e.expectedStateVersion !== previous.stateVersion ||
    e.previousEventDigest !== previous.lastEventDigest || (previous.lastAt !== null && e.at < previous.lastAt)) return denied();
  if (terminal(previous.phase) && e.kind !== 'invalidate') return denied();
  const freshActions = ['approve-plan', 'reserve-attempt', 'dispatch-manual', 'begin-validation', 'begin-audit', 'approve-review', 'propose-correction'];
  if (freshActions.includes(e.kind) && e.at >= b.expiresAt) return denied();

  const state = structuredClone(previous);
  const phase = previous.phase;
  const phaseIs = (...valid: ExecutionPhase[]) => { if (!valid.includes(phase)) denied(); };
  const active = (runId?: string): AttemptV1 => {
    const attempt = state.attempts.at(-1);
    if (!attempt || attempt.outcome !== 'open' || attempt.runId !== state.activeRunId || (runId && attempt.runId !== runId)) return denied();
    return attempt;
  };
  const exactCandidate = (runId: string, revision: GitRevisionV1): AttemptV1 => {
    const a = active(runId);
    if (!a.candidate || !a.manifestDigest || !same(a.candidate, revision)) return denied();
    return a;
  };
  const independent = (attempt: AttemptV1, roleActor: string) =>
    roleActor !== attempt.implementerActorId && roleActor !== state.planApproval?.actorId;
  const close = (attempt: AttemptV1, outcome: AttemptV1['outcome'], settlementRef: string) => {
    if (!attempt.terminationRef || !settlementRef) denied();
    attempt.settlementRef = settlementRef; attempt.outcome = outcome; state.activeRunId = null;
  };
  const blockOrStop = (why: z.infer<typeof reason>, settlement: string | null) => {
    state.reason = why; state.reviewApproval = null;
    if (state.activeRunId !== null) {
      const settledStep = (phase === 'validating' && active().validationStopRef !== null) || (phase === 'auditing' && active().auditStopRef !== null);
      if ((working(phase) && !settledStep) || phase === 'unknown' || phase === 'cancel_requested') {
        state.cancellationReason = why;
        state.phase = phase === 'unknown' ? 'unknown' : 'cancel_requested';
        return;
      }
      const a = active();
      if (!settlement || !a.terminationRef) denied();
      close(a, 'blocked', settlement!);
    }
    state.phase = 'blocked';
  };
  switch (e.kind) {
    case 'approve-plan':
      phaseIs('draft');
      state.planApproval = { id: e.approvalId, digest: e.approvalDigest, actorId: e.actorId };
      state.phase = 'plan_approved'; break;
    case 'reserve-attempt':
      phaseIs('plan_approved', 'correction_proposed');
      if (!state.planApproval || state.activeRunId !== null || e.attempt !== state.attempts.length+1 ||
        e.attempt > b.maxAttempts || state.attempts.some((a) => a.runId === e.runId || a.reservationRef === e.reservationRef) ||
        state.attempts.some((a) => a.dispatchAuthorizationRef === e.dispatchAuthorizationRef ||
          a.validationReservationRef === e.reservationRef || a.auditReservationRef === e.reservationRef) ||
        e.implementerActorId === state.planApproval.actorId || e.implementerActorId === e.actorId) return denied();
      state.attempts.push({ runId: e.runId, number: e.attempt, planDigest: b.planDigest, base: b.base,
        reservationRef: e.reservationRef, dispatchAuthorizationRef: e.dispatchAuthorizationRef, implementerActorId: e.implementerActorId, dispatchedAt: null,
        receiptDigest: null, receiptStatus: null, candidate: null, manifestDigest: null, terminationRef: null,
        settlementRef: null, validationActorId: null, auditActorId: null, validation: null, audit: null,
        validationReservationRef: null, auditReservationRef: null, validationStopRef: null, auditStopRef: null,
        evidenceBundleDigest: null, outcome: 'open' });
      state.activeRunId = e.runId; state.phase = 'attempt_reserved'; break;
    case 'dispatch-manual': {
      phaseIs('attempt_reserved');
      const a = active(e.runId);
      if (a.reservationRef !== e.reservationRef || e.actorId === a.implementerActorId) return denied();
      a.dispatchedAt = e.at; state.phase = 'dispatched_manually'; break;
    }
    case 'record-receipt': {
      phaseIs('dispatched_manually');
      const r = e.receipt, a = active(r.runId);
      if (r.taskId !== b.taskId || r.projectId !== b.projectId || r.specDigest !== b.specDigest ||
          r.planDigest !== b.planDigest || r.policyDigest !== b.policyDigest || r.profileId !== b.profileId ||
          r.attempt !== a.number || e.actorId === a.implementerActorId || !same(r.base, b.base) || !a.dispatchedAt ||
          r.startedAt < a.dispatchedAt || r.startedAt > e.at || (r.finishedAt !== null && r.finishedAt > e.at)) return denied();
      a.receiptDigest = deliveryDigest('event', { receipt: r }); a.receiptStatus = r.status;
      a.candidate = r.candidate; state.phase = r.status === 'unknown' ? 'unknown' : 'receipt_received'; break;
    }
    case 'freeze-candidate': {
      phaseIs('receipt_received');
      const a = active(e.runId);
      if (a.receiptStatus !== 'completed' || !a.candidate || !same(a.candidate, e.candidate) ||
        !independent(a, e.actorId)) return denied();
      a.manifestDigest = e.manifestDigest; a.terminationRef = e.terminationRef;
      a.settlementRef = e.settlementRef; state.phase = 'validation_pending'; break;
    }
    case 'begin-validation': {
      phaseIs('validation_pending');
      const a = exactCandidate(e.runId, e.candidate);
      if (!independent(a, e.actorId) || state.attempts.some((x) => [x.reservationRef, x.validationReservationRef, x.auditReservationRef].includes(e.reservationRef))) return denied();
      a.validationActorId = e.actorId; a.validationReservationRef = e.reservationRef; state.phase = 'validating'; break;
    }
    case 'record-validation': {
      phaseIs('validating');
      const a = exactCandidate(e.runId, e.candidate);
      if (a.validation || e.actorId !== a.validationActorId || !independent(a, e.actorId) ||
        (e.outcome === 'pass' && e.blockingFindings > 0)) return denied();
      a.validation = { ref: e.assessmentRef, digest: e.assessmentDigest, outcome: e.outcome, blockingFindings: e.blockingFindings, actorId: e.actorId };
      a.validationStopRef = e.terminationRef; a.settlementRef = e.settlementRef;
      if (e.outcome === 'pass') state.phase = 'audit_pending';
      // Other results stay in the phase for explicit stop or correction.
      break;
    }
    case 'begin-audit': {
      phaseIs('audit_pending');
      const a = exactCandidate(e.runId, e.candidate);
      if (!independent(a, e.actorId) || e.actorId === a.validationActorId ||
        state.attempts.some((x) => [x.reservationRef, x.validationReservationRef, x.auditReservationRef].includes(e.reservationRef)) || a.validation?.outcome !== 'pass' || !a.validationStopRef) return denied();
      a.auditActorId = e.actorId; a.auditReservationRef = e.reservationRef; state.phase = 'auditing'; break;
    }
    case 'record-audit': {
      phaseIs('auditing');
      const a = exactCandidate(e.runId, e.candidate);
      if (a.audit || e.actorId !== a.auditActorId || !independent(a, e.actorId) ||
        (e.outcome === 'pass' && e.blockingFindings > 0)) return denied();
      a.audit = { ref: e.assessmentRef, digest: e.assessmentDigest, outcome: e.outcome, blockingFindings: e.blockingFindings, actorId: e.actorId };
      a.auditStopRef = e.terminationRef; a.settlementRef = e.settlementRef;
      a.evidenceBundleDigest = e.evidenceBundleDigest;
      if (e.outcome === 'pass') state.phase = 'review_required';
      break;
    }
    case 'approve-review': {
      phaseIs('review_required');
      const a = exactCandidate(e.runId, e.candidate);
      if (e.actorId === a.implementerActorId || e.actorId === a.validationActorId || e.actorId === a.auditActorId ||
        e.approvalId === state.planApproval?.id || a.validation?.outcome !== 'pass' || a.audit?.outcome !== 'pass' || !a.validationStopRef || !a.auditStopRef ||
        e.evidenceBundleDigest !== a.evidenceBundleDigest) return denied();
      close(a, 'review-ready', e.settlementRef);
      state.reviewApproval = { id: e.approvalId, digest: e.approvalDigest, actorId: e.actorId,
        candidate: e.candidate, evidenceBundleDigest: e.evidenceBundleDigest };
      state.phase = 'approved_for_review'; break;
    }
    case 'propose-correction': {
      phaseIs('validating', 'auditing', 'review_required');
      const a = exactCandidate(e.runId, e.candidate);
      const assessment = phase === 'validating' ? a.validation : a.audit;
      if (!assessment || assessment.outcome !== 'fail' || assessment.blockingFindings > 0 ||
        assessment.digest !== e.assessmentDigest || (phase === 'validating' ? !a.validationStopRef : !a.auditStopRef) || e.actorId === a.implementerActorId ||
        e.actorId === a.validationActorId || e.actorId === a.auditActorId || state.attempts.length >= b.maxAttempts) return denied();
      close(a, 'not-accepted', e.settlementRef); state.phase = 'correction_proposed'; break;
    }
    case 'request-cancel':
      if (phase === 'cancel_requested') return denied();
      state.cancellationReason = e.reason;
      if (state.activeRunId === null) {
        state.phase = e.reason === 'operator-stop' ? 'cancelled' : 'blocked';
        state.reason = e.reason;
      } else state.phase = phase === 'unknown' ? 'unknown' : 'cancel_requested';
      break;
    case 'confirm-stop': {
      phaseIs('cancel_requested');
      const a = active(e.runId);
      if (!independent(a, e.actorId)) return denied();
      a.terminationRef = e.terminationRef;
      close(a, state.cancellationReason === 'operator-stop' ? 'cancelled' : 'blocked', e.settlementRef);
      state.phase = state.cancellationReason === 'operator-stop' ? 'cancelled' : 'blocked';
      state.reason = state.cancellationReason; break;
    }
    case 'mark-unknown':
      active(e.runId); state.reason = e.reason; state.phase = 'unknown'; break;
    case 'reconcile-unknown': {
      phaseIs('unknown');
      const a = active(e.runId);
      if (!independent(a, e.actorId)) return denied();
      a.terminationRef = e.terminationRef; close(a, 'blocked', e.settlementRef);
      state.phase = 'blocked'; break;
    }
    case 'block': blockOrStop(e.reason, e.settlementRef); break;
    case 'fail':
      phaseIs('blocked', 'correction_proposed');
      if (state.activeRunId !== null) return denied();
      state.reason = e.reason; state.phase = 'failed'; break;
    case 'invalidate':
      state.planApproval = null; blockOrStop(e.reason, e.settlementRef); break;
    case 'replace-plan':
      phaseIs('blocked');
      if (state.activeRunId !== null || e.next.taskId !== b.taskId || e.next.projectId !== b.projectId ||
        e.next.specVersion < b.specVersion || e.next.planDigest === b.planDigest ||
        e.next.maxAttempts < state.attempts.length || e.at >= e.next.expiresAt) return denied();
      state.binding = e.next; state.planApproval = null; state.reviewApproval = null;
      state.reason = null; state.cancellationReason = null; state.phase = 'draft'; break;
  }
  state.stateVersion = e.sequence; state.lastEventDigest = eventDigest; state.lastAt = e.at;
  state.applied.push({ id: e.id, digest: eventDigest });
  return freeze(state);
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogFixture } from './delivery/catalog-fixtures';
import { deliveryFixture } from './delivery/fixtures';
import { executionBinding, newExecution, reduceExecution, type ExecutionEventV1, type ExecutionStateV1 } from './delivery/execution';
import { policySnapshot, sealPlan } from './delivery/snapshots';

const digest = '3'.repeat(64);
const at = (second: number) => '2026-01-01T10:00:' + String(second).padStart(2, '0') + '.000Z';
const denied = /Invalid execution transition/;
const revision = { algorithm: 'sha1', hash: 'b'.repeat(40) } as const;
type Fields<T extends ExecutionEventV1 = ExecutionEventV1> = T extends ExecutionEventV1
  ? Omit<T,'schemaVersion'|'id'|'taskId'|'projectId'|'specDigest'|'planDigest'|'policyDigest'|'sequence'|'expectedStateVersion'|'previousEventDigest'|'at'> : never;
function event(s: ExecutionStateV1, fields: Fields, time = at(s.stateVersion + 1)): ExecutionEventV1 {
  return { schemaVersion: 1, id: 'EVENT-' + (s.stateVersion+1), taskId: s.binding.taskId,
    projectId: s.binding.projectId, specDigest: s.binding.specDigest, planDigest: s.binding.planDigest,
    policyDigest: s.binding.policyDigest, sequence: s.stateVersion+1, expectedStateVersion: s.stateVersion,
    previousEventDigest: s.lastEventDigest, at: time, ...fields } as ExecutionEventV1;
}
const apply = (s: ExecutionStateV1, fields: Fields) => reduceExecution(s, event(s, fields));
const operator = { channel: 'local-operator', actorId: 'ACTOR-3' } as const;
const supervisor = { channel: 'local-supervisor', actorId: 'ACTOR-SUPERVISOR' } as const;
const qa = { channel: 'local-verifier', actorId: 'ACTOR-1' } as const;
const audit = { channel: 'local-auditor', actorId: 'ACTOR-2' } as const;
const approve = { kind: 'approve-plan', ...operator, approvalId: 'APPROVAL-1', approvalDigest: digest } as const;
const reserve = { kind: 'reserve-attempt', ...operator, runId: 'RUN-1', attempt: 1, reservationRef: 'REF-RESERVE-1',
  dispatchAuthorizationRef: 'REF-DISPATCH-1', implementerActorId: 'ACTOR-0' } as const;
const dispatch = { kind: 'dispatch-manual', ...operator, runId: 'RUN-1', reservationRef: reserve.reservationRef } as const;
function dispatched() {
  const { bundle } = catalogFixture('backend');
  let s = newExecution(bundle);
  s = apply(s, approve); s = apply(s, reserve); s = apply(s, dispatch);
  return s;
}
function receiptFor(s: ExecutionStateV1) {
  const { receipt } = deliveryFixture('backend');
  return { ...receipt, taskId: s.binding.taskId, projectId: s.binding.projectId,
    specDigest: s.binding.specDigest, planDigest: s.binding.planDigest, policyDigest: s.binding.policyDigest,
    profileId: s.binding.profileId, base: { ...s.binding.base }, runId: 'RUN-1',
    startedAt: at(3), finishedAt: at(4), candidate: { ...revision } };
}
function validating() {
  let s = dispatched();
  s = apply(s, { kind: 'record-receipt', ...operator, receipt: receiptFor(s) });
  s = apply(s, { kind: 'freeze-candidate', ...supervisor, runId: 'RUN-1', candidate: revision,
    manifestDigest: digest, terminationRef: 'REF-STOP-1', settlementRef: 'REF-SETTLE-1' });
  s = apply(s, { kind: 'begin-validation', ...qa, runId: 'RUN-1', candidate: revision, reservationRef: 'REF-QA-1' });
  return s;
}
const validation = { kind: 'record-validation', ...qa, runId: 'RUN-1', candidate: revision,
  assessmentRef: 'REF-QA-RESULT', assessmentDigest: digest, outcome: 'pass', blockingFindings: 0,
  terminationRef: 'REF-QA-STOP', settlementRef: 'REF-QA-SETTLE' } as const;
const auditStart = { kind: 'begin-audit', ...audit, runId: 'RUN-1', candidate: revision, reservationRef: 'REF-AUDIT-1' } as const;
const auditResult = { kind: 'record-audit', ...audit, runId: 'RUN-1', candidate: revision, outcome: 'pass',
  assessmentRef: 'REF-AUDIT-RESULT', assessmentDigest: digest, blockingFindings: 0,
  terminationRef: 'REF-AUDIT-STOP', settlementRef: 'REF-AUDIT-SETTLE', evidenceBundleDigest: digest } as const;
const review = { kind: 'approve-review', ...operator, runId: 'RUN-1', candidate: revision,
  approvalId: 'APPROVAL-2', approvalDigest: digest, evidenceBundleDigest: digest, settlementRef: 'REF-ALL-SETTLED' } as const;

test('manual sequence reaches review-ready but never launches, grants permission or merges', () => {
  let s = validating();
  assert.equal(s.phase, 'validating');
  assert.equal(s.attempts[0].receiptStatus, 'completed');
  s = apply(s, validation); assert.equal(s.phase, 'audit_pending');
  s = apply(s, auditStart); assert.equal(s.phase, 'auditing');
  s = apply(s, auditResult); assert.equal(s.phase, 'review_required');
  s = apply(s, review); assert.equal(s.phase, 'approved_for_review');
  assert.equal(s.activeRunId, null);
  assert.equal(s.attempts[0].outcome, 'review-ready');
  assert.ok(Object.isFrozen(s.attempts[0]));
  assert.throws(() => apply(s, reserve), denied);
  const old = s;
  s = apply(s, { kind: 'invalidate', ...operator, reason: 'policy-changed', settlementRef: null });
  assert.equal(s.phase, 'blocked'); assert.equal(s.planApproval, null); assert.equal(s.reviewApproval, null);
  assert.equal(old.phase, 'approved_for_review');
});
test('replay idempotent only for byte-equivalent event; rejects out of order or stale revision', () => {
  const { bundle } = catalogFixture('frontend');
  const draft = newExecution(bundle);
  const e = event(draft, approve);
  const s = reduceExecution(draft, e);
  assert.equal(reduceExecution(s, e), s);
  assert.throws(() => reduceExecution(s, { ...e, approvalDigest: '4'.repeat(64) }), denied);
  assert.throws(() => reduceExecution(s, { ...event(s, reserve), sequence: 3 }), denied);
  assert.throws(() => reduceExecution(s, { ...event(s, reserve), planDigest: 'f'.repeat(64) }), denied);
  assert.throws(() => reduceExecution(s, { ...event(s, reserve), previousEventDigest: '1'.repeat(64) }), denied);
  assert.throws(() => apply(draft, reserve), denied);
  const reserved = apply(s, reserve);
  assert.throws(() => apply(reserved, { ...reserve, runId: 'RUN-2', attempt: 2 }), denied);
  assert.throws(() => apply(reserved, { ...dispatch, reservationRef: 'REF-WRONG' }), denied);
});
test('receipt is report only, exact correlation and independent proof required before validation', () => {
  const s = dispatched();
  assert.throws(() => apply(s, { kind: 'record-receipt', ...operator, receipt: { ...receiptFor(s), runId: 'RUN-WRONG' } }), denied);
  assert.throws(() => apply(s, { kind: 'record-receipt', ...operator, receipt: { ...receiptFor(s), planDigest: 'a'.repeat(64) } }), denied);
  const received = apply(s, { kind: 'record-receipt', ...operator, receipt: receiptFor(s) });
  assert.equal(received.phase, 'receipt_received');
  assert.equal(received.attempts[0].manifestDigest, null);
  assert.throws(() => apply(received, { kind: 'begin-validation', ...qa, runId: 'RUN-1', candidate: revision, reservationRef: 'REF-QA-1' }), denied);
  assert.throws(() => apply(received, { kind: 'freeze-candidate', ...supervisor, runId: 'RUN-1',
    candidate: { algorithm: 'sha1', hash: 'c'.repeat(40) }, manifestDigest: digest, terminationRef: 'REF-STOP', settlementRef: 'REF-SETTLE' }), denied);
  const v = validating();
  assert.throws(() => apply(v, { ...validation, actorId: 'ACTOR-0' }), denied);
  const passed = apply(v, validation);
  assert.throws(() => apply(passed, { ...auditStart, actorId: qa.actorId }), denied);
  assert.throws(() => apply(passed, { ...auditStart, reservationRef: 'REF-QA-1' }), denied);
});
test('correction requires explicit decision and failure proof, never self-approval or automatic retry', () => {
  const v = validating();
  const failed = apply(v, { ...validation, outcome: 'fail' });
  assert.equal(failed.phase, 'validating');
  assert.throws(() => apply(failed, validation), denied);
  assert.throws(() => apply(failed, reserve), denied);
  const correction = { kind: 'propose-correction', ...operator, runId: 'RUN-1', candidate: revision,
    findingRef: 'REF-FINDING-1', assessmentDigest: digest, progressRef: 'REF-PROGRESS', settlementRef: 'REF-CLOSED' } as const;
  const proposed = apply(failed, correction);
  assert.equal(proposed.phase, 'correction_proposed'); assert.equal(proposed.activeRunId, null);
  const reserved = apply(proposed, { ...reserve, runId: 'RUN-2', attempt: 2, reservationRef: 'REF-RESERVE-2', dispatchAuthorizationRef: 'REF-DISPATCH-2' });
  assert.equal(reserved.attempts.length, 2);
  assert.throws(() => apply(proposed, reserve), denied);
  assert.throws(() => apply(failed, { ...correction, actorId: qa.actorId }), denied);
  const unknown = apply(v, { ...validation, outcome: 'unknown' });
  assert.throws(() => apply(unknown, correction), denied);
  const critical = apply(v, { ...validation, outcome: 'fail', blockingFindings: 1 });
  assert.throws(() => apply(critical, correction), denied);
});
test('cancellation and unknown retain attempt until supervisor verifies stop and settlement', () => {
  const s = dispatched();
  const k = apply(s, { kind: 'request-cancel', ...operator, reason: 'operator-stop' });
  assert.equal(k.phase, 'cancel_requested'); assert.equal(k.activeRunId, 'RUN-1');
  assert.throws(() => apply(k, { kind: 'record-receipt', ...operator, receipt: receiptFor(s) }), denied);
  assert.throws(() => apply(k, reserve), denied);
  const cancelled = apply(k, { kind: 'confirm-stop', ...supervisor, runId: 'RUN-1', terminationRef: 'REF-STOP', settlementRef: 'REF-SETTLED' });
  assert.equal(cancelled.phase, 'cancelled'); assert.equal(cancelled.activeRunId, null);
  const unknown = apply(k, { kind: 'mark-unknown', ...supervisor, runId: 'RUN-1', reason: 'uncertain' });
  assert.equal(unknown.phase, 'unknown'); assert.equal(unknown.activeRunId, 'RUN-1');
  assert.throws(() => apply(unknown, { kind: 'confirm-stop', ...supervisor, runId: 'RUN-1', terminationRef: 'REF-STOP', settlementRef: 'REF-SETTLED' }), denied);
  const blocked = apply(unknown, { kind: 'reconcile-unknown', ...supervisor, runId: 'RUN-1', terminationRef: 'REF-STOP', settlementRef: 'REF-SETTLED' });
  assert.equal(blocked.phase, 'blocked'); assert.equal(blocked.attempts.length, 1);
});
test('changing plan preserves attempt counters and requires fresh approval; deadline fails closed', () => {
  const { bundle, spec, policy, preimage } = catalogFixture('backend');
  const s = dispatched();
  const unknown = apply(s, { kind: 'mark-unknown', ...supervisor, runId: 'RUN-1', reason: 'uncertain' });
  const blocked = apply(unknown, { kind: 'reconcile-unknown', ...supervisor, runId: 'RUN-1', terminationRef: 'REF-STOP', settlementRef: 'REF-SETTLED' });
  const newPolicy = { ...policy, revision: 2 };
  const replaced = sealPlan(spec, newPolicy, { ...preimage, policy: { ...preimage.policy, revision: 2, digest: policySnapshot(newPolicy).digest } });
  const draft = apply(blocked, { kind: 'replace-plan', ...operator, next: executionBinding(replaced) });
  assert.equal(draft.phase, 'draft'); assert.equal(draft.attempts.length, 1);
  assert.equal(draft.planApproval, null);
  const approved = apply(draft, { ...approve, approvalId: 'APPROVAL-3' });
  assert.throws(() => apply(approved, { ...reserve, runId: 'RUN-2', reservationRef: 'REF-RESERVE-2' }), denied);
  const original = newExecution(bundle);
  assert.throws(() => reduceExecution(original, event(original, approve, '2026-01-01T10:01:00.000Z')), denied);
});

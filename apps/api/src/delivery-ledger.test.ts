import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { catalogFixture } from './delivery/catalog-fixtures';
import { deliveryFixture } from './delivery/fixtures';
import { type ExecutionEventV1, type ExecutionStateV1, executionBinding } from './delivery/execution';
import { applyLedgerTransition, startLedger, type ExecutionLedgerV1, type LedgerOperationV1 } from './delivery/ledger';
import { encodeDraftPlanExchange, PrivateDeliveryStore } from './delivery/private-store';
import { canonicalDeliveryJson, policySnapshot, sealPlan } from './delivery/snapshots';

const at = (second: number) => '2026-01-01T10:00:' + String(second).padStart(2, '0') + '.000Z';
const hash = '3'.repeat(64);
const operator = { channel: 'local-operator', actorId: 'ACTOR-3' } as const;
const supervisor = { channel: 'local-supervisor', actorId: 'ACTOR-4' } as const;
const verifier = { channel: 'local-verifier', actorId: 'ACTOR-1' } as const;
const audit = { channel: 'local-auditor', actorId: 'ACTOR-2' } as const;
const noOp = { kind: 'none' } as const;
const denied = /Ledger admission or correlation denied/;
const revision = { algorithm: 'sha1', hash: 'b'.repeat(40) } as const;
function event(s: ExecutionStateV1, fields: Record<string, unknown>, time = at(s.stateVersion + 1)): ExecutionEventV1 {
  return { schemaVersion: 1, id: 'EVENT-' + (s.stateVersion+1), taskId: s.binding.taskId,
    projectId: s.binding.projectId, specDigest: s.binding.specDigest, planDigest: s.binding.planDigest,
    policyDigest: s.binding.policyDigest, sequence: s.stateVersion+1, expectedStateVersion: s.stateVersion,
    previousEventDigest: s.lastEventDigest, at: time, ...fields } as ExecutionEventV1;
}
const approval = { kind: 'approve-plan', ...operator, approvalId: 'APPROVAL-1', approvalDigest: hash };
const reserve = { kind: 'reserve-attempt', ...operator, runId: 'RUN-1', attempt: 1, reservationRef: 'REF-RESERVE-1',
  dispatchAuthorizationRef: 'REF-DISPATCH-1', implementerActorId: 'ACTOR-0' };
const dispatch = { kind: 'dispatch-manual', ...operator, runId: 'RUN-1', reservationRef: 'REF-RESERVE-1' };
function fixture() {
  const f = catalogFixture('backend');
  // Fictitious ledger arithmetic only; no provider/model/API exists here.
  const budget = { ...f.policy.budget, maxRequests: 8, maxTokens: 100, maxCostMicroUsd: 200 };
  const policy = { ...f.policy, budget };
  const preimage = { ...f.preimage, budget,
    policy: { ...f.preimage.policy, digest: policySnapshot(policy).digest } };
  const bundle = sealPlan(f.spec, policy, preimage);
  const apply = (s: ExecutionLedgerV1, fields: Record<string, unknown>, operation: LedgerOperationV1 = noOp, t?: string) =>
    applyLedgerTransition(s, event(s.execution, fields, t), operation, bundle);
  return { f, bundle, budget, policy, preimage, apply };
}
const maximum = { requests: 3, tokens: 40, costMicroUsd: 80, wallMs: 30_000 };
const reserveOp = { kind: 'reserve', reservationRef: 'REF-RESERVE-1', expectedGeneration: 0, maximum } as const;
const dispatchOp = { kind: 'dispatch', reservationRef: 'REF-RESERVE-1', generation: 1 } as const;
function receiptFor(ledger: ExecutionLedgerV1) {
  const b = ledger.execution.binding;
  const { receipt } = deliveryFixture('backend');
  return { ...receipt, taskId: b.taskId, projectId: b.projectId, runId: 'RUN-1', specDigest: b.specDigest,
    planDigest: b.planDigest, policyDigest: b.policyDigest, base: { ...b.base }, profileId: b.profileId,
    startedAt: at(3), finishedAt: at(4), candidate: { ...revision } };
}

test('reservation is atomic logical prerequisite, lease generation and cumulative limits fail closed', () => {
  const { bundle, apply } = fixture();
  const approved = apply(startLedger(bundle), approval);
  assert.throws(() => apply(approved, reserve), denied);
  assert.throws(() => apply(approved, reserve, { ...reserveOp, maximum: { ...maximum, tokens: 101 } }), denied);
  assert.throws(() => apply(approved, reserve, { ...reserveOp, expectedGeneration: 1 }), denied);
  const reserved = apply(approved, reserve, reserveOp);
  assert.equal(reserved.execution.phase, 'attempt_reserved');
  assert.equal(reserved.generation, 1);
  assert.deepEqual(reserved.retained, maximum);
  assert.throws(() => apply(reserved, dispatch), denied);
  assert.throws(() => apply(reserved, dispatch, { ...dispatchOp, generation: 2 }), denied);
  assert.throws(() => apply(reserved, dispatch, dispatchOp, at(32)), denied);
  let s = apply(reserved, dispatch, dispatchOp);
  s = apply(s, { kind: 'record-receipt', ...operator, receipt: receiptFor(s) });
  const freeze = { kind: 'freeze-candidate', ...supervisor, runId: 'RUN-1', candidate: revision,
    manifestDigest: hash, terminationRef: 'REF-STOP', settlementRef: 'REF-SETTLE' };
  const actual = { requests: 2, tokens: 30, costMicroUsd: 60, wallMs: 2000 };
  assert.throws(() => apply(s, freeze), denied);
  s = apply(s, freeze, { kind: 'settle', reservationRef: 'REF-RESERVE-1', generation: 1, settlementRef: 'REF-SETTLE', actual });
  assert.equal(s.activeReservationRef, null); assert.deepEqual(s.committed, actual);
  const startQa = { kind: 'begin-validation', ...verifier, runId: 'RUN-1', candidate: revision, reservationRef: 'REF-QA' };
  assert.throws(() => apply(s, startQa, { kind: 'reserve', reservationRef: 'REF-QA', expectedGeneration: 1,
    maximum: { requests: 1, tokens: 71, costMicroUsd: 1, wallMs: 1000 } }), denied);
  s = apply(s, startQa, { kind: 'reserve', reservationRef: 'REF-QA', expectedGeneration: 1,
    maximum: { requests: 1, tokens: 40, costMicroUsd: 50, wallMs: 5000 } });
  s = apply(s, { kind: 'record-validation', ...verifier, runId: 'RUN-1', candidate: revision, outcome: 'pass',
    assessmentRef: 'REF-ASSESS', assessmentDigest: hash, blockingFindings: 0, terminationRef: 'REF-QA-STOP', settlementRef: 'REF-QA-SETTLE' },
    { kind: 'settle', reservationRef: 'REF-QA', generation: 2, settlementRef: 'REF-QA-SETTLE',
      actual: { requests: 1, tokens: 20, costMicroUsd: 30, wallMs: 1000 } });
  assert.equal(s.committed.tokens, 50); assert.equal(s.committed.requests, 3);
  assert.throws(() => apply(s, { kind: 'begin-audit', ...audit, runId: 'RUN-1', candidate: revision, reservationRef: 'REF-AUDIT' },
    { kind: 'reserve', reservationRef: 'REF-AUDIT', expectedGeneration: 2, maximum: { requests: 1, tokens: 51, costMicroUsd: 10, wallMs: 1000 } }), denied);
});
test('unknown observations retain reservation, overrun is recorded and reconciliation cannot erase it', () => {
  const { bundle, apply } = fixture();
  let s = apply(startLedger(bundle), approval);
  s = apply(s, reserve, reserveOp); s = apply(s, dispatch, dispatchOp);
  const unknown = { kind: 'mark-unknown', ...supervisor, runId: 'RUN-1', reason: 'uncertain' };
  assert.throws(() => apply(s, unknown), denied);
  s = apply(s, unknown, { kind: 'observe-unknown', reservationRef: 'REF-RESERVE-1', generation: 1,
    observed: { requests: null, tokens: 80, costMicroUsd: null, wallMs: null } });
  assert.equal(s.execution.phase, 'unknown'); assert.equal(s.activeReservationRef, 'REF-RESERVE-1');
  assert.equal(s.retained.tokens, 80); assert.equal(s.retained.requests, 3); assert.ok(s.overrun);
  s = apply(s, unknown, { kind: 'observe-unknown', reservationRef: 'REF-RESERVE-1', generation: 1,
    observed: { requests: 2, tokens: 70, costMicroUsd: null, wallMs: null } });
  assert.equal(s.retained.tokens, 80);
  const reconcile = { kind: 'reconcile-unknown', ...supervisor, runId: 'RUN-1', terminationRef: 'REF-STOP', settlementRef: 'REF-SETTLE' };
  assert.throws(() => apply(s, reconcile, { kind: 'settle', reservationRef: 'REF-RESERVE-1', generation: 1,
    settlementRef: 'REF-SETTLE', actual: { requests: 2, tokens: 70, costMicroUsd: 100, wallMs: 2000 } }), denied);
  s = apply(s, reconcile, { kind: 'settle', reservationRef: 'REF-RESERVE-1', generation: 1,
    settlementRef: 'REF-SETTLE', actual: { requests: 2, tokens: 82, costMicroUsd: 120, wallMs: 2000 } });
  assert.equal(s.execution.phase, 'blocked'); assert.equal(s.committed.tokens, 82); assert.ok(s.overrun);
  assert.equal(s.activeReservationRef, null);
});
test('unknown ceiling cannot reserve, replacement plan cannot reset known spend or counters', () => {
  const { f, bundle, policy, preimage, apply } = fixture();
  const budget = { ...policy.budget, maxTokens: null };
  const p = { ...policy, budget };
  const u = sealPlan(f.spec, p, { ...preimage, budget, policy: { ...preimage.policy, digest: policySnapshot(p).digest } });
  const incomplete = applyLedgerTransition(startLedger(u), event(startLedger(u).execution, approval), noOp, u);
  assert.throws(() => applyLedgerTransition(incomplete, event(incomplete.execution, reserve), reserveOp, u), denied);
  let s = apply(startLedger(bundle), approval); s = apply(s, reserve, reserveOp); s = apply(s, dispatch, dispatchOp);
  s = apply(s, { kind: 'request-cancel', ...operator, reason: 'policy-changed' });
  s = apply(s, { kind: 'confirm-stop', ...supervisor, runId: 'RUN-1', terminationRef: 'REF-STOP', settlementRef: 'REF-SETTLE' },
    { kind: 'settle', reservationRef: 'REF-RESERVE-1', generation: 1, settlementRef: 'REF-SETTLE',
      actual: { requests: 2, tokens: 30, costMicroUsd: 60, wallMs: 2000 } });
  const smallerPolicy = { ...policy, revision: 2, budget: { ...policy.budget, maxTokens: 20 } };
  const smaller = sealPlan(f.spec, smallerPolicy, { ...preimage, budget: smallerPolicy.budget,
    policy: { ...preimage.policy, revision: 2, digest: policySnapshot(smallerPolicy).digest } });
  assert.throws(() => applyLedgerTransition(s, event(s.execution, { kind: 'replace-plan', ...operator, next: executionBinding(smaller) }),
    noOp, bundle, smaller), denied);
  const samePolicy = { ...policy, revision: 2 };
  const replacement = sealPlan(f.spec, samePolicy, { ...preimage, policy: { ...preimage.policy, revision: 2, digest: policySnapshot(samePolicy).digest } });
  s = applyLedgerTransition(s, event(s.execution, { kind: 'replace-plan', ...operator, next: executionBinding(replacement) }), noOp, bundle, replacement);
  assert.equal(s.committed.tokens, 30); assert.equal(s.execution.attempts.length, 1); assert.equal(s.generation, 1);
});
function localStore() {
  const parent = mkdtempSync(join(tmpdir(), 'di-ledger-fixture-'));
  const options = { dataRoot: join(parent, 'data'), authorityRoot: join(parent, 'authority') };
  mkdirSync(options.dataRoot, { mode: 0o700 }); mkdirSync(options.authorityRoot, { mode: 0o700 });
  const store = new PrivateDeliveryStore(options);
  const { f, bundle } = fixture();
  const trusted = { catalog: f.catalog, roster: f.roster };
  const { taskId, planDigest } = bundle.plan;
  store.importPlan(encodeDraftPlanExchange(bundle), f.catalog);
  const record = store.decide(taskId, planDigest, trusted, { ...operator, roleId: 'ROLE-OPERATOR',
    id: 'APPROVAL-1', at: at(0), decision: 'approved' });
  let ledger = store.initExecution(taskId, planDigest);
  ledger = store.commitExecution(event(ledger.execution, { ...approval, approvalDigest: record.approvalDigest }), noOp, trusted);
  return { parent, options, store, f, bundle, trusted, ledger, cleanup: () => rmSync(parent, { recursive: true, force: true }) };
}
test('durable store replays the same execution/reservation record after restart, without relaunch or double charge', () => {
  const s = localStore();
  try {
    const e = event(s.ledger.execution, reserve);
    const reserved = s.store.commitExecution(e, reserveOp, s.trusted);
    const reopened = new PrivateDeliveryStore(s.options);
    assert.deepEqual(reopened.readExecution(s.bundle.plan.taskId), reserved);
    assert.deepEqual(reopened.commitExecution(e, reserveOp, s.trusted), reserved);
    assert.throws(() => reopened.commitExecution(e, { ...reserveOp, maximum: { ...maximum, tokens: 41 } }, s.trusted), /conflict/);
    const dispatched = reopened.commitExecution(event(reserved.execution, dispatch), dispatchOp, s.trusted);
    const receipt = receiptFor(dispatched);
    const report = event(dispatched.execution, { kind: 'record-receipt', ...operator, receipt });
    assert.throws(() => reopened.commitExecution(report, noOp, s.trusted), /conflict/);
    reopened.importReceipt(Buffer.from(canonicalDeliveryJson(receipt), 'utf8'));
    const received = reopened.commitExecution(report, noOp, s.trusted);
    assert.equal(received.execution.phase, 'receipt_received');
    const names = readdirSync(s.options.authorityRoot).filter((n) => n.startsWith('execution.'));
    assert.equal(names.length, 5); // start, approval, reserve, dispatch, receipt
    assert.equal(reopened.readExecution(s.bundle.plan.taskId).retained.tokens, 40);
    assert.throws(() => reopened.initExecution(s.bundle.plan.taskId, 'a'.repeat(64)), /Unknown stored/);
    const gap = names.sort()[2];
    rmSync(join(s.options.authorityRoot, gap));
    assert.throws(() => reopened.readExecution(s.bundle.plan.taskId), /conflict/);
  } finally { s.cleanup(); }
});
test('two actual processes cannot reserve different attempts on the same journal version', async () => {
  const s = localStore();
  try {
    const path = join(s.parent, 'synthetic-request.json');
    const e = event(s.ledger.execution, reserve);
    writeFileSync(path, JSON.stringify({ options: s.options, trusted: s.trusted, event: e, operation: reserveOp }), { mode: 0o600 });
    const runner = "const fs=require('node:fs');const {PrivateDeliveryStore}=require('./src/delivery/private-store.ts');const input=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); if(process.argv[2]==='2'){input.event.id='EVENT-RIVAL';input.event.runId='RUN-RIVAL';input.event.reservationRef='REF-RIVAL';input.event.dispatchAuthorizationRef='REF-AUTH-RIVAL';input.operation.reservationRef='REF-RIVAL'};try{const result=new PrivateDeliveryStore(input.options).commitExecution(input.event,input.operation,input.trusted);process.stdout.write(result.activeReservationRef)}catch{process.exitCode=2}";
    const run = promisify(execFile);
    const results = await Promise.allSettled(['1','2'].map((n) => run(process.execPath, ['--import','tsx','--eval',runner,path,n],
      { cwd: join(__dirname, '..'), timeout: 15_000 })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const ledger = s.store.readExecution(s.bundle.plan.taskId);
    assert.equal(ledger.execution.attempts.length, 1); assert.equal(ledger.generation, 1);
    assert.equal(ledger.reservations.length, 1); assert.equal(ledger.retained.tokens, 40);
  } finally { s.cleanup(); }
});

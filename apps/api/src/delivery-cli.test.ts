import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deliveryFixture } from './delivery/fixtures';
import type { TaskPlanV1 } from './delivery/contracts';

const cwd = join(__dirname, '..');
const baseEnvironment = { ...process.env, DI_DELIVERY_DATA_DIR: '', DI_DELIVERY_AUTHORITY_DIR: '', DI_DELIVERY_PROJECT_ROOT: undefined };
function cli(args: string[], input?: unknown, env = baseEnvironment) {
  const result = spawnSync(process.execPath, ['--import','tsx','src/delivery-cli.ts',...args], {
    cwd, env, encoding: 'utf8', timeout: 20_000,
    input: input === undefined ? undefined : JSON.stringify(input),
  });
  assert.ifError(result.error);
  return result;
}
function ok(args: string[], input?: unknown, env = baseEnvironment) {
  const result = cli(args, input, env);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function fails(args: string[], input?: unknown, env = baseEnvironment) {
  const result = cli(args, input, env);
  assert.equal(result.status, 1, result.stdout);
  assert.equal(JSON.parse(result.stderr).status, 'error');
  return result.stderr;
}
function setup(profile: 'frontend' | 'backend') {
  const parent = mkdtempSync(join(tmpdir(), 'di-cli-fixture-'));
  const data = join(parent, 'data'), authority = join(parent, 'authority');
  mkdirSync(data, { mode: 0o700 }); mkdirSync(authority, { mode: 0o700 });
  const env = { ...baseEnvironment, DI_DELIVERY_DATA_DIR: data, DI_DELIVERY_AUTHORITY_DIR: authority };
  const fixture = ok(['fixture','--profile',profile]);
  writeFileSync(join(authority,'catalog.json'), JSON.stringify(fixture.catalog,null,2), { mode: 0o600 });
  writeFileSync(join(authority,'roster.json'), JSON.stringify(fixture.roster,null,2), { mode: 0o600 });
  const plan = fixture.draftPlan.plan as TaskPlanV1;
  const task = ['--task',plan.taskId], binding = ['--plan',plan.planDigest];
  const operator = [...task,'--actor','ACTOR-3','--confirm',plan.planDigest,'--execute'];
  const supervisor = [...task,'--actor','ACTOR-4','--confirm',plan.planDigest,'--execute'];
  const run = 'RUN-CLI-1';
  const zero = ['--requests','0','--tokens','0','--cost-microusd','0'];
  return { parent, data, authority, fixture, env, plan, task, binding, operator, supervisor, run, zero,
    cleanup: () => rmSync(parent, { recursive:true, force:true }) };
}
test('default preview is safe without config and rejects unknown/unconfirmed commands', () => {
  assert.equal(ok([]).status,'preview');
  assert.equal(ok(['--help']).execution,false);
  assert.equal(ok(['fixture','--profile','frontend']).status,'synthetic-only');
  fails(['import-plan'], {});
  fails(['approve-review','--execute']);
  fails(['fixture','--profile','backend','--profile','frontend']);
  fails(['fixture','--profile','backend','--execute']);
});
test('real CLI FE and BE sequence reaches validation pending offline with explicit approval and reported receipt', () => {
  for (const profile of ['frontend','backend'] as const) {
    const s = setup(profile);
    try {
      const { fixture, env, plan, task, binding, operator, supervisor, run, zero } = s;
      assert.equal(ok(['validate-plan'],fixture.draftPlan,env).status,'valid-draft');
      assert.deepEqual(readdirSync(s.data),[]);
      fails(['import-plan'],fixture.draftPlan,env);
      assert.equal(ok(['import-plan','--execute'],fixture.draftPlan,env).status,'created');
      assert.equal(ok(['import-plan','--execute'],fixture.draftPlan,env).status,'unchanged');
      assert.equal(ok(['init',...task,...binding,'--execute'],undefined,env).phase,'draft');
      fails(['export-plan',...task,...binding],undefined,env);
      fails(['approve-plan',...task,...binding,'--actor','ACTOR-3','--confirm','0'.repeat(64),'--execute'],undefined,env);
      assert.equal(ok(['approve-plan',...operator,...binding],undefined,env).phase,'plan_approved');
      const repeat = ok(['approve-plan',...operator,...binding],undefined,env);
      assert.equal(repeat.stateVersion,1);
      const exported = ok(['export-plan',...task,...binding],undefined,env);
      assert.equal(exported.plan.planDigest,plan.planDigest);
      assert.equal('approval' in exported,false);
      fails(['record-dispatch',...operator],undefined,env);
      const reserved = ok(['reserve-attempt',...operator,'--implementer','ACTOR-0','--run',run,...zero,'--wall-ms','60000'],undefined,env);
      assert.equal(reserved.phase,'attempt_reserved');
      assert.equal(reserved.activeLease.generation,1);
      assert.equal(reserved.retained.wallMs,60000);
      assert.equal(ok(['record-dispatch',...operator],undefined,env).phase,'dispatched_manually');
      const { receipt } = deliveryFixture(profile);
      const current = new Date().toISOString();
      Object.assign(receipt,{ taskId:plan.taskId, projectId:plan.projectId, runId:run,
        specDigest:plan.specDigest, planDigest:plan.planDigest, policyDigest:plan.policy.digest,
        base:plan.base, profileId:plan.profileId, startedAt:current, finishedAt:current });
      const report = ok(['import-receipt','--execute'],receipt,env);
      assert.equal(report.source,'reported');
      assert.equal(ok(['status',...task],undefined,env).phase,'dispatched_manually');
      assert.equal(ok(['record-receipt',...operator,'--run',run],undefined,env).phase,'receipt_received');
      const pending = ok(['record-candidate',...supervisor,'--manifest-digest','4'.repeat(64),
        '--termination-ref','REF-FIXTURE-STOP','--settlement-ref','REF-FIXTURE-SETTLE',...zero,'--wall-ms','1000'],undefined,env);
      assert.equal(pending.phase,'validation_pending');
      assert.equal(pending.committed.tokens,0);
      assert.equal(pending.activeLease,null);
      assert.equal(pending.verification,'not-certified-by-cli');
      const reportView=ok(['report',...task],undefined,env);
      assert.equal(reportView.phase,'validation_pending');
      assert.equal(reportView.humanAcceptance.state,'not-recorded');
      assert.equal(reportView.matrix.state,'independent-evidence-not-reconstructed');
      assert.ok(reportView.matrix.gates.every((g:{verifiedCases:unknown;outcome:string})=>g.verifiedCases===null&&g.outcome==='not-run'));
      assert.equal(reportView.audit.state,'not-run');
      assert.equal(reportView.timing.humanKnownUnionMs,null);
      assert.equal(reportView.resources.completedTotal.tokens,0);
      assert.deepEqual(reportView.metrics.rows,[]);
      assert.equal(ok(['report',...task,'--observations','stdin'],{schemaVersion:1,metricSnapshots:[],metricPresence:[],conflictingSourceKeys:[],intervals:[]},env).phase,'validation_pending');
      fails(['report',...task,'--execute'],undefined,env);
      assert.equal(ok(['status',...task],undefined,env).stateVersion,pending.stateVersion);
      fails(['approve-review',...operator],undefined,env);
      const revoked = ok(['revoke-plan',...operator,...binding],undefined,env);
      assert.equal(revoked.phase,'blocked');
      fails(['export-plan',...task,...binding],undefined,env);
    } finally { s.cleanup(); }
  }
});
test('cancellation and unknown keep reservations until explicit supervisor reconciliation; config failures do not leak paths', () => {
  const s = setup('backend');
  try {
    const { env, fixture, task, binding, operator, supervisor, zero } = s;
    ok(['import-plan','--execute'],fixture.draftPlan,env);
    ok(['init',...task,...binding,'--execute'],undefined,env);
    ok(['approve-plan',...operator,...binding],undefined,env);
    ok(['reserve-attempt',...operator,'--implementer','ACTOR-0','--run','RUN-STOP',...zero,'--wall-ms','60000'],undefined,env);
    const stop = ok(['request-cancel',...operator],undefined,env);
    assert.equal(stop.phase,'cancel_requested'); assert.equal(stop.retained.wallMs,60000);
    const unknown = ok(['mark-unknown',...supervisor],undefined,env);
    assert.equal(unknown.phase,'unknown'); assert.equal(unknown.activeLease.observed.tokens,null);
    assert.equal(ok(['report',...task],undefined,env).resources.completedTotal,null);
    fails(['confirm-stop',...supervisor,'--termination-ref','REF-STOP','--settlement-ref','REF-SETTLE',...zero,'--wall-ms','1000'],undefined,env);
    const blocked = ok(['reconcile-unknown',...supervisor,'--termination-ref','REF-STOP','--settlement-ref','REF-SETTLE',...zero,'--wall-ms','1000'],undefined,env);
    assert.equal(blocked.phase,'blocked'); assert.equal(blocked.activeLease,null); assert.equal(blocked.attempts,1);
    chmodSync(join(s.authority,'catalog.json'),0o644);
    const msg = fails(['status',...task],undefined,env);
    assert.ok(!msg.includes(s.parent));
  } finally { s.cleanup(); }
});

test('offline task-link rebuild copies into a new empty private directory without touching source', () => {
  const parent = mkdtempSync(join(tmpdir(), 'di-task-link-cli-'));
  const source = join(parent, 'source'), destination = join(parent, 'destination');
  mkdirSync(source, { mode: 0o700 }); mkdirSync(destination, { mode: 0o700 });
  try {
    const args = ['task-link-rebuild', '--source', source, '--destination', destination,
      '--confirm', 'rebuild-task-usage-link-offline'];
    fails(args);
    fails(['task-link-rebuild', '--source', source, '--destination', destination,
      '--confirm', 'wrong', '--execute']);
    const result = ok([...args, '--execute']);
    assert.deepEqual(result, {
      status: 'rebuilt', sourcePreserved: true, action: 'copied-clean', revision: null, sequence: 0,
    });
    assert.deepEqual(readdirSync(source), []);
    writeFileSync(join(source, 'unknown.txt'), 'fixture', { mode: 0o600 });
    fails([...args, '--execute']);
    assert.equal(readdirSync(source).includes('unknown.txt'), true);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});
test('offline synthetic benchmark CLI has a predeclared 2 x 2 design, no authority or gains',()=>{
  const view=ok(['benchmark-fixture']);
  assert.deepEqual(view.summary.predeclaredOrder,view.declaration.order);
  assert.equal(view.results.length,4);
  assert.equal(view.summary.modelCalls,0);
  assert.equal(view.summary.realHumanAcceptance,false);
  assert.equal(view.summary.realPerformanceClaim,false);
  assert.equal(view.summary.completeCoverage,false);
  assert.ok(view.summary.rows.every((r:{humanKnownUnionMs:number;activeKnownUnionMs:number})=>r.humanKnownUnionMs===7000&&r.activeKnownUnionMs===6000));
  assert.deepEqual(view.summary.arms.map((a:{costPerFixtureAccepted:unknown})=>a.costPerFixtureAccepted),
    [{numeratorMicroUsd:5,denominator:1},{numeratorMicroUsd:5,denominator:1}]);
  fails(['benchmark-fixture','--execute']);
  const pilot=ok(['pilot-preparation']);
  assert.equal(pilot.decision,'no-go');
  assert.equal(pilot.realCalls,0);
  assert.ok(Object.values(pilot.budget).every(x=>x===null));
  fails(['pilot-preparation','--execute']);
  const relay=ok(['relay-fixture']);
  assert.equal(relay.realCommunication,false);
  assert.equal(relay.localActivationRequired,true);
  assert.deepEqual(relay.records.map((r:{kind:string})=>r.kind),['question','response','ack']);
  fails(['relay-fixture','--execute']);
});

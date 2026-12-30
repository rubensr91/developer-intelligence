import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dogfoodCheck, dogfoodChecks, dogfoodRuntimes } from './delivery/dogfood';
import { dogfoodTraceReport, type DogfoodObservation } from './delivery/dogfood-trace';
import { dogfoodReview, prepareDogfoodTrustedDraft } from './delivery/dogfood-review';
import { catalogFixture } from './delivery/catalog-fixtures';
import { catalogDigest } from './delivery/catalog';
import { captureGitManifest } from './delivery/git-manifest';
import { newExecution, reduceExecution, type ExecutionStateV1 } from './delivery/execution';

const git=(repo:string,...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=example@example.invalid',...args],{cwd:repo,encoding:'utf8',
  env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim();
function fixture(scopePath='.github/di-change-scope.json'){
  const root=mkdtempSync(join(tmpdir(),'di-trace-'));git(root,'init','--object-format=sha1','-q');
  mkdirSync(join(root,'.github'));mkdirSync(join(root,'apps'));
  writeFileSync(join(root,'apps/example.ts'),'export const example=1;\n');git(root,'add','.');git(root,'commit','-qm','base fixture');
  const base=git(root,'rev-parse','HEAD');
  const declaration={schemaVersion:1,taskId:'TASK-DI-128',base:{algorithm:'sha1',hash:base},allowedPrefixes:[scopePath,'apps/example.ts'],sensitivePrefixes:['.github'],
    trace:{revision:1,objective:'Fixture exact task report',requirements:[{id:'REQ-FIXTURE',statement:'Observe a real local fixture change',
      criteria:[{id:'AC-FIXTURE',expected:'Scope and test outcomes are correlated',checks:['scope','test'],paths:[scopePath,'apps/example.ts']}]}]}};
  mkdirSync(join(root,scopePath,'..'),{recursive:true});
  const writeScope=(value:unknown)=>writeFileSync(join(root,scopePath),JSON.stringify(value));
  writeScope(declaration);writeFileSync(join(root,'apps/example.ts'),'export const example=2;\n');
  const commit=()=>{git(root,'add','.');git(root,'commit','-qm','candidate fixture');return git(root,'rev-parse','HEAD');};
  const candidate=commit(),manifest=dogfoodCheck(root,base,candidate,candidate);
  return {root,base,candidate,manifest,writeScope,declaration,commit,clean:()=>rmSync(root,{recursive:true,force:true})};
}
type Check=ReturnType<typeof dogfoodCheck>;
function observation(m:Check,runtime:typeof dogfoodRuntimes[number],check:'pass'|'fail'|'unknown'|'not-run'='pass'):DogfoodObservation{
  const statuses=Object.fromEntries(dogfoodChecks.map(n=>[n,n==='test'?check:'pass'])) as DogfoodObservation['checks'];
  return {schemaVersion:1,source:'github-actions-step-outcomes',revision:{base:m.manifest.base.hash,head:m.head.hash,candidate:m.manifest.candidate.hash},taskId:m.manifest.taskId,
    manifestDigest:m.manifest.manifestDigest,specDigest:m.manifest.specDigest,planDigest:m.manifest.planDigest,
    scopeAuthority:'candidate-declared-not-approved',checks:statuses,overall:check==='pass'?'pass':check==='fail'?'fail':'incomplete',
    runtime,usage:{tokens:null,costUsd:null,coverage:'none'},independentQA:false,executionAuthorized:false,acceptance:'not-recorded'};
}
test('exact manifest and declared requirements map to CI observations, not independent acceptance',()=>{
  const f=fixture();try{
    const rows=dogfoodRuntimes.map(r=>observation(f.manifest,r));
    const input={manifest:f.manifest,observations:rows};
    const report=dogfoodTraceReport(input);
    assert.equal(report.observedOutcome,'pass');assert.equal(report.criteria[0].observedGateOutcome,'pass');assert.equal(report.changes.length,2);
    assert.ok(report.changes.every(m=>m.criterionIds.includes('AC-FIXTURE')));
    assert.equal(report.independentQA,false);assert.equal(report.humanAcceptance,'not-recorded');assert.equal(report.usage.tokens,null);assert.equal(report.rework.observedPriorFailures,null);
    assert.equal(dogfoodTraceReport({...input,observations:[rows[0]]}).observedOutcome,'incomplete');
    assert.equal(dogfoodTraceReport({...input,observations:[rows[0],observation(f.manifest,dogfoodRuntimes[1],'fail')]}).observedOutcome,'fail');
    assert.equal(dogfoodTraceReport({...input,observations:[...rows,rows[0]]}).coverage.observedRuntimes,3);
    const cli=spawnSync(process.execPath,['--import','tsx','src/delivery-cli.ts','trace-report'],{cwd:join(__dirname,'..'),encoding:'utf8',input:JSON.stringify(input)});
    assert.equal(cli.status,0,cli.stderr);assert.deepEqual(JSON.parse(cli.stdout),report);
  }finally{f.clean();}
});
test('foreign, conflicting and tampered artifacts, missing mappings, and stale rework are rejected',()=>{
  const f=fixture();try{
    const row=observation(f.manifest,dogfoodRuntimes[0]),input={manifest:f.manifest,observations:[row]};
    assert.throws(()=>dogfoodTraceReport({...input,observations:[{...row,planDigest:'a'.repeat(64)}]}));
    assert.throws(()=>dogfoodTraceReport({...input,observations:[row,observation(f.manifest,dogfoodRuntimes[0],'fail')]}));
    assert.throws(()=>dogfoodTraceReport({...input,manifest:{...f.manifest,declaredLinks:[]}}));
    assert.throws(()=>dogfoodTraceReport({...input,prior:[input]}));
    // A prior failed candidate of the same predeclared plan is visible as
    // observed rework; no historical coverage or token/cost is invented.
    writeFileSync(join(f.root,'apps/example.ts'),'export const example=3;\n');const next=f.commit();
    const newer=dogfoodCheck(f.root,f.base,next,next);
    const report=dogfoodTraceReport({manifest:newer,observations:dogfoodRuntimes.map(r=>observation(newer,r)),
      prior:[{manifest:f.manifest,observations:[observation(f.manifest,dogfoodRuntimes[0],'fail')]}]});
    assert.equal(report.rework.observedCandidates,2);assert.equal(report.rework.observedPriorFailures,1);
    const broken=structuredClone(f.declaration);broken.trace.requirements[0].criteria[0].paths=['apps/example.ts'];
    f.writeScope(broken);const bad=f.commit();assert.throws(()=>dogfoodCheck(f.root,f.base,bad,bad));
  }finally{f.clean();}
});
function trustedFixture(f:ReturnType<typeof fixture>){
  const draft=f.manifest.draftPlan!,cat=catalogFixture('backend');
  const roles=cat.catalog.roles.map(r=>structuredClone(r));
  const otherGates=cat.bundle.plan.gates.filter(g=>['privacy','review','architecture'].includes(g.kind)).map(g=>structuredClone(g));
  const gates=[...structuredClone(draft.plan.gates),...otherGates];
  const catalog={...cat.catalog,roles,profiles:structuredClone(cat.catalog.profiles),
    recipes:gates.map(g=>({...g.recipe,gateKind:g.kind})),oracles:gates.map(g=>({...g.oracle}))};
  const budget={...draft.plan.budget,expiresAt:'2099-01-01T00:00:00.000Z',maxTaskWallMs:3600000,maxAttemptWallMs:1200000};
  const policy={...structuredClone(draft.policy),catalogDigest:catalogDigest(catalog),actorRosterDigest:cat.policy.actorRosterDigest,
    allowedProfileIds:[cat.bundle.plan.profileId],allowedRoleIds:roles.map(r=>r.id),
    roleScopes:roles.map(r=>({roleId:r.id,readPrefixes:[...draft.plan.scope.allowedPrefixes],writePrefixes:r.id==='ROLE-IMPLEMENTER'?[...draft.plan.scope.allowedPrefixes]:[]})),
    gates,mandatoryGateIds:gates.map(g=>g.id),budget};
  const trusted={catalog,roster:cat.roster};
  const bundle=prepareDogfoodTrustedDraft({scope:f.declaration,policy,profileId:cat.bundle.plan.profileId,roleIds:roles.map(r=>r.id)},trusted);
  assert.throws(()=>prepareDogfoodTrustedDraft({scope:f.declaration,policy:{...policy,actorRosterDigest:'a'.repeat(64)},profileId:cat.bundle.plan.profileId,roleIds:roles.map(r=>r.id)},trusted));
  const manifest=captureGitManifest(bundle,{id:bundle.plan.projectId,checkout:f.root},f.manifest.manifest.candidate);
  const at=(s:number)=>'2026-01-01T10:00:'+String(s).padStart(2,'0')+'.000Z';
  let state=newExecution(bundle);
  const apply=(fields:Record<string,unknown>)=>{const b=state.binding;state=reduceExecution(state,{schemaVersion:1,id:'EVENT-'+(state.stateVersion+1),
    taskId:b.taskId,projectId:b.projectId,specDigest:b.specDigest,planDigest:b.planDigest,policyDigest:b.policyDigest,
    sequence:state.stateVersion+1,expectedStateVersion:state.stateVersion,previousEventDigest:state.lastEventDigest,at:at(state.stateVersion+1),...fields});};
  apply({kind:'approve-plan',channel:'local-operator',actorId:'ACTOR-3',approvalId:'APPROVAL-1',approvalDigest:'b'.repeat(64)});
  apply({kind:'reserve-attempt',channel:'local-operator',actorId:'ACTOR-3',runId:'RUN-1',attempt:1,reservationRef:'REF-RESERVE',dispatchAuthorizationRef:'REF-AUTH',implementerActorId:'ACTOR-0'});
  apply({kind:'dispatch-manual',channel:'local-operator',actorId:'ACTOR-3',runId:'RUN-1',reservationRef:'REF-RESERVE'});
  const p=bundle.plan;
  apply({kind:'record-receipt',channel:'local-operator',actorId:'ACTOR-3',receipt:{schemaVersion:1,taskId:p.taskId,projectId:p.projectId,runId:'RUN-1',attempt:1,
    specDigest:p.specDigest,planDigest:p.planDigest,policyDigest:p.policy.digest,base:{...p.base},candidate:{...manifest.candidate},
    adapterId:'ADAPTER-MANUAL',adapterVersion:'1.0.0',profileId:p.profileId,startedAt:at(3),finishedAt:at(4),status:'completed',evidenceIds:[],metricsRefs:[]}});
  apply({kind:'freeze-candidate',channel:'local-supervisor',actorId:'ACTOR-4',runId:'RUN-1',candidate:manifest.candidate,manifestDigest:manifest.manifestDigest,
    terminationRef:'REF-STOP',settlementRef:'REF-SETTLE'});
  return {bundle,state:state as ExecutionStateV1,trusted,at};
}
test('local B1 review preview and exact confirmation require trusted separate actor; only CI-step corroboration',()=>{
  const f=fixture();try{
    const t=trustedFixture(f);
    const input={trace:{manifest:f.manifest,observations:[observation(f.manifest,dogfoodRuntimes[0])]},
      authority:{actorId:'ACTOR-1',roleId:'ROLE-QA',proofRef:'REF-FIXTURE-REVIEW',at:t.at(15)},selected:[{check:'test',runtime:dogfoodRuntimes[0]}],confirmLinks:true};
    const args=[t.bundle,t.state,t.trusted,f.root,input] as const;
    const preview=dogfoodReview(...args);
    assert.equal(preview.status,'review-preview');assert.equal(preview.independentQA,false);
    assert.throws(()=>dogfoodReview(...args,'0'.repeat(64)));
    const verified=dogfoodReview(...args,preview.reviewDigest);
    assert.equal(verified.status,'corroborated-ci-steps');assert.equal(verified.independentQA,false);assert.equal(verified.humanAcceptance,'not-recorded');
    if(!('matrix' in verified))throw new Error('Expected B1 matrix');
    assert.equal(verified.matrix.gateResults.find(g=>g.id==='GT-TEST')?.slots[0].outcome,'pass');
    assert.notEqual(verified.matrix.requiredOutcome,'pass');
    assert.throws(()=>dogfoodReview(t.bundle,t.state,t.trusted,f.root,{...input,authority:{...input.authority,actorId:'ACTOR-0'}}));
    assert.throws(()=>dogfoodReview(t.bundle,t.state,t.trusted,f.root,{...input,authority:{...input.authority,actorId:'ACTOR-3'}}));
    assert.throws(()=>dogfoodReview(t.bundle,t.state,t.trusted,f.root,{...input,selected:[{check:'secrets',runtime:dogfoodRuntimes[0]}]}));
    assert.throws(()=>dogfoodReview(t.bundle,newExecution(t.bundle),t.trusted,f.root,input));
  }finally{f.clean();}
});

test('independent manifest trace binds path and digest without changing observation schema',()=>{
  const path='.github/di-scopes/TASK-DI-128/DEL-TRACE.json';
  const f=fixture(path);try{
    const input={manifest:f.manifest,observations:dogfoodRuntimes.map(r=>observation(f.manifest,r))};
    const report=dogfoodTraceReport(input);
    assert.equal(report.observedOutcome,'pass');
    assert.ok(report.changes.some(c=>c.path===path));
    assert.equal(report.executionAuthorized,false);
    assert.equal(report.usage.tokens,null);
    assert.throws(()=>dogfoodTraceReport({...input,manifest:{...f.manifest,scope:{...f.manifest.scope,
      allowedPrefixes:['.github/di-scopes/TASK-DI-128/DEL-OTHER.json','apps/example.ts']}}}));
  }finally{f.clean();}
});

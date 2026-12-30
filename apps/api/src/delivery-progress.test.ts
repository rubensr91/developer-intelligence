import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { qualityFixture } from './delivery/quality-fixtures';
import { sealPlan,policySnapshot,deliveryDigest } from './delivery/snapshots';
import { captureGitManifest } from './delivery/git-manifest';
import { applyLedgerTransition,startLedger,type ExecutionLedgerV1,type LedgerOperationV1 } from './delivery/ledger';
import { type EvidenceRefV1 } from './delivery/contracts';
import { parseExecutionEvent } from './delivery/execution';
import { corroborateLocalEvidence,corroborateChangeLinks } from './delivery/quality';
import { observeProgress,assessCorrection,assertCorrectionDecision,type ProgressObservationV1 } from './delivery/progress';
import { deliveryReport } from './delivery/report';
const git=(repo:string,...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=example@example.invalid',...args],{cwd:repo,encoding:'utf8',
  env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim();
const at=(s:number)=>new Date(Date.parse('2026-01-01T10:00:00.000Z')+s*1000).toISOString();
const op={channel:'local-operator',actorId:'ACTOR-3'};
const supervisor={channel:'local-supervisor',actorId:'ACTOR-4'};
const qa={channel:'local-verifier',actorId:'ACTOR-1'};
const maximum={requests:0,tokens:0,costMicroUsd:0,wallMs:10_000};
const actual={...maximum,wallMs:1000};
function fixture(){
  const repo=mkdtempSync(join(tmpdir(),'di-progress-'));git(repo,'init','--object-format=sha1','-q');
  mkdirSync(join(repo,'src/app'),{recursive:true});const path=join(repo,'src/app/example.ts');
  writeFileSync(path,'// base\n');git(repo,'add','.');git(repo,'commit','-qm','base');
  const base={algorithm:'sha1' as const,hash:git(repo,'rev-parse','HEAD')};
  const f=qualityFixture('backend',base);
  const budget={...f.policy.budget,maxAttempts:4,expiresAt:at(300)};
  const policy={...f.policy,budget};
  const bundle=sealPlan(f.spec,policy,{...f.preimage,base,budget,gates:policy.gates,policy:{...f.bundle.plan.policy,digest:policySnapshot(policy).digest}});
  const trusted={catalog:f.catalog,roster:f.roster},p=bundle.plan;
  let ledger=startLedger(bundle);const history:ProgressObservationV1[]=[];
  const event=(fields:Record<string,unknown>)=>{
    const s=ledger.execution;
    return parseExecutionEvent({schemaVersion:1,id:'EVENT-'+(s.stateVersion+1),taskId:p.taskId,projectId:p.projectId,specDigest:p.specDigest,
      planDigest:p.planDigest,policyDigest:p.policy.digest,sequence:s.stateVersion+1,expectedStateVersion:s.stateVersion,previousEventDigest:s.lastEventDigest,
      at:at(s.stateVersion+1),...fields});
  };
  const apply=(fields:Record<string,unknown>,operation:LedgerOperationV1={kind:'none'})=>{
    ledger=applyLedgerTransition(ledger,event(fields),operation,bundle);return ledger;
  };
  apply({kind:'approve-plan',...op,approvalId:'APPROVAL-1',approvalDigest:'a'.repeat(64)});
  function candidate(text:string,partial=false){
    writeFileSync(path,text);git(repo,'add','.');git(repo,'commit','--allow-empty','-qm','candidate');
    const revision={algorithm:'sha1' as const,hash:git(repo,'rev-parse','HEAD')};
    const manifest=captureGitManifest(bundle,{id:p.projectId,checkout:repo},revision);
    const attempt=ledger.execution.attempts.length+1,runId='RUN-'+attempt,reservationRef='REF-IMPL-'+attempt,qaRef='REF-QA-'+attempt;
    const reserve=(ref:string)=>({kind:'reserve' as const,reservationRef:ref,expectedGeneration:ledger.generation,maximum});
    const settle=(ref:string,settlementRef:string)=>({kind:'settle' as const,reservationRef:ref,generation:ledger.generation,settlementRef,actual});
    apply({kind:'reserve-attempt',...op,runId,attempt,reservationRef,dispatchAuthorizationRef:'REF-AUTH-'+attempt,implementerActorId:'ACTOR-0'},reserve(reservationRef));
    apply({kind:'dispatch-manual',...op,runId,reservationRef},{kind:'dispatch',reservationRef,generation:ledger.generation});
    const now=ledger.execution.stateVersion;
    apply({kind:'record-receipt',...op,receipt:{schemaVersion:1,taskId:p.taskId,projectId:p.projectId,runId,attempt,specDigest:p.specDigest,planDigest:p.planDigest,
      policyDigest:p.policy.digest,base,candidate:revision,adapterId:'ADAPTER-MANUAL',adapterVersion:'1.0.0',profileId:p.profileId,
      startedAt:at(now),finishedAt:at(now+1),status:'completed',evidenceIds:[],metricsRefs:[]}});
    apply({kind:'freeze-candidate',...supervisor,runId,candidate:revision,manifestDigest:manifest.manifestDigest,
      terminationRef:'REF-STOP-'+attempt,settlementRef:'REF-SETTLE-'+attempt},settle(reservationRef,'REF-SETTLE-'+attempt));
    apply({kind:'begin-validation',...qa,runId,candidate:revision,reservationRef:qaRef},reserve(qaRef));
    const context={bundle,manifest,state:ledger.execution},time=at(ledger.execution.stateVersion),local={actorId:'ACTOR-1',roleId:'ROLE-QA',proofRef:'REF-PROOF',at:time};
    const source=readFileSync(path,'utf8');
    let index=0;
    const evidence=p.gates.filter(g=>!['security','privacy','architecture'].includes(g.kind)).flatMap(g=>g.verification!.slots.map(slot=>{
      const v=g.verification!,id=++index;
      const cases=slot.caseIds.map(c=>({id:c,outcome:g.id==='GT-01'&&source.includes(c==='CASE-01'?'BUG-ONE':'BUG-TWO')?'fail' as const:'pass' as const}));
      const failures=cases.filter(x=>x.outcome==='fail').length,n=cases.length;
      const e:EvidenceRefV1={schemaVersion:1,id:'EV-'+id,taskId:p.taskId,projectId:p.projectId,runId,attempt,specDigest:p.specDigest,planDigest:p.planDigest,
        policyDigest:p.policy.digest,base,candidate:revision,manifestDigest:manifest.manifestDigest,verificationId:'VER-'+id,gateId:g.id,slotId:slot.id,
        criterionIds:slot.criterionIds,recipeDigest:g.recipe.digest,oracleDigest:g.oracle.digest,environmentDigest:v.environmentDigest,fixtureDigest:v.fixtureDigest,
        inventoryDigest:v.inventoryDigest,claimedActorId:local.actorId,claimedRoleId:local.roleId,startedAt:time,finishedAt:time,durationMs:0,
        outcome:failures?'fail':'pass',reason:failures?'assertion-failed':'completed',artifactDigest:deliveryDigest('evidence',{cases}),localRef:'REF-EVIDENCE-'+id,
        counts:{expected:n,selected:n,executed:n,passed:n-failures,failed:failures,skipped:0,unknown:0},caseResults:cases};
      return corroborateLocalEvidence(context,trusted,e,local);
    }));
    const links=corroborateChangeLinks(context,trusted,manifest.changes.map(c=>({changeId:c.id,criterionIds:['AC-01'],deliverableIds:['DEL-01']})),local);
    const observation=observeProgress(context,[],partial?evidence.slice(0,-1):evidence,links,'qa');
    apply({kind:'record-validation',...qa,runId,candidate:revision,outcome:'fail',assessmentRef:'REF-ASSESS-'+attempt,assessmentDigest:observation.assessmentDigest,
      blockingFindings:0,terminationRef:'REF-QA-STOP-'+attempt,settlementRef:'REF-QA-SETTLE-'+attempt},settle(qaRef,'REF-QA-SETTLE-'+attempt));
    const report=deliveryReport(bundle,ledger,at(ledger.execution.stateVersion),{
      schemaVersion:1,metricSnapshots:[],metricPresence:[],conflictingSourceKeys:[],intervals:[
        {kind:'human',start:at(2),end:at(4),proofRef:'REF-TIME-1'},
        {kind:'human',start:at(3),end:at(5),proofRef:'REF-TIME-2'},
        {kind:'active',start:at(3),end:at(5),proofRef:'REF-TIME-3'},
        {kind:'ci-wait',start:at(2),end:at(4),proofRef:'REF-TIME-4'},
        {kind:'ci-wait',start:at(3),end:at(5),proofRef:'REF-TIME-5'},
        {kind:'review',start:at(3),end:at(4),proofRef:'REF-TIME-6'},
        {kind:'rework',start:at(3),end:at(5),proofRef:'REF-TIME-7'},
        {kind:'runner-active',start:at(2),end:at(3),proofRef:'REF-TIME-8'},
      ]},{manifest,reported:[],independent:partial?evidence.slice(0,-1):evidence,links});
    assert.equal(report.matrix.state,'locally-corroborated-view');
    if(report.matrix.state==='locally-corroborated-view'&&'recordedValidationMatches' in report.matrix)
      assert.equal(report.matrix.recordedValidationMatches,true);
    assert.equal(report.timing.humanKnownUnionMs,3000);assert.equal(report.timing.activeKnownUnionMs,2000);
    assert.equal(report.timing.sumHumanAndActiveMs,null);
    assert.equal(report.timing.ciWaitKnownUnionMs,3000);
    assert.equal(report.timing.reviewKnownUnionMs,1000);
    assert.equal(report.timing.reworkKnownUnionMs,2000);
    assert.equal(report.timing.runnerActiveKnownUnionMs,1000);
    assert.equal(report.timing.runnerBilledMs,null);
    assert.equal(report.timing.crossCategoryTotalMs,null);
    assert.equal(report.attemptSummary.observedAttempts,attempt);
    assert.equal(report.attemptSummary.additionalObservedAttempts,attempt-1);
    const empty=deliveryReport(bundle,ledger,at(ledger.execution.stateVersion));
    assert.equal(empty.timing.ciWaitKnownUnionMs,null);
    assert.equal(empty.timing.reviewKnownUnionMs,null);
    assert.equal(empty.timing.reworkKnownUnionMs,null);
    assert.equal(empty.timing.runnerActiveKnownUnionMs,null);
    assert.throws(()=>deliveryReport(bundle,ledger,at(ledger.execution.stateVersion),{
      schemaVersion:1,metricSnapshots:[],metricPresence:[],conflictingSourceKeys:[],intervals:[
        {kind:'ci-wait',start:at(0),end:at(1),proofRef:'REF-OUTSIDE'},
      ]}),/Invalid/);
    assert.equal(report.humanAcceptance.state,'not-recorded');
    return observation;
  }
  const decision=(o:ProgressObservationV1,next=maximum,override=ledger)=>assessCorrection(bundle,override,o,history,next,at(ledger.execution.stateVersion));
  function accept(o:ProgressObservationV1){
    const d=assessCorrection(bundle,ledger,o,history,maximum,at(ledger.execution.stateVersion+1));assert.equal(d.decision,'propose-manual-correction');
    const a=ledger.execution.attempts.at(-1)!;
    const fields={kind:'propose-correction',...op,runId:o.runId,candidate:a.candidate,findingRef:'REF-FAIL',assessmentDigest:o.assessmentDigest,progressRef:d.progressRef,settlementRef:a.settlementRef};
    const e=event(fields);
    assert.throws(()=>assertCorrectionDecision(ledger,e),/Invalid/);
    assert.throws(()=>assertCorrectionDecision(ledger,e,structuredClone(d)),/Invalid/);
    assert.throws(()=>assertCorrectionDecision(ledger,event({...fields,progressRef:'REF-FORGED'}),d),/Invalid/);
    assertCorrectionDecision(ledger,e,d);apply(fields);
    assert.throws(()=>assertCorrectionDecision(ledger,e,d),/Invalid/);
    history.push(o);
  }
  return {candidate,decision,accept,apply,ledger:()=>ledger,cleanup:()=>rmSync(repo,{recursive:true,force:true})};
}
test('correction requires complete independent comparable failures; strict subset improves, new tree required',()=>{
  const f=fixture();try{
    const first=f.candidate('// BUG-ONE BUG-TWO\n');
    const d=f.decision(first);assert.equal(d.reason,'baseline-failure');assert.equal(d.dispatchAuthorized,false);
    f.accept(first);
    const second=f.candidate('// BUG-ONE\n');
    const improved=f.decision(second);assert.equal(improved.reason,'improvement');assert.equal(improved.removed.length,1);assert.equal(improved.added.length,0);
    f.accept(second);
    const repeated=f.candidate('// BUG-ONE BUG-TWO\n');assert.equal(f.decision(repeated).reason,'repeated-tree');
  }finally{f.cleanup();}
});
test('different tree with same fault set stalls; newly failing case is regression',()=>{
  for(const [text,reason] of [['// BUG-ONE changed\n','no-progress'],['// BUG-TWO\n','regression']]){
    const f=fixture();try{const first=f.candidate('// BUG-ONE\n');f.accept(first);assert.equal(f.decision(f.candidate(text)).reason,reason);}finally{f.cleanup();}
  }
});
test('coverage loss, unknown resource settlement, exceeded limits, forged observation and cancel block correction',()=>{
  const partial=fixture();try{assert.equal(partial.decision(partial.candidate('// BUG-ONE\n',true)).reason,'incomplete-coverage');}finally{partial.cleanup();}
  const f=fixture();try{
    const o=f.candidate('// BUG-ONE\n'),s=f.ledger();
    assert.equal(f.decision(o,{...maximum,tokens:1}).reason,'budget-exhausted');
    // Simulates a protected unknown ledger read, not an accepted imported report.
    assert.equal(f.decision(o,maximum,{...s,activeReservationRef:'REF-UNKNOWN'} as ExecutionLedgerV1).reason,'unsettled-or-unknown-budget');
    assert.throws(()=>f.decision(structuredClone(o)),/Invalid/);
    f.apply({kind:'request-cancel',...op,reason:'operator-stop'});
    assert.equal(f.decision(o).reason,'cancelled-or-inactive');
  }finally{f.cleanup();}
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { qualityFixture } from './delivery/quality-fixtures';
import { captureGitManifest, verifyManifest } from './delivery/git-manifest';
import { newExecution, reduceExecution, type ExecutionEventV1, type ExecutionStateV1 } from './delivery/execution';
import { type EvidenceRefV1, type GateDefinitionV1 } from './delivery/contracts';
import { corroborateChangeLinks, corroborateLocalEvidence, evaluateTraceability, type LocalQualityAuthority } from './delivery/quality';

const git=(repo:string,...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=example@example.invalid',...args],{cwd:repo,encoding:'utf8',
  env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim();
const at=(s:number)=>'2026-01-01T10:00:'+String(s).padStart(2,'0')+'.000Z';
const hash='f'.repeat(64);
const operator={channel:'local-operator',actorId:'ACTOR-3'};
const supervisor={channel:'local-supervisor',actorId:'ACTOR-4'};
const qa={channel:'local-verifier',actorId:'ACTOR-1'};
const auditor={channel:'local-auditor',actorId:'ACTOR-2'};
function apply(s:ExecutionStateV1,fields:Record<string,unknown>):ExecutionStateV1 {
  const b=s.binding;
  const e={schemaVersion:1,id:'EVENT-'+(s.stateVersion+1),taskId:b.taskId,projectId:b.projectId,specDigest:b.specDigest,
    planDigest:b.planDigest,policyDigest:b.policyDigest,sequence:s.stateVersion+1,expectedStateVersion:s.stateVersion,
    previousEventDigest:s.lastEventDigest,at:at(s.stateVersion+1),...fields} as ExecutionEventV1;
  return reduceExecution(s,e);
}
function repoFixture(profile:'frontend'|'backend'='backend') {
  const repo=mkdtempSync(join(tmpdir(),'di-quality-fixture-'));
  git(repo,'init','--object-format=sha1','-q');
  mkdirSync(join(repo,'src','app'),{recursive:true});
  writeFileSync(join(repo,'src/app/example.ts'),'export const example = 1;\n');
  git(repo,'add','.');git(repo,'commit','-qm','base fixture');
  const base={algorithm:'sha1' as const,hash:git(repo,'rev-parse','HEAD')};
  writeFileSync(join(repo,'src/app/example.ts'),'export const example = 2;\n');
  git(repo,'add','.');git(repo,'commit','-qm','candidate fixture');
  const candidate={algorithm:'sha1' as const,hash:git(repo,'rev-parse','HEAD')};
  const f=qualityFixture(profile,base);
  const local={id:f.bundle.plan.projectId,checkout:repo};
  return {repo,base,candidate,f,local,cleanup:()=>rmSync(repo,{recursive:true,force:true})};
}
function qualityContext(r:ReturnType<typeof repoFixture>) {
  const {bundle}=r.f,manifest=captureGitManifest(bundle,r.local,r.candidate);
  let state=newExecution(bundle);
  state=apply(state,{kind:'approve-plan',...operator,approvalId:'APPROVAL-1',approvalDigest:hash});
  state=apply(state,{kind:'reserve-attempt',...operator,runId:'RUN-1',attempt:1,reservationRef:'REF-RESERVE',dispatchAuthorizationRef:'REF-AUTH',implementerActorId:'ACTOR-0'});
  state=apply(state,{kind:'dispatch-manual',...operator,runId:'RUN-1',reservationRef:'REF-RESERVE'});
  const p=bundle.plan;
  state=apply(state,{kind:'record-receipt',...operator,receipt:{schemaVersion:1,taskId:p.taskId,projectId:p.projectId,runId:'RUN-1',attempt:1,
    specDigest:p.specDigest,planDigest:p.planDigest,policyDigest:p.policy.digest,base:{...p.base},candidate:{...r.candidate},
    adapterId:'ADAPTER-MANUAL',adapterVersion:'1.0.0',profileId:p.profileId,startedAt:at(3),finishedAt:at(4),status:'completed',evidenceIds:[],metricsRefs:[]}});
  state=apply(state,{kind:'freeze-candidate',...supervisor,runId:'RUN-1',candidate:r.candidate,manifestDigest:manifest.manifestDigest,
    terminationRef:'REF-STOP',settlementRef:'REF-SETTLE'});
  state=apply(state,{kind:'begin-validation',...qa,runId:'RUN-1',candidate:r.candidate,reservationRef:'REF-QA'});
  // Pure transition fixture to exercise QA+audit matrix together; not a
  // production gate or a real audit result.
  state=apply(state,{kind:'record-validation',...qa,runId:'RUN-1',candidate:r.candidate,outcome:'pass',assessmentRef:'REF-ASSESS',assessmentDigest:hash,
    blockingFindings:0,terminationRef:'REF-QA-STOP',settlementRef:'REF-QA-SETTLE'});
  state=apply(state,{kind:'begin-audit',...auditor,runId:'RUN-1',candidate:r.candidate,reservationRef:'REF-AUDIT'});
  return {bundle,manifest,state};
}
const qaAuthority:LocalQualityAuthority={actorId:'ACTOR-1',roleId:'ROLE-QA',proofRef:'REF-QA-PROOF',at:at(20)};
const auditAuthority:LocalQualityAuthority={actorId:'ACTOR-2',roleId:'ROLE-AUDITOR',proofRef:'REF-AUDIT-PROOF',at:at(20)};
const actorFor=(g:GateDefinitionV1)=>['security','privacy','architecture'].includes(g.kind)?auditAuthority:qaAuthority;
function evidence(c:ReturnType<typeof qualityContext>,g:GateDefinitionV1,index:number):EvidenceRefV1 {
  const p=c.bundle.plan,v=g.verification!,slot=v.slots[0],local=actorFor(g);
  return {schemaVersion:1,taskId:p.taskId,projectId:p.projectId,runId:'RUN-1',attempt:1,specDigest:p.specDigest,
    planDigest:p.planDigest,policyDigest:p.policy.digest,base:{...p.base},candidate:{...c.manifest.candidate},
    id:'EV-'+index,verificationId:'VER-'+index,gateId:g.id,slotId:slot.id,criterionIds:[...slot.criterionIds],
    manifestDigest:c.manifest.manifestDigest,recipeDigest:g.recipe.digest,oracleDigest:g.oracle.digest,environmentDigest:v.environmentDigest,
    fixtureDigest:v.fixtureDigest,inventoryDigest:v.inventoryDigest,claimedActorId:local.actorId,claimedRoleId:local.roleId,
    startedAt:at(9),finishedAt:at(10),durationMs:1000,outcome:'pass',reason:'completed',artifactDigest:hash,localRef:'REF-RESULT-'+index,
    caseResults:slot.caseIds.map(id=>({id,outcome:'pass'})),counts:{expected:slot.caseIds.length,selected:slot.caseIds.length,
      executed:slot.caseIds.length,passed:slot.caseIds.length,failed:0,skipped:0,unknown:0}};
}
function traces(c:ReturnType<typeof qualityContext>,trusted:{catalog:unknown;roster:unknown}){
  return corroborateChangeLinks(c,trusted,c.manifest.changes.map(x=>({changeId:x.id,criterionIds:['AC-01'],deliverableIds:['DEL-01']})),qaAuthority);
}
test('real Git exact candidate inventory includes content identity and rejects same-tree new revision reuse',()=>{
  const r=repoFixture();
  try{
    const m=captureGitManifest(r.f.bundle,r.local,r.candidate);
    assert.equal(m.changes.length,1);assert.equal(m.changes[0].path,'src/app/example.ts');
    assert.equal(m.changes[0].status,'M');assert.notEqual(m.changes[0].before?.oid,m.changes[0].after?.oid);
    assert.deepEqual(verifyManifest(r.f.bundle,m),m);
    assert.throws(()=>verifyManifest(r.f.bundle,{...m,candidateTree:'a'.repeat(40)}),/manifest/);
    git(r.repo,'commit','--allow-empty','-qm','same tree');
    const next={algorithm:'sha1' as const,hash:git(r.repo,'rev-parse','HEAD')};
    assert.throws(()=>captureGitManifest(r.f.bundle,r.local,r.candidate),/manifest/);
    const changed=captureGitManifest(r.f.bundle,r.local,next);
    assert.equal(changed.candidateTree,m.candidateTree);assert.notEqual(changed.manifestDigest,m.manifestDigest);
  }finally{r.cleanup();}
});
test('real Git inventory denies dirty, ignored/untracked, unauthorized path and linked files',()=>{
  const r=repoFixture();
  try{
    writeFileSync(join(r.repo,'src/app/untracked.ts'),'x');
    assert.throws(()=>captureGitManifest(r.f.bundle,r.local,r.candidate),/manifest/);
    rmSync(join(r.repo,'src/app/untracked.ts'));
    writeFileSync(join(r.repo,'.git/info/exclude'),'src/app/ignored.tmp\n');
    writeFileSync(join(r.repo,'src/app/ignored.tmp'),'ignored');
    assert.throws(()=>captureGitManifest(r.f.bundle,r.local,r.candidate),/manifest/);
    rmSync(join(r.repo,'src/app/ignored.tmp'));
    mkdirSync(join(r.repo,'outside'));writeFileSync(join(r.repo,'outside/item.txt'),'fixture');
    git(r.repo,'add','.');git(r.repo,'commit','-qm','outside');
    assert.throws(()=>captureGitManifest(r.f.bundle,r.local,{algorithm:'sha1',hash:git(r.repo,'rev-parse','HEAD')}),/manifest/);
  }finally{r.cleanup();}
  const linked=repoFixture();
  try{
    symlinkSync('example.ts',join(linked.repo,'src/app/link.ts'));
    git(linked.repo,'add','.');git(linked.repo,'commit','-qm','link');
    assert.throws(()=>captureGitManifest(linked.f.bundle,linked.local,{algorithm:'sha1',hash:git(linked.repo,'rev-parse','HEAD')}),/manifest/);
  }finally{linked.cleanup();}
});
test('rename is inventory as add+delete and executable mode change is visible',()=>{
  const r=repoFixture();
  try{
    renameSync(join(r.repo,'src/app/example.ts'),join(r.repo,'src/app/moved.ts'));
    chmodSync(join(r.repo,'src/app/moved.ts'),0o755);
    git(r.repo,'add','-A');git(r.repo,'commit','-qm','moved');
    const m=captureGitManifest(r.f.bundle,r.local,{algorithm:'sha1',hash:git(r.repo,'rev-parse','HEAD')});
    assert.deepEqual(m.changes.map(x=>[x.status,x.path]),[['D','src/app/example.ts'],['A','src/app/moved.ts']]);
    assert.equal(m.changes[1].after?.mode,'100755');
  }finally{r.cleanup();}
});
test('reported-only cannot pass, reviewed changes and independent exact slots can satisfy required matrix',()=>{
  const r=repoFixture('frontend');
  try{
    const c=qualityContext(r),trusted={catalog:r.f.catalog,roster:r.f.roster};
    const es=c.bundle.plan.gates.map((g,i)=>evidence(c,g,i));
    const links=traces(c,trusted);
    assert.equal(evaluateTraceability(c,es,[],links).requiredOutcome,'unknown');
    const verified=es.map((e,i)=>corroborateLocalEvidence(c,trusted,e,actorFor(c.bundle.plan.gates[i])));
    assert.equal(evaluateTraceability(c,[],verified).requiredOutcome,'blocked');
    const matrix=evaluateTraceability(c,[],verified,links);
    assert.equal(matrix.requiredOutcome,'pass');
    assert.equal(matrix.changesTraced,1);
    assert.equal(matrix.gateResults.filter(g=>g.outcome==='pass').length,c.bundle.plan.gates.length);
    assert.equal(evaluateTraceability(c,[],[...verified,verified[0]],links).assessmentDigest,matrix.assessmentDigest);
    assert.throws(()=>evaluateTraceability(c,[],[structuredClone(verified[0])],links),/mismatch/);
    assert.throws(()=>corroborateLocalEvidence(c,trusted,{...es[0],sourceClass:'verified-runner'},qaAuthority),/Invalid delivery document/);
    assert.throws(()=>corroborateLocalEvidence(c,trusted,es[0],{...qaAuthority,actorId:'ACTOR-0'}),/mismatch/);
  }finally{r.cleanup();}
});
test('missing cases, mismatched oracle/revision, fail and conflicting reported outcomes do not turn green',()=>{
  const r=repoFixture();
  try{
    const c=qualityContext(r),trusted={catalog:r.f.catalog,roster:r.f.roster},links=traces(c,trusted);
    const es=c.bundle.plan.gates.map((g,i)=>evidence(c,g,i));
    const verified=es.map((e,i)=>corroborateLocalEvidence(c,trusted,e,actorFor(c.bundle.plan.gates[i])));
    assert.equal(evaluateTraceability(c,[],verified.slice(1),links).requiredOutcome,'not-run');
    const partial={...es[0],caseResults:[es[0].caseResults![0]],counts:{...es[0].counts,executed:1,passed:1}};
    assert.equal(evaluateTraceability(c,[],[corroborateLocalEvidence(c,trusted,partial,actorFor(c.bundle.plan.gates[0])),...verified.slice(1)],links).requiredOutcome,'unknown');
    assert.throws(()=>corroborateLocalEvidence(c,trusted,{...es[0],oracleDigest:'0'.repeat(64)},actorFor(c.bundle.plan.gates[0])),/mismatch/);
    assert.throws(()=>corroborateLocalEvidence(c,trusted,{...es[0],candidate:{algorithm:'sha1',hash:'a'.repeat(40)}},actorFor(c.bundle.plan.gates[0])),/mismatch/);
    const failed:EvidenceRefV1={...es[0],id:'EV-FAIL',outcome:'fail',reason:'assertion-failed',
      caseResults:[{id:'CASE-01',outcome:'fail'},{id:'CASE-02',outcome:'pass'}],
      counts:{...es[0].counts,passed:1,failed:1}};
    const actual=corroborateLocalEvidence(c,trusted,failed,actorFor(c.bundle.plan.gates[0]));
    const detected=evaluateTraceability(c,[],[...verified,actual],links);
    assert.equal(detected.requiredOutcome,'fail');
    assert.equal(detected.gateResults[0].slots[0].independentFailure,true);
    assert.equal(evaluateTraceability(c,[failed],verified,links).requiredOutcome,'blocked');
  }finally{r.cleanup();}
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { qualityFixture } from './delivery/quality-fixtures';
import { catalogDigest } from './delivery/catalog';
import type { EvidenceRefV1, GateDefinitionV1, GitRevisionV1 } from './delivery/contracts';
import { captureGitManifest, type GitManifestV1 } from './delivery/git-manifest';
import { newExecution, reduceExecution, type ExecutionEventV1, type ExecutionStateV1 } from './delivery/execution';
import { corroborateLocalEvidence, corroborateChangeLinks } from './delivery/quality';
import { observeProgress } from './delivery/progress';
import { auditOracleDigest, confirmAuditFinding, evaluateIndependentAudit, findingFingerprint, historicalAuditFix, ratifyAuditDisposition,
  type AuditCatalogV1,type AuditControlV1,type AuditFindingV1 } from './delivery/audit';
import { deliveryDigest, policySnapshot, sealPlan, type VerifiedPlanBundleV1 } from './delivery/snapshots';

const git=(repo:string,...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=example@example.invalid',...args],{cwd:repo,encoding:'utf8',
  env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim();
const at=(s:number)=>'2026-01-01T10:00:'+String(s).padStart(2,'0')+'.000Z';
const hash='f'.repeat(64);
const operator={channel:'local-operator',actorId:'ACTOR-3'};
const supervisor={channel:'local-supervisor',actorId:'ACTOR-4'};
const qa={channel:'local-verifier',actorId:'ACTOR-1'};
const auditor={channel:'local-auditor',actorId:'ACTOR-2'};
function advance(s:ExecutionStateV1,fields:Record<string,unknown>){
  const b=s.binding;
  return reduceExecution(s,{schemaVersion:1,id:'EVENT-'+(s.stateVersion+1),taskId:b.taskId,projectId:b.projectId,
    specDigest:b.specDigest,planDigest:b.planDigest,policyDigest:b.policyDigest,sequence:s.stateVersion+1,
    expectedStateVersion:s.stateVersion,previousEventDigest:s.lastEventDigest,at:at(s.stateVersion+1),...fields} as ExecutionEventV1);
}
function auditState(bundle:VerifiedPlanBundleV1,manifest:GitManifestV1,runId:string){
  const p=bundle.plan;
  let s=newExecution(bundle);
  s=advance(s,{kind:'approve-plan',...operator,approvalId:'APPROVAL-1',approvalDigest:hash});
  s=advance(s,{kind:'reserve-attempt',...operator,runId,attempt:1,reservationRef:'REF-RESERVE',dispatchAuthorizationRef:'REF-AUTH',implementerActorId:'ACTOR-0'});
  s=advance(s,{kind:'dispatch-manual',...operator,runId,reservationRef:'REF-RESERVE'});
  s=advance(s,{kind:'record-receipt',...operator,receipt:{schemaVersion:1,taskId:p.taskId,projectId:p.projectId,runId,attempt:1,
    specDigest:p.specDigest,planDigest:p.planDigest,policyDigest:p.policy.digest,base:{...p.base},candidate:{...manifest.candidate},
    adapterId:'ADAPTER-MANUAL',adapterVersion:'1.0.0',profileId:p.profileId,startedAt:at(3),finishedAt:at(4),status:'completed',evidenceIds:[],metricsRefs:[]}});
  s=advance(s,{kind:'freeze-candidate',...supervisor,runId,candidate:manifest.candidate,manifestDigest:manifest.manifestDigest,
    terminationRef:'REF-FIXTURE-STOP',settlementRef:'REF-FIXTURE-SETTLE'});
  s=advance(s,{kind:'begin-validation',...qa,runId,candidate:manifest.candidate,reservationRef:'REF-QA'});
  // Synthetic structural context only: this audit is not a full QA pilot.
  s=advance(s,{kind:'record-validation',...qa,runId,candidate:manifest.candidate,outcome:'pass',assessmentRef:'REF-ASSMT',assessmentDigest:hash,
    blockingFindings:0,terminationRef:'REF-QA-STOP',settlementRef:'REF-QA-SETTLE'});
  return advance(s,{kind:'begin-audit',...auditor,runId,candidate:manifest.candidate,reservationRef:'REF-AUDIT'});
}
const makeControl=(family:AuditControlV1['family'],gateId:string):AuditControlV1=>({
  id:'CONTROL-'+family.toUpperCase(),revision:1,family,profiles:['backend'],risks:[],gateId,slotId:'SLOT-01',
  caseIds:['CASE-'+family.toUpperCase()],required:true,allowsResidualRisk:false,
});
function fixture(base:GitRevisionV1,advisory=false){
  const f=qualityFixture('backend',base);
  const auditCatalog:AuditCatalogV1={schemaVersion:1,id:'AUDITCAT-FIXTURE',revision:1,controls:[
    makeControl('scope','GT-ARCHITECTURE'),makeControl('architecture','GT-ARCHITECTURE'),makeControl('artifact','GT-ARCHITECTURE'),
    makeControl('contract','GT-ARCHITECTURE'),makeControl('security','GT-SECURITY'),makeControl('supply-chain','GT-SECURITY'),makeControl('privacy','GT-PRIVACY'),
  ]};
  const gates:GateDefinitionV1[]=structuredClone(f.bundle.plan.gates);
  if(advisory){
    auditCatalog.controls.push({...makeControl('architecture','GT-ADVICE'),id:'CONTROL-ADVICE',caseIds:['CASE-ADVICE'],required:false,allowsResidualRisk:true});
    const template=gates.find(g=>g.kind==='architecture')!;
    gates.push({...structuredClone(template),id:'GT-ADVICE',priority:'advisory',global:true,criterionIds:[],
      recipe:{id:'RECIPE-ADVICE',revision:1,digest:hash},oracle:{id:'ORACLE-ADVICE',revision:1,digest:hash}});
  }
  for(const gate of gates.filter(g=>['security','privacy','architecture'].includes(g.kind))){
    const controls=auditCatalog.controls.filter(x=>x.gateId===gate.id);
    const slots=[{id:'SLOT-01',criterionIds:[...gate.criterionIds],caseIds:controls.flatMap(x=>[...x.caseIds])}];
    gate.oracle={...gate.oracle,digest:auditOracleDigest(auditCatalog,gate.id)};
    gate.verification={environmentDigest:deliveryDigest('evidence',{node:process.version,platform:process.platform,kind:'static-check'}),
      fixtureDigest:deliveryDigest('evidence',{fixture:'known-synthetic-backend'}),inventoryDigest:deliveryDigest('evidence',{slots}),slots};
  }
  const catalog={...f.catalog,recipes:gates.map(g=>({...g.recipe,gateKind:g.kind})),oracles:gates.map(g=>({...g.oracle}))};
  const budget={...f.policy.budget,expiresAt:new Date(Date.now()+3600_000).toISOString()};
  const policy={...f.policy,budget,revision:3,catalogDigest:catalogDigest(catalog),gates:structuredClone(gates)};
  const bundle=sealPlan(f.spec,policy,{...f.preimage,base:{...base},budget,gates:structuredClone(gates),policy:{...f.preimage.policy,revision:3,digest:policySnapshot(policy).digest}});
  return {bundle,trusted:{catalog,roster:f.roster},auditCatalog};
}
function sourceCheck(repo:string,path:string,manifest:GitManifestV1){
  const data=readFileSync(path),change=manifest.changes.find(x=>x.path==='src/app/server.cjs')!;
  // Bind observed source bytes to actual Git blob identity, no execution.
  const blob=createHash('sha1').update('blob '+data.byteLength+'\0').update(data).digest('hex');
  assert.equal(blob,change.after?.oid);
  const source=data.toString('utf8');
  const imports=[...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(x=>x[1]);
  return {scope:manifest.changes.every(x=>x.path==='src/app/server.cjs'),artifact:git(repo,'rev-parse','HEAD')===manifest.candidate.hash,
    architecture:imports.every(x=>x==='node:http')&&source.includes('repository.list(limit)'),
    contract:source.includes("url.pathname !== '/example/items'")&&source.includes("req.method !== 'GET'"),
    security:imports.every(x=>x==='node:http'),
    'supply-chain':imports.every(x=>x.startsWith('node:'))&&!manifest.changes.some(x=>x.path.endsWith('package.json')),
    privacy:!source.includes('row.internal')&&!source.includes('console.log'),advice:!source.includes('FIXTURE-ADVICE')};
}
function observations(f:ReturnType<typeof fixture>,manifest:GitManifestV1,checks:ReturnType<typeof sourceCheck>,runId:string){
  const ctx={bundle:f.bundle,manifest,state:auditState(f.bundle,manifest,runId)};
  const local={actorId:'ACTOR-2',roleId:'ROLE-AUDITOR',proofRef:'REF-STATIC-REVIEW',at:new Date().toISOString()};
  const p=f.bundle.plan;
  const records=f.bundle.plan.gates.filter(g=>['security','privacy','architecture'].includes(g.kind)).map((gate,index)=>{
    const controls=f.auditCatalog.controls.filter(x=>x.gateId===gate.id),v=gate.verification!,slot=v.slots[0];
    const caseResults=controls.flatMap(c=>c.caseIds.map(id=>({id,outcome:(checks[c.id==='CONTROL-ADVICE'?'advice':c.family as keyof typeof checks]?'pass':'fail') as 'pass'|'fail'})));
    const n=caseResults.length,failed=caseResults.filter(x=>x.outcome==='fail').length;
    const evidence:EvidenceRefV1={schemaVersion:1,taskId:p.taskId,projectId:p.projectId,runId,attempt:1,specDigest:p.specDigest,planDigest:p.planDigest,
      policyDigest:p.policy.digest,base:{...p.base},candidate:{...manifest.candidate},id:'EV-'+index,verificationId:'VER-'+index,gateId:gate.id,
      slotId:slot.id,criterionIds:[...slot.criterionIds],manifestDigest:manifest.manifestDigest,recipeDigest:gate.recipe.digest,oracleDigest:gate.oracle.digest,
      environmentDigest:v.environmentDigest,fixtureDigest:v.fixtureDigest,inventoryDigest:v.inventoryDigest,claimedActorId:local.actorId,claimedRoleId:local.roleId,
      startedAt:local.at,finishedAt:local.at,durationMs:null,outcome:failed?'fail':'pass',reason:failed?'assertion-failed':'completed',
      artifactDigest:deliveryDigest('evidence',{caseResults}),localRef:'REF-AUDIT-'+index,
      counts:{expected:n,selected:n,executed:n,passed:n-failed,failed,skipped:0,unknown:0},caseResults};
    return corroborateLocalEvidence(ctx,f.trusted,evidence,local);
  });
  const finding=(family:AuditControlV1['family'],severity:AuditFindingV1['severity']='high',potentialCritical=false,controlId?:string):AuditFindingV1=>{
    const control=f.auditCatalog.controls.find(x=>controlId?x.id===controlId:x.family===family)!,proof=records.find(x=>x.evidence.gateId===control.gateId)!;
    const subjectRef='REF-SUBJECT-'+family.toUpperCase(),caseId=control.caseIds[0];
    return {schemaVersion:1,id:'FIND-'+family.toUpperCase(),taskId:p.taskId,runId,attempt:1,specDigest:p.specDigest,planDigest:p.planDigest,
      policyDigest:p.policy.digest,manifestDigest:manifest.manifestDigest,candidate:{...manifest.candidate},controlId:control.id,caseId,subjectRef,
      fingerprint:findingFingerprint(control.id,caseId,subjectRef),severity,confidence:checks[control.id==='CONTROL-ADVICE'?'advice':family as keyof typeof checks]?'reported':'corroborated',potentialCritical,impact:family==='privacy'?'privacy':'authorization',
      evidenceId:proof.evidence.id,evidenceDigest:deliveryDigest('evidence',proof.evidence)};
  };
  return {ctx,records,finding,proof:(g:string)=>records.find(x=>x.evidence.gateId===g)!,at:()=>new Date().toISOString()};
}
test('independent source/manifest audit blocks synthetic privacy, architecture and supply-chain defects; fix rechecks exact candidate',()=>{
  const repo=mkdtempSync(join(tmpdir(),'di-audit-fixture-'));
  try{
    const original=readFileSync(resolve(__dirname,'../../../fixtures/delivery/backend/candidate.cjs'),'utf8');
    git(repo,'init','--object-format=sha1','-q');mkdirSync(join(repo,'src/app'),{recursive:true});
    const path=join(repo,'src/app/server.cjs');writeFileSync(path,"'use strict';\n");
    git(repo,'add','.');git(repo,'commit','-qm','base fixture');
    const base={algorithm:'sha1' as const,hash:git(repo,'rev-parse','HEAD')},f=fixture(base);
    // Benign static negative samples only; neither candidate is executed.
    const deficient=original.replace("const { createServer } = require('node:http');","const { createServer } = require('node:http');\nconst unusedFixture = require('node:fs');")
      .replace('label: row.label }','label: row.label, extra: row.internal }');
    assert.notEqual(deficient,original);
    writeFileSync(path,deficient);git(repo,'add','.');git(repo,'commit','-qm','synthetic defect');
    const m1=captureGitManifest(f.bundle,{id:f.bundle.plan.projectId,checkout:repo},{algorithm:'sha1',hash:git(repo,'rev-parse','HEAD')});
    const a=observations(f,m1,sourceCheck(repo,path,m1),'RUN-AUDIT-1');
    const rawPrivacy=a.finding('privacy','high'),rawSecurity=a.finding('security','critical',true);
    const privacy=confirmAuditFinding(a.ctx,f.trusted,f.auditCatalog,rawPrivacy,a.proof('GT-PRIVACY'));
    const security=confirmAuditFinding(a.ctx,f.trusted,f.auditCatalog,rawSecurity,a.proof('GT-SECURITY'));
    const assessment=evaluateIndependentAudit(a.ctx,f.trusted,f.auditCatalog,a.records,[rawPrivacy,rawSecurity],[privacy,security],[],a.at());
    assert.equal(assessment.requiredOutcome,'blocked');
    assert.deepEqual(assessment.blockingFindingIds,['FIND-PRIVACY','FIND-SECURITY']);
    assert.equal(assessment.severityCounts.critical,1);
    const links=corroborateChangeLinks(a.ctx,f.trusted,m1.changes.map(c=>({changeId:c.id,criterionIds:['AC-01'],deliverableIds:['DEL-01']})),
      {actorId:'ACTOR-1',roleId:'ROLE-QA',proofRef:'REF-SYNTHETIC-LINKS',at:a.at()});
    const progress=observeProgress(a.ctx,[],a.records,links,'audit',{trusted:f.trusted,catalog:f.auditCatalog,
      reported:[rawPrivacy,rawSecurity],confirmed:[privacy,security],dispositions:[],asOf:a.at()});
    assert.equal(progress.blocking,true);
    assert.equal(progress.fullyCovered,false); // no complete independent QA inventory

    assert.equal(evaluateIndependentAudit(a.ctx,f.trusted,f.auditCatalog,[...a.records,a.records[0]],
      [rawPrivacy,rawSecurity,rawPrivacy],[privacy,security,privacy],[],a.at()).auditDigest,assessment.auditDigest);
    assert.ok(assessment.controls.some(c=>c.family==='architecture'&&c.outcome==='fail'));
    // Can't ratify risk as a way to turn a mandatory high/critical gate green.
    assert.throws(()=>ratifyAuditDisposition(a.ctx,f.trusted,f.auditCatalog,rawSecurity,a.proof('GT-SECURITY'),
      {actorId:'ACTOR-3',roleId:'ROLE-OPERATOR',at:a.at(),decision:'accepted_risk',reason:'bounded-residual-risk',
        mitigationRef:'REF-MITIGATION',expiresAt:at(50),responsibleActorId:'ACTOR-0'}),/mismatch/);
    writeFileSync(path,original);git(repo,'add','.');git(repo,'commit','-qm','synthetic correction');
    const m2=captureGitManifest(f.bundle,{id:f.bundle.plan.projectId,checkout:repo},{algorithm:'sha1',hash:git(repo,'rev-parse','HEAD')});
    const b=observations(f,m2,sourceCheck(repo,path,m2),'RUN-AUDIT-2');
    assert.equal(evaluateIndependentAudit(b.ctx,f.trusted,f.auditCatalog,b.records,[],[],[],b.at()).requiredOutcome,'pass');
    assert.notEqual(m1.manifestDigest,m2.manifestDigest);
    assert.throws(()=>evaluateIndependentAudit(b.ctx,f.trusted,f.auditCatalog,a.records,[],[privacy],[],b.at()),/mismatch/);
    assert.throws(()=>historicalAuditFix(privacy,b.ctx,f.trusted,f.auditCatalog,b.records,undefined as never,[],b.at()),/mismatch/);
    // Other QA gates absent: audit-only pass is not approval of a fixed delivery.
    assert.equal(privacy.finding.severity,'high');
    const report=b.finding('privacy','unknown',true);
    assert.equal(evaluateIndependentAudit(b.ctx,f.trusted,f.auditCatalog,b.records,[report],[],[],b.at()).requiredOutcome,'blocked');
    const ratified=ratifyAuditDisposition(b.ctx,f.trusted,f.auditCatalog,report,b.proof('GT-PRIVACY'),
      {actorId:'ACTOR-3',roleId:'ROLE-OPERATOR',at:b.at(),decision:'false_positive',reason:'condition-refuted',
        mitigationRef:null,expiresAt:null,responsibleActorId:null});
    const triaged=evaluateIndependentAudit(b.ctx,f.trusted,f.auditCatalog,b.records,[report],[],[ratified],b.at());
    assert.equal(triaged.requiredOutcome,'pass');assert.equal(triaged.dispositionCounts.false_positive,1);
    assert.throws(()=>evaluateIndependentAudit(b.ctx,f.trusted,f.auditCatalog,b.records,[report],[],[structuredClone(ratified)],b.at()),/mismatch/);
    assert.equal(evaluateIndependentAudit(b.ctx,f.trusted,f.auditCatalog,b.records.slice(1),[],[],[],b.at()).requiredOutcome,'not-run');
    const changed=structuredClone(f.auditCatalog);changed.controls[0].revision=2;
    assert.throws(()=>evaluateIndependentAudit(b.ctx,f.trusted,changed,b.records,[],[],[],b.at()),/mismatch/);
  }finally{rmSync(repo,{recursive:true,force:true});}
});

test('operator can accept only advisory bounded residual risk and does not change control failure',()=>{
  const repo=mkdtempSync(join(tmpdir(),'di-advisory-fixture-'));
  try{
    const original=readFileSync(resolve(__dirname,'../../../fixtures/delivery/backend/candidate.cjs'),'utf8');
    git(repo,'init','--object-format=sha1','-q');mkdirSync(join(repo,'src/app'),{recursive:true});
    const path=join(repo,'src/app/server.cjs');writeFileSync(path,"'use strict';\n");
    git(repo,'add','.');git(repo,'commit','-qm','base fixture');
    const base={algorithm:'sha1' as const,hash:git(repo,'rev-parse','HEAD')},f=fixture(base,true);
    // Nonfunctional advisory marker, not a vulnerability or production data.
    writeFileSync(path,original+'\n// FIXTURE-ADVICE\n');git(repo,'add','.');git(repo,'commit','-qm','advisory fixture');
    const m=captureGitManifest(f.bundle,{id:f.bundle.plan.projectId,checkout:repo},{algorithm:'sha1',hash:git(repo,'rev-parse','HEAD')});
    const a=observations(f,m,sourceCheck(repo,path,m),'RUN-ADVICE');
    const raw=a.finding('architecture','low',false,'CONTROL-ADVICE');
    const finding=confirmAuditFinding(a.ctx,f.trusted,f.auditCatalog,raw,a.proof('GT-ADVICE'));
    const expiresAt=new Date(Date.now()+10*60_000).toISOString();
    const decision=ratifyAuditDisposition(a.ctx,f.trusted,f.auditCatalog,raw,a.proof('GT-ADVICE'),
      {actorId:'ACTOR-3',roleId:'ROLE-OPERATOR',at:a.at(),decision:'accepted_risk',reason:'bounded-residual-risk',
        mitigationRef:'REF-TRACK-ADVICE',expiresAt,responsibleActorId:'ACTOR-0'});
    const result=evaluateIndependentAudit(a.ctx,f.trusted,f.auditCatalog,a.records,[raw],[finding],[decision],a.at());
    assert.equal(result.requiredOutcome,'pass');
    assert.equal(result.controls.find(c=>c.id==='CONTROL-ADVICE')?.outcome,'fail');
    assert.equal(result.dispositionCounts.accepted_risk,1);
    const expired=evaluateIndependentAudit(a.ctx,f.trusted,f.auditCatalog,a.records,[raw],[finding],[decision],expiresAt);
    assert.equal(expired.dispositionCounts.confirmed,1);
    assert.throws(()=>ratifyAuditDisposition(a.ctx,f.trusted,f.auditCatalog,{...raw,severity:'high'},a.proof('GT-ADVICE'),
      {actorId:'ACTOR-3',roleId:'ROLE-OPERATOR',at:a.at(),decision:'accepted_risk',reason:'bounded-residual-risk',
        mitigationRef:'REF-TRACK-ADVICE',expiresAt,responsibleActorId:'ACTOR-0'}),/mismatch/);
  }finally{rmSync(repo,{recursive:true,force:true});}
});

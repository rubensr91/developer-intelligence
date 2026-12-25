import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { qualityFixture } from './delivery/quality-fixtures';
import { catalogDigest } from './delivery/catalog';
import type { EvidenceRefV1, GateDefinitionV1, GitRevisionV1 } from './delivery/contracts';
import { captureGitManifest, type GitManifestV1 } from './delivery/git-manifest';
import { newExecution, reduceExecution, type ExecutionEventV1, type ExecutionStateV1 } from './delivery/execution';
import { corroborateChangeLinks, corroborateLocalEvidence, evaluateTraceability } from './delivery/quality';
import { deliveryDigest, policySnapshot, sealPlan, type VerifiedPlanBundleV1 } from './delivery/snapshots';

const fixtureDir=resolve(__dirname,'../../../fixtures/delivery/backend');
const records=Array.from({length:101},(_,i)=>({id:i+1,label:'Fixture item '+(i+1),internal:'FIXTURE-INTERNAL-DATA'}));
const selected=(limit:number)=>records.slice(0,limit).map(({id,label})=>({id,label}));
const cases={
  contract:['CASE-DEFAULT','CASE-MIN','CASE-MAX','CASE-ZERO','CASE-ABOVE','CASE-NEGATIVE','CASE-DECIMAL','CASE-DUPLICATE','CASE-EMPTY',
    'CASE-LEADING-ZERO','CASE-UNKNOWN','CASE-METHOD','CASE-PATH','CASE-PRIVACY'],
  integration:['CASE-NO-STORAGE-INVALID','CASE-STORAGE-ERROR','CASE-RECOVERY'],
  performance:['CASE-BOUNDED-LATENCY'],
} as const;
type GateKind=keyof typeof cases;
type CaseResult={id:string;outcome:'pass'|'fail'};
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const git=(repo:string,...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=example@example.invalid','-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8',env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim();
const at=(s:number)=>'2026-01-01T10:00:'+String(s).padStart(2,'0')+'.000Z';
const hash='f'.repeat(64);
function advance(s:ExecutionStateV1,fields:Record<string,unknown>){
  const b=s.binding;
  return reduceExecution(s,{schemaVersion:1,id:'EVENT-'+(s.stateVersion+1),taskId:b.taskId,projectId:b.projectId,
    specDigest:b.specDigest,planDigest:b.planDigest,policyDigest:b.policyDigest,sequence:s.stateVersion+1,
    expectedStateVersion:s.stateVersion,previousEventDigest:s.lastEventDigest,at:at(s.stateVersion+1),...fields} as ExecutionEventV1);
}
function validationState(bundle:VerifiedPlanBundleV1,manifest:GitManifestV1,runId:string){
  const operator={channel:'local-operator',actorId:'ACTOR-3'},supervisor={channel:'local-supervisor',actorId:'ACTOR-4'};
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
  return advance(s,{kind:'begin-validation',channel:'local-verifier',actorId:'ACTOR-1',runId,candidate:manifest.candidate,reservationRef:'REF-QA'});
}
async function startRunner(repo:string,candidatePath:string){
  const child=fork(join(fixtureDir,'runner.cjs'),[candidatePath],{cwd:repo,env:{PATH:'/usr/bin:/bin',TZ:'UTC',NODE_ENV:'test'},
    execArgv:[],stdio:['ignore','pipe','pipe','ipc']});
  let log='',failNext=false,logOverflow=false,protocolError=false;
  for(const stream of [child.stdout,child.stderr])stream?.on('data',(b:Buffer)=>{
    if(log.length+b.length>16_384){logOverflow=true;return;}log+=b.toString('utf8');
  });
  const calls:number[]=[];
  let ready!:(port:number)=>void,rejectReady!:(err:Error)=>void;
  const portPromise=new Promise<number>((resolve,reject)=>{ready=resolve;rejectReady=reject;});
  let exitInfo:{code:number|null;signal:NodeJS.Signals|null}|undefined;
  const exited=new Promise<void>(resolve=>child.once('exit',(code,signal)=>{exitInfo={code,signal};resolve();rejectReady(new Error('Fixture runner exited'));}));
  child.once('error',()=>rejectReady(new Error('Fixture runner failed')));
  async function waitExit(ms:number):Promise<boolean>{
    let timer:NodeJS.Timeout|undefined;
    const result=await Promise.race([exited.then(()=>true),new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]);
    if(timer)clearTimeout(timer);return result;
  }
  async function stopExactChild(){
    if(exitInfo)return;child.kill('SIGTERM');
    if(!await waitExit(2000)){child.kill('SIGKILL');if(!await waitExit(2000))throw new Error('Fixture termination unknown');}
  }
  child.on('message',(message:unknown)=>{
    const m=message as {kind?:string;port?:number;id?:number;limit?:number};
    if(m.kind==='ready'&&Number.isInteger(m.port)&&m.port!>0&&m.port!<65536){ready(m.port!);return;}
    if(m.kind!=='storage-call'||!Number.isSafeInteger(m.id)||!Number.isSafeInteger(m.limit)||m.limit!<0||m.limit!>100){
      protocolError=true;rejectReady(new Error('Invalid fixture repository message'));return;
    }
    calls.push(m.limit!);
    if(failNext){failNext=false;child.send({kind:'storage-result',id:m.id,ok:false});}
    else child.send({kind:'storage-result',id:m.id,ok:true,rows:records.slice(0,m.limit)});
  });
  const timer=setTimeout(()=>rejectReady(new Error('Fixture runner startup timeout')),5000);
  let port:number;
  try{port=await portPromise;}catch(e){await stopExactChild();throw e;}finally{clearTimeout(timer);}
  return {port,calls,failNext:()=>{failNext=true;},logsSafe:()=>!protocolError&&!logOverflow&&!log.includes('FIXTURE-INTERNAL'),
    stop:async()=>{
      if(!exitInfo&&child.connected)child.send({kind:'close'});
      if(!await waitExit(4000)){await stopExactChild();throw new Error('Fixture failed to stop cleanly');}
      assert.equal(exitInfo?.code,0);assert.equal(exitInfo?.signal,null);
    }};
}
type Response={status:number;body:unknown;noStore:boolean;elapsed:number};
async function http(port:number,path:string,method='GET'):Promise<Response>{
  const start=performance.now();
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,method,agent:false,timeout:3000},res=>{
      const buffers:Buffer[]=[];let size=0;
      res.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>64*1024){req.destroy(new Error('Fixture response too large'));return;}buffers.push(chunk);});
      res.on('end',()=>{try{resolve({status:res.statusCode!,body:JSON.parse(Buffer.concat(buffers).toString('utf8')),
        noStore:res.headers['cache-control']==='no-store',elapsed:Math.round(performance.now()-start)});}catch{reject(new Error('Invalid fixture response'));}});
      res.on('error',()=>reject(new Error('Fixture response failed')));
    });
    req.on('timeout',()=>req.destroy(new Error('Fixture deadline exceeded')));
    req.on('error',reject);req.end();
  });
}
async function observe(repo:string,path:string){
  const startedAt=new Date().toISOString(),start=performance.now(),runner=await startRunner(repo,path);
  const contract:CaseResult[]=[],integration:CaseResult[]=[],performanceCases:CaseResult[]=[];
  let invalidCalls=0,stopped=false;
  async function check(target:CaseResult[],id:string,fn:()=>Promise<void>){
    try{await fn();target.push({id,outcome:'pass'});}catch{target.push({id,outcome:'fail'});}
  }
  async function good(path:string,limit:number){
    const before=runner.calls.length,r=await http(runner.port,path);
    assert.deepEqual({status:r.status,body:r.body,noStore:r.noStore},{status:200,body:{items:selected(limit)},noStore:true});
    assert.deepEqual(runner.calls.slice(before),[limit]);
    return r;
  }
  async function bad(path:string,status=400,method='GET'){
    const before=runner.calls.length;
    const r=await http(runner.port,path,method);invalidCalls+=runner.calls.length-before;
    assert.deepEqual({status:r.status,body:r.body,noStore:r.noStore},
      {status,body:{error:status===400?'invalid-limit':status===405?'method-not-allowed':'not-found'},noStore:true});
    assert.equal(runner.calls.length,before);
  }
  try{
    await check(contract,'CASE-DEFAULT',async()=>{await good('/example/items',20);});
    await check(contract,'CASE-MIN',async()=>{await good('/example/items?limit=1',1);});
    await check(contract,'CASE-MAX',async()=>{await good('/example/items?limit=100',100);});
    const invalids=[['CASE-ZERO','0'],['CASE-ABOVE','101'],['CASE-NEGATIVE','-1'],['CASE-DECIMAL','1.5'],['CASE-EMPTY',''],['CASE-LEADING-ZERO','01']];
    for(const [id,value] of invalids)await check(contract,id,()=>bad('/example/items?limit='+value));
    await check(contract,'CASE-DUPLICATE',()=>bad('/example/items?limit=1&limit=2'));
    await check(contract,'CASE-UNKNOWN',()=>bad('/example/items?unknown=1'));
    await check(contract,'CASE-METHOD',()=>bad('/example/items',405,'POST'));
    await check(contract,'CASE-PATH',()=>bad('/does-not-exist',404));
    await check(integration,'CASE-NO-STORAGE-INVALID',async()=>{assert.equal(invalidCalls,0);});
    await check(integration,'CASE-STORAGE-ERROR',async()=>{
      runner.failNext();const before=runner.calls.length,r=await http(runner.port,'/example/items?limit=2');
      assert.deepEqual({status:r.status,body:r.body,noStore:r.noStore},{status:503,body:{error:'unavailable'},noStore:true});
      assert.deepEqual(runner.calls.slice(before),[2]);
    });
    await check(integration,'CASE-RECOVERY',async()=>{await good('/example/items?limit=2',2);});
    await check(performanceCases,'CASE-BOUNDED-LATENCY',async()=>{assert.ok((await good('/example/items?limit=10',10)).elapsed<3000);});
    const privacy=await good('/example/items?limit=1',1);await runner.stop();stopped=true;
    await check(contract,'CASE-PRIVACY',async()=>{assert.equal(JSON.stringify(privacy.body).includes('FIXTURE-INTERNAL'),false);assert.ok(runner.logsSafe());});
    return {results:{contract,integration,performance:performanceCases},startedAt,finishedAt:new Date().toISOString(),durationMs:Math.round(performance.now()-start)};
  }finally{if(!stopped)await runner.stop();}
}
function policyFor(base:GitRevisionV1){
  const f=qualityFixture('backend',base);
  const gates:GateDefinitionV1[]=structuredClone(f.bundle.plan.gates);
  const environmentDigest=deliveryDigest('evidence',{node:process.version,platform:process.platform,arch:process.arch,transport:'loopback-ipc',deadlineMs:3000});
  const fixtureDigest=deliveryDigest('evidence',{records,contract:'GET /example/items limit default20 integer1..100'});
  const recipe=deliveryDigest('evidence',{harness:sha(readFileSync(__filename)),runner:sha(readFileSync(join(fixtureDir,'runner.cjs')))});
  gates.push({...structuredClone(gates[0]),id:'GT-PERFORMANCE',kind:'performance',global:true,criterionIds:[],
    recipe:{id:'RECIPE-PERFORMANCE',revision:1,digest:recipe},oracle:{id:'ORACLE-PERFORMANCE',revision:1,digest:recipe}});
  for(const gate of gates)if(Object.hasOwn(cases,gate.kind)){
    const kind=gate.kind as GateKind;
    const slots=gate.slotIds.map(id=>({id,criterionIds:[...gate.criterionIds],caseIds:[...cases[kind]]}));
    gate.recipe={...gate.recipe,digest:recipe};
    gate.oracle={...gate.oracle,digest:deliveryDigest('evidence',{kind,cases:cases[kind],fixtureDigest,deadlineMs:3000})};
    gate.verification={environmentDigest,fixtureDigest,inventoryDigest:deliveryDigest('evidence',{slots}),slots};
  }
  const catalog={...f.catalog,recipes:gates.map(g=>({...g.recipe,gateKind:g.kind})),oracles:gates.map(g=>({...g.oracle}))};
  const policy={...f.policy,revision:3,risks:['performance','privacy'] as const,catalogDigest:catalogDigest(catalog),gates:structuredClone(gates),mandatoryGateIds:gates.map(g=>g.id)};
  return {bundle:sealPlan(f.spec,policy,{...f.preimage,base:{...base},gates:structuredClone(gates),policy:{...f.preimage.policy,revision:3,digest:policySnapshot(policy).digest}}),trusted:{catalog,roster:f.roster}};
}
function report(bundle:VerifiedPlanBundleV1,manifest:GitManifestV1,runId:string,g:GateDefinitionV1,index:number,observed:Awaited<ReturnType<typeof observe>>):EvidenceRefV1{
  const c=observed.results[g.kind as GateKind],v=g.verification!,slot=v.slots[0],p=bundle.plan,failed=c.filter(x=>x.outcome==='fail').length;
  return {schemaVersion:1,taskId:p.taskId,projectId:p.projectId,runId,attempt:1,specDigest:p.specDigest,planDigest:p.planDigest,policyDigest:p.policy.digest,
    base:{...p.base},candidate:{...manifest.candidate},id:'EV-'+index,verificationId:'VER-'+index,gateId:g.id,slotId:slot.id,criterionIds:[...slot.criterionIds],
    manifestDigest:manifest.manifestDigest,recipeDigest:g.recipe.digest,oracleDigest:g.oracle.digest,environmentDigest:v.environmentDigest,fixtureDigest:v.fixtureDigest,
    inventoryDigest:v.inventoryDigest,claimedActorId:'ACTOR-1',claimedRoleId:'ROLE-QA',startedAt:observed.startedAt,finishedAt:observed.finishedAt,durationMs:observed.durationMs,
    outcome:failed?'fail':'pass',reason:failed?'assertion-failed':'completed',localRef:'REF-BE-'+index,artifactDigest:deliveryDigest('evidence',{cases:c}),
    counts:{expected:slot.caseIds.length,selected:c.length,executed:c.length,passed:c.length-failed,failed,skipped:0,unknown:0},caseResults:c};
}
test('backend fixture over real HTTP detects limit=0 and storage-call defect, then repeats oracle on exact fixed revision',{timeout:20_000},async()=>{
  const template=readFileSync(join(fixtureDir,'candidate.cjs'),'utf8');
  assert.equal(template.split('const rejectZero = true;').length,2);
  const repo=mkdtempSync(join(tmpdir(),'di-backend-fixture-'));
  try{
    git(repo,'init','--object-format=sha1','-q');mkdirSync(join(repo,'src/app'),{recursive:true});
    const path=join(repo,'src/app/server.cjs');writeFileSync(path,"'use strict';\n");
    git(repo,'add','.');git(repo,'commit','-qm','fixture base');
    const base={algorithm:'sha1' as const,hash:git(repo,'rev-parse','HEAD')};
    const {bundle,trusted}=policyFor(base);
    const assessments=[];
    for(const fixed of [false,true]){
      writeFileSync(path,fixed?template:template.replace('const rejectZero = true;','const rejectZero = false;'));
      git(repo,'add','.');git(repo,'commit','-qm',fixed?'fixed fixture':'defective fixture');
      const candidate={algorithm:'sha1' as const,hash:git(repo,'rev-parse','HEAD')};
      const manifest=captureGitManifest(bundle,{id:bundle.plan.projectId,checkout:repo},candidate);
      const runId=fixed?'RUN-BE-FIXED':'RUN-BE-DEFECT';
      const ctx={bundle,manifest,state:validationState(bundle,manifest,runId)};
      const observed=await observe(repo,path);
      assert.equal(captureGitManifest(bundle,{id:bundle.plan.projectId,checkout:repo},candidate).manifestDigest,manifest.manifestDigest);
      const authority={actorId:'ACTOR-1',roleId:'ROLE-QA',proofRef:'REF-BE-SYNTHETIC',at:new Date().toISOString()};
      const links=corroborateChangeLinks(ctx,trusted,manifest.changes.map(c=>({changeId:c.id,criterionIds:['AC-01'],deliverableIds:['DEL-01']})),authority);
      const gates=bundle.plan.gates.filter(g=>Object.hasOwn(cases,g.kind));
      const evidence=gates.map((gate,i)=>corroborateLocalEvidence(ctx,trusted,report(bundle,manifest,runId,gate,i,observed),authority));
      const matrix=evaluateTraceability(ctx,[],evidence,links);
      const results=Object.fromEntries(gates.map(g=>[g.kind,matrix.gateResults.find(x=>x.id===g.id)?.outcome]));
      assert.deepEqual(observed.results.contract.filter(c=>c.outcome==='fail').map(c=>c.id),fixed?[]:['CASE-ZERO']);
      assert.deepEqual(observed.results.integration.filter(c=>c.outcome==='fail').map(c=>c.id),fixed?[]:['CASE-NO-STORAGE-INVALID']);
      assert.deepEqual(results,{contract:fixed?'pass':'fail',integration:fixed?'pass':'fail',performance:'pass'});
      assert.equal(matrix.requiredOutcome,fixed?'not-run':'fail'); // other base/audit gates are not executed
      assessments.push(matrix);
    }
    assert.notEqual(assessments[0].manifestDigest,assessments[1].manifestDigest);
    assert.notEqual(assessments[0].assessmentDigest,assessments[1].assessmentDigest);
  }finally{rmSync(repo,{recursive:true,force:true});}
});

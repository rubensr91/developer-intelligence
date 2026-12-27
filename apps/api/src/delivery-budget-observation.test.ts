import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { MetricsImportV1, ObservedMetricV1, UsageStreamV1 } from './metrics/contract';
import { metricSourceKey, projectTaskMetricsImport, projectExplicitUsage, sealUsageSnapshot, reconcileUsageSnapshots, type MetricBindingV1 } from './delivery/metrics';
import { observeBudget, type BudgetObservationConfigV1 } from './delivery/budget-observation';
import { catalogFixture } from './delivery/catalog-fixtures';
import { newExecution, reduceExecution } from './delivery/execution';

const now='2026-01-01T10:00:00.000Z';
const later=(ms:number)=>new Date(Date.parse(now)+ms).toISOString();
const adapter={id:'fixture-import',version:1},instanceId='SOURCE-FIXTURE',taskId='a'.repeat(64);
const sourceKey=metricSourceKey({adapter,instanceId,sourceObservationId:taskId});
const binding:MetricBindingV1={scope:'task',sourceKey,taskId:'TASK-BUDGET',projectId:'PROJECT-FIXTURE',bindingRef:'REF-BIND'};
const known=(value:number):ObservedMetricV1=>({knownSubtotal:value,observedValue:value,knownObservations:1,missingObservations:0});
const missing:ObservedMetricV1={knownSubtotal:null,observedValue:null,knownObservations:0,missingObservations:1};
const partial=(value:number):ObservedMetricV1=>({knownSubtotal:value,observedValue:null,knownObservations:1,missingObservations:1});
function stream(id:string,value:number|null,charge:number|null=0):UsageStreamV1{
  const total=value===null?missing:known(value);
  return {id,observations:1,byModel:[],tokens:{uncachedInput:total,outputIncludingReasoning:known(0),
    reasoningIncludedInOutput:known(0),cacheRead:known(0),cacheWrite:known(0),totalExcludingDoubleCount:total},
    money:{currency:'USD',estimatedCost:known(.0009),listPrice:known(.0007),balanceCharge:charge===null?missing:known(charge),allowanceConsumption:known(.001)}};
}
function snapshot(streams:UsageStreamV1[],revision=1,previous:string|null=null,asOf=now,linked=true) {
  const r:MetricsImportV1={schemaVersion:1,adapter,coverage:'partial',omittedEvents:0,tasks:[{
    taskId,startedAt:null,finishedAt:null,durationMs:null,outcome:'unknown',usageCoverage:streams.length?'partial':'none',streams,
  }]};
  const p=projectTaskMetricsImport(JSON.parse(JSON.stringify(r)),instanceId,linked?[binding]:[],asOf);
  return {snapshot:sealUsageSnapshot(p.drafts[0],revision,previous,asOf),presence:p.presence};
}
const budget:BudgetObservationConfigV1={schemaVersion:1,sourceKey,scope:{scope:'task',taskId:binding.taskId,projectId:binding.projectId},
  streamId:'native',dimension:'totalTokens',limit:100,freshForMs:1000};
function input(value:number|null,overrides:Partial<BudgetObservationConfigV1>={}) {
  const s=snapshot([stream('native',value),stream('go',99)]);
  return {schemaVersion:1 as const,budget:{...budget,...overrides},checkedAt:now,history:[s.snapshot],presence:[s.presence],conflictingSourceKeys:[]};
}

test('token thresholds are exact, actual zero is observed and streams never add',()=>{
  for(const [n,status] of [[0,'observed-below'],[69,'observed-below'],[70,'observed-warning'],[89,'observed-warning'],
    [90,'observed-critical'],[99,'observed-critical'],[100,'observed-at-or-over'],[101,'observed-at-or-over']] as const){
    const r=observeBudget(input(n));assert.equal(r.status,status);assert.equal(r.metric.knownSubtotal,n);
    assert.equal(r.coverage,'partial');assert.equal(r.remaining,null);assert.equal(r.executionAuthorized,false);
    assert.equal(r.ledgerEnforced,false);assert.equal(r.billingCertified,false);
  }
  const go=observeBudget(input(0,{streamId:'go'}));assert.equal(go.metric.observedValue,99);
  assert.equal(observeBudget(input(0,{streamId:'absent'})).reason,'stream-missing');
  assert.equal(observeBudget(input(null)).reason,'no-value');
  const large=Number.MAX_SAFE_INTEGER;
  assert.equal(observeBudget(input(large,{limit:large})).status,'observed-at-or-over');
  assert.equal(observeBudget(input(large-1,{limit:large})).status,'observed-critical');
});

test('each monetary dimension remains distinct and exact in microUSD, including decimal exponent and zero',()=>{
  for(const [dimension,status,value] of [
    ['estimatedCost','observed-critical','0.0009'],['listPrice','observed-warning','0.0007'],
    ['balanceCharge','observed-below','0'],['allowanceConsumption','observed-at-or-over','0.001'],
  ] as const){
    const r=observeBudget(input(500,{dimension,limit:1000}));
    assert.equal(r.status,status);assert.equal(r.metric.observedValue,value);
    assert.equal(r.limitUnit,'microUSD');assert.equal(r.valueUnit,'USD-decimal');
  }
  const s=snapshot([stream('native',12,9e-7)]);
  const r=observeBudget({...input(0,{dimension:'balanceCharge',limit:1}),history:[s.snapshot],presence:[s.presence]});
  assert.equal(r.status,'observed-critical');assert.equal(r.metric.knownSubtotal,'9e-7');
  const max=snapshot([stream('native',0,Number.MAX_SAFE_INTEGER)]);
  assert.equal(observeBudget({...input(0,{dimension:'balanceCharge',limit:Number.MAX_SAFE_INTEGER}),history:[max.snapshot],presence:[max.presence]}).status,'observed-at-or-over');
});

test('partial lower bound can warn/exceed but never presents below limit as complete coverage',()=>{
  for(const [n,status] of [[69,'unknown'],[70,'observed-warning'],[90,'observed-critical'],[100,'observed-at-or-over']] as const){
    const s=stream('native',n);s.observations=2;
    for(const k of Object.keys(s.tokens) as Array<keyof typeof s.tokens>)s.tokens[k]=partial(k==='totalExcludingDoubleCount'||k==='uncachedInput'?n:0);
    for(const k of ['estimatedCost','listPrice','balanceCharge','allowanceConsumption'] as const)s.money[k]=partial(0);
    const p=snapshot([s]);const r=observeBudget({...input(0),history:[p.snapshot],presence:[p.presence]});
    assert.equal(r.status,status);assert.equal(r.metric.observedValue,null);assert.equal(r.metric.knownSubtotal,n);
    assert.equal(r.remaining,null);
  }
  const overflow=stream('native',null);overflow.tokens.totalExcludingDoubleCount={...missing,knownObservations:1,missingObservations:0};
  const p=snapshot([overflow]);assert.equal(observeBudget({...input(0),history:[p.snapshot],presence:[p.presence]}).reason,'no-value');
});

test('replacement never accumulates; stale/future/conflicting/unlinked or wrong scope cannot drive thresholds',()=>{
  const a=snapshot([stream('native',99),stream('go',100)]);
  const b=snapshot([stream('native',20)],2,a.snapshot.snapshotDigest,later(10));
  let history=reconcileUsageSnapshots([],a.snapshot);
  history=reconcileUsageSnapshots(history,b.snapshot);
  history=reconcileUsageSnapshots(history,b.snapshot);
  const selection={...input(0),history,presence:[b.presence],checkedAt:later(10)};
  assert.equal(observeBudget(selection).metric.knownSubtotal,20);
  assert.equal(observeBudget({...selection,budget:{...budget,streamId:'go'}}).reason,'stale');
  assert.equal(observeBudget({...selection,checkedAt:later(1010)}).status,'observed-below');
  assert.equal(observeBudget({...selection,checkedAt:later(1011)}).reason,'stale');
  assert.equal(observeBudget({...selection,checkedAt:now}).reason,'future-observation');
  assert.equal(observeBudget({...selection,conflictingSourceKeys:[sourceKey]}).reason,'conflict');
  assert.equal(observeBudget({...selection,budget:{...budget,scope:{...budget.scope,taskId:'TASK-OTHER'}}}).reason,'scope-mismatch');
  const missingTask={...b.presence,asOf:later(20),sourceKeys:[]};
  assert.equal(observeBudget({...selection,presence:[missingTask],checkedAt:later(20)}).reason,'stale');
  const unlinked=snapshot([stream('native',100)],1,null,now,false);
  assert.equal(observeBudget({...input(0),history:[unlinked.snapshot],presence:[unlinked.presence]}).reason,'scope-mismatch');
  const actor={scope:'actor' as const,taskId:binding.taskId,projectId:binding.projectId,actorId:'ACTOR-FIXTURE',roleId:'ROLE-FIXTURE',runId:'RUN-FIXTURE',attempt:1,phase:'implement' as const};
  assert.equal(observeBudget({...selection,budget:{...budget,scope:actor}}).reason,'scope-mismatch');
});

test('a demonstrated actor binding permits exactly its own snapshot; role/run/phase mismatch cannot be relabeled',()=>{
  let execution=newExecution(catalogFixture('backend').bundle);
  const event=(fields:Record<string,unknown>)=>{
    const b=execution.binding;
    execution=reduceExecution(execution,{schemaVersion:1,id:'EVENT-'+(execution.stateVersion+1),
      taskId:b.taskId,projectId:b.projectId,specDigest:b.specDigest,planDigest:b.planDigest,policyDigest:b.policyDigest,
      sequence:execution.stateVersion+1,expectedStateVersion:execution.stateVersion,previousEventDigest:execution.lastEventDigest,
      at:later(1000*(execution.stateVersion+1)),actorId:'ACTOR-3',channel:'local-operator',...fields});
  };
  event({kind:'approve-plan',approvalId:'APPROVAL-1',approvalDigest:'b'.repeat(64)});
  event({kind:'reserve-attempt',runId:'RUN-1',attempt:1,reservationRef:'REF-RESERVE',dispatchAuthorizationRef:'REF-AUTH',implementerActorId:'ACTOR-0'});
  event({kind:'dispatch-manual',runId:'RUN-1',reservationRef:'REF-RESERVE'});
  const data={adapter,instanceId,sourceObservationId:'b'.repeat(64),observedScope:'actor',startedAt:later(3000),finishedAt:later(4000),
    durationMs:1000,outcome:'completed',streams:[stream('native',100)]};
  const key=metricSourceKey({adapter,instanceId,sourceObservationId:data.sourceObservationId});
  const selectedScope={scope:'actor' as const,projectId:execution.binding.projectId,taskId:execution.binding.taskId,
    runId:'RUN-1',attempt:1,phase:'implement' as const,actorId:'ACTOR-0',roleId:'ROLE-IMPLEMENTER'};
  const observed=projectExplicitUsage(JSON.parse(JSON.stringify(data)),{...selectedScope,sourceKey:key,
    specDigest:execution.binding.specDigest,planDigest:execution.binding.planDigest,policyDigest:execution.binding.policyDigest,
    bindingRef:'REF-BIND',confirmedAt:later(5000)},execution);
  const sealed=sealUsageSnapshot(observed,1,null,later(6000));
  const selected={...input(0),budget:{...budget,sourceKey:key,scope:selectedScope},history:[sealed],presence:[],checkedAt:later(6000)};
  assert.equal(observeBudget(selected).status,'observed-at-or-over');
  for(const scope of [{...selectedScope,roleId:'ROLE-OTHER'},{...selectedScope,actorId:'ACTOR-OTHER'},
    {...selectedScope,runId:'RUN-OTHER'},{...selectedScope,phase:'validate'}]){
    assert.equal(observeBudget({...selected,budget:{...selected.budget,scope}}).reason,'scope-mismatch');
  }
  assert.equal(observeBudget({...selected,budget:{...selected.budget,scope:{scope:'task',projectId:selectedScope.projectId,taskId:selectedScope.taskId}}}).reason,'scope-mismatch');
});

test('closed budget configuration rejects unsafe limits, wrong dimension, missing selection and extra fields',()=>{
  assert.equal(observeBudget({...input(0),budget:null}).status,'not-configured');
  for(const limit of [0,-1,.1,Infinity,Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>observeBudget(input(0,{limit})),/Invalid/);
  for(const value of [{...budget,dimension:'all'},{...budget,streamId:''},{...budget,sourceKey:'unknown'},
    {...budget,freshForMs:0},{...budget,execute:true},{...budget,scope:{scope:'task',taskId:binding.taskId}}])
    assert.throws(()=>observeBudget({...input(0),budget:value}),/Invalid/);
  const damaged=structuredClone(input(1));damaged.history[0].snapshotDigest='f'.repeat(64);
  assert.throws(()=>observeBudget(damaged),/Invalid/);
});

test('local CLI preview/no writes, bounded strict JSON and generic errors',()=>{
  const run=(args:string[],source='')=>spawnSync(process.execPath,['--import','tsx','src/budget-observation-cli.ts',...args],{input:source,encoding:'utf8'});
  const preview=run([]);assert.equal(preview.status,0);assert.equal(JSON.parse(preview.stdout).executionAuthorized,false);
  const result=run(['--observe'],JSON.stringify(input(70)));assert.equal(result.status,0);assert.equal(JSON.parse(result.stdout).status,'observed-warning');
  for(const [args,body] of [[['--execute'],''],[['--observe'],'{"private":"not for logs"}'],[['--observe'],'{"schemaVersion":1,"schemaVersion":1}'],[['--observe'],' '.repeat(256*1024+1)]] as Array<[string[],string]>){
    const bad=run(args,body);assert.equal(bad.status,1);assert.equal(bad.stdout,'');assert.equal(bad.stderr,'Budget observation failed: invalid or unavailable local input.\n');
  }
});

test('shared browser-safe threshold classifier preserves exact decimal and integer boundaries',async()=>{
  const {classifyBudget}=await import('./delivery/budget-thresholds');
  const check=(v:number|string,d:'totalTokens'|'listPrice',limit:number,partial=false)=>classifyBudget({knownSubtotal:v,observedValue:partial?null:v},{dimension:d,limit});
  assert.equal(check('0.8999999999999999','listPrice',1000000).status,'observed-warning');
  assert.equal(check('9e-1','listPrice',1000000).status,'observed-critical');
  assert.equal(check(100,'totalTokens',100,true).status,'observed-at-or-over');
  assert.equal(check(60,'totalTokens',100,true).reason,'partial-below');
  assert.throws(()=>check(0,'totalTokens',0));
});

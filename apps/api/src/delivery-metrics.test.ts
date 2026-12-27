import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { opencodeMetricsAdapter } from './metrics/opencode';
import { metricSourceKey, projectTaskMetricsImport, projectExplicitUsage, sealUsageSnapshot,
  reconcileUsageSnapshots, metricsView, type MetricBindingV1 } from './delivery/metrics';
import { catalogFixture } from './delivery/catalog-fixtures';
import { startLedger } from './delivery/ledger';
import { projectAgentUsage } from './delivery/agent-registry';
import { deliveryReport } from './delivery/report';
import { newExecution, reduceExecution, type ExecutionStateV1 } from './delivery/execution';

const uuid=(n:number)=>'00000000-0000-0000-0000-'+String(n).padStart(12,'0');
const time=(n:number)=>'2026-01-01T10:00:'+String(n).padStart(2,'0')+'.000Z';
const task=uuid(1);
const base=(n:number,type:string)=>({version:1,id:uuid(n),task,type,time:time(n)});
const start={...base(1,'start'),project:'project-'+'a'.repeat(32),branch:'branch-'+'b'.repeat(32),session:'session-'+'c'.repeat(32),role:'orquestador',model:'desconocido'};
const native={...base(2,'usage'),session:start.session,role:start.role,model:'opencode-go/deepseek-v4.1-flash',source:'native',kind:'primary',
  input:100,output:40,reasoning:10,cache_read:20,cache_write:5,cost:.001,list_cost:null,allowance:null,billing_source:'unknown'};
const go={...native,...base(3,'usage'),source:'go',cost:0,list_cost:.001,allowance:.0007,billing_source:'go-plus'};
const finish={...base(4,'finish'),outcome:'completed'};
function source(){
  const dir=mkdtempSync(join(tmpdir(),'di-delivery-metrics-'));
  const emit=(value:{id:string;[key:string]:unknown})=>writeFileSync(join(dir,value.id+'.json'),JSON.stringify(value),{mode:0o600});
  for(const x of [start,native,go,finish])emit(x);
  const read=()=>opencodeMetricsAdapter.import(dir);
  const report=read();
  const instance='SOURCE-LOCAL';
  const key=metricSourceKey({adapter:report.adapter,instanceId:instance,sourceObservationId:report.tasks[0].taskId});
  const binding:MetricBindingV1={scope:'task',sourceKey:key,taskId:'TASK-DI-01',projectId:'PROJECT-DI',bindingRef:'REF-BIND'};
  return {dir,emit,read,report,instance,key,binding,cleanup:()=>rmSync(dir,{recursive:true,force:true})};
}
test('real #13 adapter snapshot preserves native and Go streams, reasoning included once, actual zero vs estimate',()=>{
  const s=source();
  try{
    const p=projectTaskMetricsImport(s.report,s.instance,[s.binding],time(10));
    const d=p.drafts[0];
    assert.equal(d.binding.scope,'task');assert.equal(d.scopeSemantics,'aggregate-only');
    const [a,b]=d.streams;
    assert.equal(a.id,'native');assert.equal(b.id,'go');
    assert.equal(a.tokens.totalExcludingDoubleCount.observedValue,165);
    assert.equal(b.tokens.totalExcludingDoubleCount.observedValue,165);
    assert.equal(a.tokens.reasoningIncludedInOutput.observedValue,10);
    assert.equal(a.money.estimatedCost.observedValue,'0.001');
    assert.equal(a.money.balanceCharge.observedValue,null);
    assert.equal(b.money.balanceCharge.observedValue,'0');
    assert.equal(b.money.allowanceConsumption.observedValue,'0.0007');
    assert.equal(b.money.listPrice.observedValue,'0.001');
    assert.equal(a.byModel[0].usage.tokens.totalExcludingDoubleCount.observedValue,165);
    const sealed=sealUsageSnapshot(d,1,null,time(10));
    let history=reconcileUsageSnapshots([],sealed);
    history=reconcileUsageSnapshots(history,sealed);
    assert.equal(history.length,1);
    const view=metricsView(history,[p.presence]);
    assert.equal(view.crossStreamTotal,null);assert.equal(view.overlappingScopeTotal,null);assert.equal(view.ledgerEnforced,false);
    assert.equal(view.rows[0].streams.length,2);
    assert.doesNotMatch(JSON.stringify(history),/project-[a-f0-9]{32}|branch-[a-f0-9]{32}|session-[a-f0-9]{32}|orquestador/);
    assert.throws(()=>sealUsageSnapshot(structuredClone(d),1,null,time(10)),/Invalid/);
    assert.throws(()=>reconcileUsageSnapshots([],structuredClone(sealed)),/Invalid/);
  }finally{s.cleanup();}
});
test('replace snapshot, not sum; partial values and absent streams/tasks retain history with degraded coverage',()=>{
  const s=source();
  try{
    const first=projectTaskMetricsImport(s.report,s.instance,[s.binding],time(10));
    const one=sealUsageSnapshot(first.drafts[0],1,null,time(10));let history=reconcileUsageSnapshots([],one);
    s.emit({...native,...base(5,'usage'),input:null,cost:0});
    const second=projectTaskMetricsImport(s.read(),s.instance,[s.binding],time(11));
    const two=sealUsageSnapshot(second.drafts[0],2,one.snapshotDigest,time(11));
    history=reconcileUsageSnapshots(history,two);
    const updated=metricsView(history,[second.presence]).rows[0];
    assert.equal(updated.streams[0].stream.money.estimatedCost.knownSubtotal,'0.001');
    assert.equal(updated.streams[0].stream.money.estimatedCost.observedValue,null);
    assert.equal(updated.streams[0].stream.tokens.totalExcludingDoubleCount.knownSubtotal,165);
    assert.equal(updated.streams[0].stream.tokens.totalExcludingDoubleCount.observedValue,null);
    const changed=structuredClone(s.read());changed.tasks[0].streams=changed.tasks[0].streams.filter(x=>x.id==='native');
    const third=projectTaskMetricsImport(changed,s.instance,[s.binding],time(12));
    const three=sealUsageSnapshot(third.drafts[0],3,two.snapshotDigest,time(12));history=reconcileUsageSnapshots(history,three);
    assert.equal(metricsView(history,[third.presence]).rows[0].streams.find(x=>x.stream.id==='go')?.state,'stale');
    const empty=projectTaskMetricsImport({...changed,tasks:[]},s.instance,[s.binding],time(13));
    const absent=metricsView(history,[empty.presence]).rows[0];
    assert.equal(absent.missingTask,true);
    assert.ok(absent.streams.every(x=>x.state==='stale'&&!x.linkedCurrent));
    const conflicting=projectTaskMetricsImport(changed,s.instance,[s.binding],time(13));
    assert.equal(metricsView(history,[empty.presence,conflicting.presence]).rows[0].conflicted,true);
    assert.equal(metricsView(history,[],[s.key]).rows[0].streams[0].state,'conflict');
    const differentRevision=sealUsageSnapshot(second.drafts[0],3,'a'.repeat(64),time(12));
    assert.throws(()=>reconcileUsageSnapshots(history,differentRevision),/Invalid/);
  }finally{s.cleanup();}
});
test('task mapping is explicit; unlinked kept, later mapping allowed once, cross-task reassignment denied',()=>{
  const s=source();
  try{
    const a=projectTaskMetricsImport(s.report,s.instance,[],time(10));
    const unlinked=sealUsageSnapshot(a.drafts[0],1,null,time(10));
    let history=reconcileUsageSnapshots([],unlinked);
    assert.equal(metricsView(history).rows[0].binding.scope,'unlinked');
    assert.ok(metricsView(history).rows[0].streams.every(x=>!x.linkedCurrent));
    const b=projectTaskMetricsImport(s.report,s.instance,[s.binding],time(11));
    const linked=sealUsageSnapshot(b.drafts[0],2,unlinked.snapshotDigest,time(11));history=reconcileUsageSnapshots(history,linked);
    assert.equal(metricsView(history).rows[0].binding.scope,'task');
    const c=projectTaskMetricsImport(s.report,s.instance,[{...s.binding,taskId:'TASK-OTHER'}],time(12));
    assert.throws(()=>reconcileUsageSnapshots(history,sealUsageSnapshot(c.drafts[0],3,linked.snapshotDigest,time(12))),/Invalid/);
    assert.throws(()=>projectTaskMetricsImport(s.report,s.instance,[s.binding,{...s.binding,taskId:'TASK-OTHER'}],time(12)),/Invalid/);
  }finally{s.cleanup();}
});
function execution() {
  const {bundle}=catalogFixture('backend');
  let s=newExecution(bundle);
  const add=(fields:Record<string,unknown>)=>{
    const b=s.binding;
    s=reduceExecution(s,{schemaVersion:1,id:'EVENT-'+(s.stateVersion+1),taskId:b.taskId,projectId:b.projectId,
      specDigest:b.specDigest,planDigest:b.planDigest,policyDigest:b.policyDigest,sequence:s.stateVersion+1,
      expectedStateVersion:s.stateVersion,previousEventDigest:s.lastEventDigest,at:time(s.stateVersion+1),actorId:'ACTOR-3',channel:'local-operator',...fields});
  };
  add({kind:'approve-plan',approvalId:'APPROVAL-1',approvalDigest:'b'.repeat(64)});
  add({kind:'reserve-attempt',runId:'RUN-1',attempt:1,reservationRef:'REF-RESERVE',dispatchAuthorizationRef:'REF-AUTH',implementerActorId:'ACTOR-0'});
  add({kind:'dispatch-manual',runId:'RUN-1',reservationRef:'REF-RESERVE'});
  return s as ExecutionStateV1;
}
test('detailed adapter may bind a demonstrated actor/run; cannot relabel a task aggregate or mismatched actor',()=>{
  const s=source();
  try{
    const run=execution(),b=run.binding;
    const input={adapter:{id:'generic-fixture',version:1},instanceId:'SOURCE-GENERIC',sourceObservationId:'a'.repeat(64),
      observedScope:'actor',startedAt:time(3),finishedAt:time(4),durationMs:1000,outcome:'completed',
      streams:structuredClone(s.report.tasks[0].streams)};
    const key=metricSourceKey({adapter:input.adapter,instanceId:input.instanceId,sourceObservationId:input.sourceObservationId});
    const binding={scope:'actor',sourceKey:key,taskId:b.taskId,projectId:b.projectId,specDigest:b.specDigest,planDigest:b.planDigest,
      policyDigest:b.policyDigest,runId:'RUN-1',attempt:1,phase:'implement',actorId:'ACTOR-0',roleId:'ROLE-IMPLEMENTER',
      bindingRef:'REF-DEMONSTRATED',confirmedAt:time(5)};
    const draft=projectExplicitUsage(input,binding,run);
    assert.equal(draft.binding.scope,'actor');assert.equal(draft.scopeSemantics,'explicit-scope-snapshot');
    const snapshot=sealUsageSnapshot(draft,1,null,time(6));
    const history=reconcileUsageSnapshots([],snapshot);
    assert.equal(metricsView(history).rows[0].binding.scope,'actor');
    const selection={sourceKey:key,actorId:binding.actorId,binding:{projectId:b.projectId,taskId:b.taskId,runId:'RUN-1',attempt:1,roleId:'ROLE-IMPLEMENTER'}};
    const usage=projectAgentUsage(history,[],selection);
    assert.equal(usage?.length,2);
    assert.equal(usage?.find(s=>s.id==='native')?.tokens.knownSubtotal,165);
    assert.equal(usage?.find(s=>s.id==='go')?.balanceChargeUsd.knownSubtotal,'0');
    const cache=usage?.find(s=>s.id==='native')?.cacheBreakdown;
    assert.equal(cache?.kind,'actor-bound-usage-v1');assert.equal(cache?.asOf,time(6));
    assert.equal(cache?.aggregate.tokens.uncachedInput.observedValue,100);
    assert.equal(cache?.aggregate.tokens.cacheRead.observedValue,20);
    assert.equal(cache?.aggregate.tokens.cacheWrite.observedValue,5);
    assert.equal(cache?.aggregate.tokens.outputIncludingReasoning.observedValue,40);
    assert.equal(cache?.models[0].model,'opencode-go/deepseek-v4.1-flash');
    assert.equal(cache?.models[0].usage.tokens.reasoningIncludedInOutput.observedValue,10);
    assert.equal(cache?.omittedModels,0);
    assert.equal(projectAgentUsage(history,[],{...selection,actorId:'ACTOR-OTHER'}),null);
    assert.equal(projectAgentUsage(history,[],selection,[key]),null);
    assert.throws(()=>projectExplicitUsage(input,{...binding,actorId:'ACTOR-OTHER'},run),/Invalid/);
    assert.throws(()=>projectExplicitUsage(input,{...binding,runId:'RUN-OTHER'},run),/Invalid/);
    const legacy={...input,adapter:s.report.adapter};
    assert.throws(()=>projectExplicitUsage(legacy,{...binding,sourceKey:metricSourceKey({adapter:legacy.adapter,instanceId:legacy.instanceId,sourceObservationId:legacy.sourceObservationId})},run),/Invalid/);
    assert.throws(()=>projectTaskMetricsImport(s.report,s.instance,[binding],time(5)),/Invalid/);
  }finally{s.cleanup();}
});
test('invalid metric coverage, unsafe numeric totals and malformed legacy snapshots are rejected, not cleaned to zero',()=>{
  const s=source();
  try{
    const report=structuredClone(s.report);
    report.tasks[0].streams[0].tokens.totalExcludingDoubleCount.observedValue=175;
    report.tasks[0].streams[0].tokens.totalExcludingDoubleCount.knownSubtotal=175;
    assert.throws(()=>projectTaskMetricsImport(report,s.instance,[s.binding],time(10)),/Invalid/);
    const negative=structuredClone(s.report);
    negative.tasks[0].streams[0].money.estimatedCost.knownSubtotal=-1;
    assert.throws(()=>projectTaskMetricsImport(negative,s.instance,[s.binding],time(10)),/Invalid/);
    const ambiguous=structuredClone(s.report);
    ambiguous.tasks[0].streams[0].money.estimatedCost.knownSubtotal=0;
    ambiguous.tasks[0].streams[0].money.estimatedCost.observedValue=0;
    assert.throws(()=>projectTaskMetricsImport(ambiguous,s.instance,[s.binding],time(10)),/Invalid/);
  }finally{s.cleanup();}
});

test('local delivery report displays only explicitly mapped task streams, not a fellow task or unlinked observations',()=>{
  const s=source();try{
    const f=catalogFixture('backend'),binding={...s.binding,taskId:f.bundle.plan.taskId,projectId:f.bundle.plan.projectId};
    const p=projectTaskMetricsImport(s.report,s.instance,[binding],time(10));
    const q=projectTaskMetricsImport(s.report,'SOURCE-OTHER',[],time(10));
    const history=[sealUsageSnapshot(p.drafts[0],1,null,time(10)),sealUsageSnapshot(q.drafts[0],1,null,time(10))];
    const report=deliveryReport(f.bundle,startLedger(f.bundle),time(12),{schemaVersion:1,metricSnapshots:history,metricPresence:[p.presence,q.presence],conflictingSourceKeys:[],intervals:[]});
    assert.equal(report.metrics.rows.length,1);assert.equal(report.metrics.unlinkedOrOtherTaskCount,1);
    assert.equal(report.metrics.rows[0].streams.length,2);
    assert.equal(report.metrics.crossStreamTotal,null);
    assert.equal(report.resources.completedTotal,null);
  }finally{s.cleanup();}
});

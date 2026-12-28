import assert from 'node:assert/strict';
import { test } from '@playwright/test';
import { MAX_TASK_BUDGET_ALERTS,projectTaskBudgetAttention } from '../src/task-budget-attention';
import { budgetKey,parseBudgets,taskReadWindow,taskThreshold,updateBudget,validTaskFeed } from '../src/task-usage';
import type { BudgetDimension } from '../../api/src/delivery/budget-thresholds';

const at='2026-01-01T10:00:00.000Z';
const time=(ms:number)=>new Date(Date.parse(at)+ms).toISOString();
const taskId='a'.repeat(64),otherId='b'.repeat(64);
const m=(n:number|null,partial=true)=>({knownSubtotal:n,observedValue:partial?null:n,knownObservations:n===null?0:1,missingObservations:partial?(n===null?2:1):0});
const stream=(id:string,n:number)=>({id,observations:2,tokens:{uncachedInput:m(n),outputIncludingReasoning:m(0),reasoningIncludedInOutput:m(0),cacheRead:m(0),cacheWrite:m(0),totalExcludingDoubleCount:m(n)},
  money:{currency:'USD',estimatedCost:m(0.7),listPrice:m(0.9),balanceCharge:m(null),allowanceConsumption:m(1)}});
const complete=(n:number)=>{const s=stream('complete',n);return {...s,observations:1,tokens:{uncachedInput:m(n,false),outputIncludingReasoning:m(0,false),reasoningIncludedInOutput:m(0,false),cacheRead:m(0,false),cacheWrite:m(0,false),totalExcludingDoubleCount:m(n,false)},
  money:{currency:'USD',estimatedCost:m(0.1,false),listPrice:m(0.1,false),balanceCharge:m(0,false),allowanceConsumption:m(0,false)}};};
const declaration={status:'absent',match:null,declarationPersisted:false,conflictAttempt:false,sourceInstanceVerified:false,bindingApplied:false,attribution:'none'};
const task=(id:string)=>({taskId:id,binding:'unlinked-task',usageCoverage:'partial',streams:[stream('native',100),stream('go',60),complete(30)],declaration});
function feed(tasks=[task(taskId),task(otherId)],checkedAt=at,readAt:string|null=at,cached=false,status='ok'){
  return {schemaVersion:1,checkedAt,readAt,cached,status,readOnly:true,executionAuthorized:false,ledgerEnforced:false,
    attribution:'source-task-only',crossStreamTotal:null,sourceFreshness:'not-observed',linkDeclarations:{status:'ok',sourceInstanceVerified:false,matchScope:'observation-digest-only',bindingApplied:false,attribution:'none'},
    snapshot:status==='ok'?{adapter:{id:'opencode',version:1},coverage:'partial',omittedEvents:1,totalTasks:tasks.length,returnedTasks:tasks.length,omittedTasks:0,tasks}:null};
}
const budget=(taskId:string,streamId:string,dimension:BudgetDimension,limit:number)=>updateBudget([],{adapterId:'opencode',adapterVersion:1,taskId,streamId,dimension},limit)[0];
const native=budget(taskId,'native','totalTokens',100),go=budget(taskId,'go','totalTokens',100),price=budget(taskId,'native','listPrice',1_000_000);

test('exact imported task and dimension use existing thresholds, partial lower bound and unlinked semantics',()=>{
  const prefs=parseBudgets(JSON.stringify({schemaVersion:1,entries:[native,go,price,budget(taskId,'go','listPrice',1_200_000),budget(taskId,'complete','totalTokens',100),budget(taskId,'native','balanceCharge',100)]}));
  const input=feed();assert.ok(validTaskFeed(input));
  const result=projectTaskBudgetAttention(input,prefs,true,null);
  assert.equal(result.configured,6);assert.equal(result.below,1);assert.equal(result.total,5);
  assert.deepEqual(result.alerts.map(x=>x.status),['observed-at-or-over','observed-critical','observed-warning','unknown','unknown']);
  const one=result.alerts.find(x=>x.id===budgetKey(native))!;
  assert.equal(one.subtotal,100);assert.equal(one.metricCoverage,'partial');assert.equal(one.readAt,at);assert.equal(one.streamId,'native');
  assert.equal(one.attribution,'unlinked-task');assert.equal(one.sourceFreshness,'not-observed');assert.equal(one.taskId,taskId);
  assert.equal(result.alerts.find(x=>x.id===budgetKey(go))?.reason,'partial-below');
  assert.equal(result.alerts.find(x=>x.id===budgetKey(price))?.subtotal,0.9);
  assert.equal(result.alerts.find(x=>x.dimension==='balanceCharge')?.reason,'no-value');
  assert.equal(result.alerts.some(x=>x.taskId===otherId),false);
  assert.doesNotMatch(JSON.stringify(result),/sessionId|agentId|executionAuthorized|prompt|crossStream/);
  assert.equal(taskThreshold(m(0.9),'listPrice',1_000_000).status,'observed-critical');
});

test('valid cached import remains explicitly historical; stale, future or inconsistent read and transport loss are indeterminate',()=>{
  const cached=feed(undefined,time(59_999),at,true);assert.ok(validTaskFeed(cached));assert.equal(taskReadWindow(cached),'observed');
  const observation=projectTaskBudgetAttention(cached,[native],true,null).alerts[0];
  assert.equal(observation.status,'observed-at-or-over');assert.equal(observation.cached,true);assert.equal(observation.sourceFreshness,'not-observed');
  const cases:[unknown,'transport'|'invalid-read'|'stale-read'|null,string][]=[
    [feed(undefined,time(60_000),at,true),null,'stale-read'],[feed(undefined,at,time(1),true),null,'invalid-read'],
    [feed(undefined,time(1),at,false),null,'invalid-read'],[feed(), 'transport','transport'],[null,'stale-read','stale-read'],
    [feed([],at,null,false,'not-configured'),null,'source-unavailable'],[feed([],at,null,false,'remote-disabled'),null,'source-unavailable'],
    [feed([],at,at,true,'unavailable'),null,'source-unavailable'],[null,null,'source-unavailable']
  ];
  for(const [input,loss,reason] of cases){
    const result=projectTaskBudgetAttention(input,[native],true,loss);
    assert.equal(result.configured,1);assert.equal(result.below,0);assert.equal(result.alerts.length,1);
    assert.equal(result.alerts[0].reason,reason);assert.equal(result.alerts[0].status,'unknown');assert.equal(result.alerts[0].subtotal,null);
    assert.equal(result.alerts[0].readAt,null);assert.equal(result.alerts[0].cached,null);assert.equal(result.alerts[0].id,budgetKey(native));
  }
  assert.equal(projectTaskBudgetAttention(feed(),[native],true,null).alerts[0].status,'observed-at-or-over');
});

test('wrong adapter/version/task/stream, omitted tasks and malformed or linked sources fail closed without borrowing other totals',()=>{
  const base=feed();
  for(const wrong of [{...native,adapterId:'different'},{...native,adapterVersion:2},{...native,taskId:'c'.repeat(64)},{...native,streamId:'missing'}]){
    const result=projectTaskBudgetAttention(base,[wrong],true,null);assert.equal(result.alerts[0].status,'unknown');assert.equal(result.alerts[0].subtotal,null);
  }
  const truncated={...base,snapshot:{...base.snapshot!,tasks:[task(otherId)],totalTasks:2,returnedTasks:1,omittedTasks:1}};
  assert.equal(projectTaskBudgetAttention(truncated,[native],true,null).alerts[0].reason,'task-not-observed');
  for(const invalid of [{...base,sourceFreshness:'live'},{...base,attribution:'session'},{...base,snapshot:{...base.snapshot!,tasks:[{...task(taskId),binding:'linked-task'}],totalTasks:1,returnedTasks:1}},
    {...base,snapshot:{...base.snapshot!,tasks:[task(taskId),task(taskId)]}}]){
    const result=projectTaskBudgetAttention(invalid,[native],true,null);assert.equal(result.alerts[0].reason,'invalid-read');assert.equal(result.alerts[0].subtotal,null);
  }
  const none={...base,snapshot:{...base.snapshot!,tasks:[{...task(taskId),usageCoverage:'none'}],totalTasks:1,returnedTasks:1}};
  assert.equal(projectTaskBudgetAttention(none,[native],true,null).alerts[0].reason,'task-not-observed');
});

test('bounded deterministic priority preserves unknown configured budgets and invalid storage is not an empty healthy queue',()=>{
  const tasks=Array.from({length:32},(_,i)=>({...task(i.toString(16).padStart(64,'0')),streams:[stream('native',i<16?100:10)]}));
  const budgets=tasks.map(t=>budget(t.taskId,'native','totalTokens',100));
  const result=projectTaskBudgetAttention(feed(tasks),budgets,true,null);
  assert.equal(result.configured,32);assert.equal(result.total,32);assert.equal(result.omitted,16);assert.equal(result.alerts.length,MAX_TASK_BUDGET_ALERTS);
  assert.ok(result.alerts.every(x=>x.status==='observed-at-or-over'));
  assert.deepEqual(projectTaskBudgetAttention(feed([...tasks].reverse()),[...budgets].reverse(),true,null),result);
  for(const prefs of [[native,native],[{...native,limit:0}],[...budgets,native]]){
    const invalid=projectTaskBudgetAttention(feed(),prefs,true,null);assert.equal(invalid.status,'unavailable');assert.equal(invalid.configured,null);
  }
  const invalid=projectTaskBudgetAttention(feed(),[native],false,null);assert.equal(invalid.status,'unavailable');assert.equal(invalid.below,null);
});

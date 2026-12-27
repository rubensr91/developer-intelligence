import assert from 'node:assert/strict';
import { test } from '@playwright/test';
import type { AgentFeed,AgentRow } from '../src/agent-console.component';
import { MAX_SESSION_BUDGET_ALERTS,projectSessionBudgetAttention } from '../src/session-budget-attention';
import { parseSessionBudgets,sessionBudgetKey,sessionSelection,sessionThreshold,updateSessionBudget,type SessionBudget } from '../src/session-budget';
import type { BudgetDimension } from '../../api/src/delivery/budget-thresholds';

const at='2026-01-01T10:00:00.000Z';
const source={instanceId:'INSTANCE-DEMO',adapter:'opencode',version:'2.6.6',mode:'external' as const,status:'observed' as const,observedAt:at};
const money={knownSubtotal:'0.9',knownObservations:1,missingObservations:1};
const missing={knownSubtotal:null,knownObservations:0,missingObservations:1};
function stream(id:string,n:number,partial=true){return {id,tokens:{knownSubtotal:n,knownObservations:1,missingObservations:partial?1:0},
  estimatedCostUsd:money,listPriceUsd:money,balanceChargeUsd:missing,allowanceConsumptionUsd:money};}
const row:AgentRow={instanceId:source.instanceId,sessionId:'SESSION-ONE',agentId:'AGENT-ONE',adapter:source.adapter,adapterVersion:source.version,mode:source.mode,
  binding:null,model:null,startedAt:at,heartbeatAt:at,lastActivityAt:at,effectiveState:'active',usage:[stream('native',100),stream('go',60),stream('complete',30,false)],
  events:[{revision:1,at,state:'active',kind:'registered',referenceId:null}],readOnly:true};
const feed=(sessions=[row],sources:AgentFeed['sources']=[source],checkedAt=at,status:AgentFeed['status']='ok'):AgentFeed=>({schemaVersion:1,readOnly:true,checkedAt,status,sources,sessions});
function budget(row:AgentRow,streamId:string,dimension:BudgetDimension,limit:number):SessionBudget {
  const selected=sessionSelection(row,row.usage!.find(s=>s.id===streamId)!,dimension);assert.ok(selected);
  return updateSessionBudget([],selected,limit)[0];
}
const native=budget(row,'native','totalTokens',100),go=budget(row,'go','totalTokens',100),price=budget(row,'native','listPrice',1_000_000);

test('current exact local stream/dimension uses same 70/90/100 thresholds with lower-bound partial coverage',()=>{
  const prefs=[native,go,price,budget(row,'go','listPrice',1_200_000),budget(row,'complete','totalTokens',100),budget(row,'native','balanceCharge',100)];
  const parsed=parseSessionBudgets(JSON.stringify({schemaVersion:1,entries:prefs}));
  const data=projectSessionBudgetAttention(feed(),parsed,true,false);
  assert.equal(data.configured,6);assert.equal(data.below,1);assert.equal(data.total,5);
  assert.deepEqual(data.alerts.map(x=>x.status),['observed-at-or-over','observed-critical','observed-warning','unknown','unknown']);
  const one=data.alerts.find(x=>x.id===sessionBudgetKey(native))!;
  assert.equal(one.subtotal,100);assert.equal(one.coverage,'partial');assert.equal(one.observedAt,at);assert.equal(one.streamId,'native');
  assert.equal(one.dimension,'totalTokens');assert.equal(one.sessionId,row.sessionId);assert.equal(one.agentId,row.agentId);
  const two=data.alerts.find(x=>x.id===sessionBudgetKey(go))!;assert.equal(two.subtotal,60);assert.equal(two.reason,'partial-below');
  const cost=data.alerts.find(x=>x.id===sessionBudgetKey(price))!;assert.equal(cost.subtotal,'0.9');assert.equal(cost.dimension,'listPrice');
  const absent=data.alerts.find(x=>x.dimension==='balanceCharge')!;assert.equal(absent.subtotal,null);assert.equal(absent.coverage,'unknown');
  assert.equal(absent.reason,'no-value');
  // Neither 100+60 tokens nor cost dimensions are summed and observed-below
  // is a count of explicitly current summaries, not a resolution history.
  assert.equal(data.alerts.some(x=>x.streamId==='complete'),false);
  assert.deepEqual(projectSessionBudgetAttention(feed(),[native],true,false).alerts,projectSessionBudgetAttention(feed(),[native],true,false).alerts);
});

test('loss, stale, missing, fixture or exact identity mismatch remains indeterminate and carries no historical subtotal as current',()=>{
  const cases:[AgentFeed|null,boolean][]=[
    [null,false],[feed(),true],[feed([],[],'2026-01-01T10:00:01.000Z','unavailable'),false],
    [feed([{...row,effectiveState:'unknown'}],[{...source,status:'unknown'}]),false],
    [feed([{...row,effectiveState:'stopped'}],[{...source,status:'stale'}],'2026-01-01T10:02:01.000Z'),false],
    [feed([{...row,effectiveState:'failed'}],[{...source,coverage:{selected:2,unavailable:1}}],at,'partial'),false],
    [feed([{...row,usage:null}]),false],[feed([{...row,usage:[stream('wrong',999)]}]),false],
    [feed([{...row,sessionId:'SESSION-OTHER',usage:[stream('native',999)]}]),false],
    [feed([{...row,adapterVersion:'2.7.0'}],[{...source,version:'2.7.0'}]),false],
    [feed([{...row,mode:'fixture'}],[{...source,mode:'fixture'}]),false],
    [feed([{...row,heartbeatAt:'2026-01-01T10:00:01.000Z'}]),false],
    [feed([{...row,usage:[stream('native',101),stream('native',999)]}]),false],
    [feed([row,row]),false]
  ];
  for(const [input,lost] of cases){
    const result=projectSessionBudgetAttention(input,[native],true,lost);
    assert.equal(result.configured,1);assert.equal(result.below,0);assert.equal(result.alerts.length,1);
    assert.equal(result.alerts[0].status,'unknown');assert.equal(result.alerts[0].id,sessionBudgetKey(native));
    assert.equal(result.alerts[0].subtotal,null);assert.equal(result.alerts[0].observedAt,null);
    assert.equal(result.alerts[0].coverage,'unknown');
  }
  assert.equal(projectSessionBudgetAttention(feed([row],[{...source,coverage:{selected:2,unavailable:1}}],at,'partial'),[native],true,false).alerts[0].status,'observed-at-or-over');
  assert.equal(projectSessionBudgetAttention(feed(),[native],true,false).alerts[0].status,'observed-at-or-over');
  const zero={...row,usage:[stream('native',0,false)]};
  const below=projectSessionBudgetAttention(feed([zero]),[native],true,false);
  assert.equal(below.below,1);assert.deepEqual(below.alerts,[]);
});

test('malformed local preferences or metric do not masquerade as an empty or below-threshold queue',()=>{
  for(const prefs of [[native,native],[{...native,mode:'fixture'} as unknown as SessionBudget],[{...native,limit:0}],[{...native,streamId:'/private/path'}]]){
    const result=projectSessionBudgetAttention(feed(),prefs,true,false);
    assert.equal(result.status,'unavailable');assert.equal(result.configured,null);assert.deepEqual(result.alerts,[]);
  }
  const destroyed=projectSessionBudgetAttention(feed(),[native],false,false);
  assert.equal(destroyed.status,'unavailable');assert.equal(destroyed.below,null);
  const malformed={...row,usage:[{...stream('native',100),tokens:{knownSubtotal:100,knownObservations:0,missingObservations:0}}]};
  assert.equal(projectSessionBudgetAttention(feed([malformed]),[native],true,false).alerts[0].reason,'invalid-metric');
  assert.equal(projectSessionBudgetAttention(feed(),[],true,false).configured,0);
});

test('at most 16 prioritized visible rows out of 32 explicit preferences, stable deterministic order and omitted count',()=>{
  const sessions=Array.from({length:32},(_,i)=>({...row,sessionId:`SESSION-${i}`,agentId:`AGENT-${i}`,usage:[stream('native',i<16?100:10)]}));
  const entries=sessions.map(s=>budget(s,'native','totalTokens',100));
  const data=projectSessionBudgetAttention(feed(sessions),entries,true,false);
  assert.equal(data.configured,32);assert.equal(data.total,32);assert.equal(data.below,0);assert.equal(data.omitted,16);
  assert.equal(data.alerts.length,MAX_SESSION_BUDGET_ALERTS);assert.ok(data.alerts.every(x=>x.status==='observed-at-or-over'));
  assert.deepEqual(projectSessionBudgetAttention(feed([...sessions].reverse()),[...entries].reverse(),true,false),data);
  assert.equal(projectSessionBudgetAttention(feed(sessions),[...entries,native],true,false).status,'unavailable');
});


test('previously saved legacy OpenCode input-output limits remain explicitly indeterminate, never a normalized threshold',()=>{
  const legacy=stream('opencode-input-output',50000,false);
  const oldRow={...row,usage:[legacy]};
  const saved=[{...native,streamId:legacy.id,limit:1},{...price,streamId:legacy.id,limit:1}];
  const prefs=parseSessionBudgets(JSON.stringify({schemaVersion:1,entries:saved}));
  assert.equal(sessionSelection(oldRow,legacy,'totalTokens'),null);
  assert.deepEqual(sessionThreshold(legacy,'totalTokens',1),{status:'unknown',reason:'unverified-total'});
  assert.deepEqual(sessionThreshold(legacy,'listPrice',1),{status:'unknown',reason:'unverified-total'});
  const result=projectSessionBudgetAttention(feed([oldRow]),prefs,true,false);
  assert.equal(result.configured,2);assert.equal(result.below,0);assert.equal(result.alerts.length,2);
  for(const alert of result.alerts){
    assert.equal(alert.status,'unknown');assert.equal(alert.reason,'unverified-total');assert.equal(alert.subtotal,null);
    assert.equal(alert.coverage,'unknown');assert.equal(alert.observedAt,null);
  }
  assert.equal(projectSessionBudgetAttention(feed(),[native],true,false).alerts[0].status,'observed-at-or-over');
});

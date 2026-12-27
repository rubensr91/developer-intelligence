import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ObservedMetricV1, UsageStreamV1, UsageV1, MetricsImportV1 } from './metrics/contract';
import { cacheEfficiency } from './delivery/cache-efficiency';
import { metricSourceKey, projectTaskMetricsImport, sealUsageSnapshot, reconcileUsageSnapshots } from './delivery/metrics';

const metric=(value:number|null):ObservedMetricV1=>({
  knownSubtotal:value,observedValue:value,knownObservations:value===null?0:1,missingObservations:value===null?1:0,
});
function usage(uncached:number|null,read:number|null,write:number|null,output:number|null=10,reasoning:number|null=3):UsageV1{
  const sum=[uncached,read,write,output];
  const total=sum.every(v=>v!==null)?sum.reduce<number>((s,v)=>s+v!,0):null;
  // A known observation may overflow when summed with another token field.
  // #80 permits this exact observation count with a null representable sum.
  const totalMetric=total!==null&&!Number.isSafeInteger(total)?
    {knownSubtotal:null,observedValue:null,knownObservations:1,missingObservations:0}:metric(total);
  return {observations:1,tokens:{
    uncachedInput:metric(uncached),cacheRead:metric(read),cacheWrite:metric(write),
    outputIncludingReasoning:metric(output),reasoningIncludedInOutput:metric(reasoning),totalExcludingDoubleCount:totalMetric,
  },money:{currency:'USD',estimatedCost:metric(null),listPrice:metric(null),balanceCharge:metric(null),allowanceConsumption:metric(null)}};
}
const stream=(id:string,u:UsageV1):UsageStreamV1=>({id,...u,byModel:[]});
const adapter={id:'fixture',version:1},instanceId='SOURCE-TEST',taskId='a'.repeat(64);
const key=metricSourceKey({adapter,instanceId,sourceObservationId:taskId});
const selection={sourceKey:key,streamId:'native'};
const binding={scope:'task',sourceKey:key,taskId:'TASK-TEST',projectId:'PROJECT-TEST',bindingRef:'REF-TEST'};
const t=(n:number)=>`2026-01-01T10:00:${String(n).padStart(2,'0')}.000Z`;
function projected(streams:UsageStreamV1[],n=1,linked=true){
  const report:MetricsImportV1={schemaVersion:1,adapter,coverage:'partial',omittedEvents:0,tasks:[{
    taskId,startedAt:null,finishedAt:null,durationMs:null,outcome:'unknown',usageCoverage:streams.length?'partial':'none',streams,
  }]};
  return projectTaskMetricsImport(report,instanceId,linked?[binding]:[],t(n));
}
function fixture(streams:UsageStreamV1[],linked=true){
  const p=projected(streams,1,linked);
  return {history:reconcileUsageSnapshots([],sealUsageSnapshot(p.drafts[0],1,null,t(1))),presence:[p.presence]};
}

test('token-weighted cache share is within a selected stream; output and included reasoning remain separate',()=>{
  const native=usage(100,20,5,40,10),go=usage(1,99,0);
  const f=fixture([{...stream('native',native),byModel:[{model:'fixture/model',usage:structuredClone(native)}]},stream('go',go)]);
  const result=cacheEfficiency(f.history,selection,f.presence);
  assert.equal(result.status,'observed');assert.equal(result.coverage,'partial');
  assert.deepEqual(result.ratio,{cacheReadTokens:'20',inputTokens:'125',basisPoints:1600});
  assert.equal(result.tokenBreakdown?.outputIncludingReasoning.observedValue,40);
  assert.equal(result.tokenBreakdown?.reasoningIncludedInOutput.observedValue,10);
  assert.deepEqual(result.advice,['review-stable-prefix','review-cache-write-pricing']);
  assert.equal(result.estimatedSavingsUsd,null);assert.equal(result.executionAuthorized,false);
  assert.deepEqual(cacheEfficiency(f.history,{...selection,streamId:'go'},f.presence).ratio,
    {cacheReadTokens:'99',inputTokens:'100',basisPoints:9900});
  assert.deepEqual(cacheEfficiency(f.history,{...selection,model:'fixture/model'},f.presence).ratio,result.ratio);
  assert.equal(cacheEfficiency(f.history,{...selection,model:'fixture/absent'},f.presence).reason,'model-not-observed');
});

test('missing input metrics never become a ratio; zero read with nonzero input is observed zero, empty denominator unknown',()=>{
  for(const u of [usage(null,20,1),usage(100,null,1),usage(100,20,null)]){
    const f=fixture([stream('native',u)]),r=cacheEfficiency(f.history,selection,f.presence);
    assert.equal(r.status,'unknown');assert.equal(r.reason,'input-incomplete');assert.equal(r.ratio,null);
    assert.ok(r.tokenBreakdown);assert.equal(r.coverage,'partial');
  }
  const f=fixture([stream('native',usage(100,0,0,null,null))]);
  const zero=cacheEfficiency(f.history,selection,f.presence);
  assert.equal(zero.status,'observed');assert.deepEqual(zero.ratio,{cacheReadTokens:'0',inputTokens:'100',basisPoints:0});
  const empty=fixture([stream('native',usage(0,0,0,0,0))]);
  assert.equal(cacheEfficiency(empty.history,selection,empty.presence).reason,'no-observed-input');
  assert.equal(cacheEfficiency(empty.history,selection,empty.presence).ratio,null);
});

test('known subtotals with missing rows are not complete input observations',()=>{
  const u=usage(100,20,5),partial:UsageV1={...u,observations:2};
  partial.tokens={uncachedInput:{knownSubtotal:100,observedValue:null,knownObservations:1,missingObservations:1},
    cacheRead:{knownSubtotal:20,observedValue:20,knownObservations:2,missingObservations:0},
    cacheWrite:{knownSubtotal:5,observedValue:5,knownObservations:2,missingObservations:0},
    outputIncludingReasoning:{knownSubtotal:null,observedValue:null,knownObservations:0,missingObservations:2},
    reasoningIncludedInOutput:{knownSubtotal:null,observedValue:null,knownObservations:0,missingObservations:2},
    totalExcludingDoubleCount:{knownSubtotal:null,observedValue:null,knownObservations:0,missingObservations:2}};
  const unknownMoney=()=>({knownSubtotal:null,observedValue:null,knownObservations:0,missingObservations:2});
  partial.money={currency:'USD',estimatedCost:unknownMoney(),listPrice:unknownMoney(),balanceCharge:unknownMoney(),allowanceConsumption:unknownMoney()};
  const f=fixture([stream('native',partial)]);
  const r=cacheEfficiency(f.history,selection,f.presence);
  assert.equal(r.ratio,null);assert.equal(r.reason,'input-incomplete');
  assert.equal(r.tokenBreakdown?.uncachedInput.knownSubtotal,100);
});

test('BigInt denominator and floor basis points avoid precision loss with large input observations',()=>{
  const max=Number.MAX_SAFE_INTEGER,f=fixture([stream('native',usage(max,max,max,0,0))]);
  const r=cacheEfficiency(f.history,selection,f.presence);
  assert.deepEqual(r.ratio,{cacheReadTokens:String(max),inputTokens:(BigInt(max)*3n).toString(),basisPoints:3333});
  assert.equal(r.estimatedSavingsUsd,null);
});

test('latest revision replaces earlier ratios; omitted, stale, conflicted and unlinked selection cannot show ratio',()=>{
  const f=fixture([stream('native',usage(100,20,5)),stream('go',usage(1,99,0))]);
  const next=projected([stream('native',usage(0,1,0))],2);
  const history=reconcileUsageSnapshots(f.history,sealUsageSnapshot(next.drafts[0],2,f.history[0].snapshotDigest,t(2)));
  assert.equal(cacheEfficiency(history,selection,[next.presence]).ratio?.basisPoints,10000);
  const stale=cacheEfficiency(history,{...selection,streamId:'go'},[next.presence]);
  assert.equal(stale.reason,'stale');assert.equal(stale.ratio,null);assert.equal(stale.tokenBreakdown,null);
  assert.equal(cacheEfficiency(history,selection,[{...next.presence,asOf:t(3),sourceKeys:[]}]).reason,'stale');
  assert.equal(cacheEfficiency(history,selection,[next.presence],[key]).reason,'conflict');
  const unlinked=fixture([stream('native',usage(100,20,5))],false);
  assert.equal(cacheEfficiency(unlinked.history,selection,unlinked.presence).reason,'unlinked');
  assert.equal(cacheEfficiency(history,{...selection,sourceKey:'b'.repeat(64)},[next.presence]).reason,'source-not-observed');
  assert.equal(cacheEfficiency(history,{...selection,streamId:'absent'},[next.presence]).reason,'stream-not-observed');
  assert.throws(()=>cacheEfficiency(history,{...selection,streamId:'*'}));
  assert.throws(()=>cacheEfficiency(history,{...selection,includeOtherStreams:true}));
  const tampered=structuredClone(history);tampered[0].streams[0].tokens.cacheRead.observedValue=999;
  assert.throws(()=>cacheEfficiency(tampered,selection));
});

import type { CacheTariffV1, CacheTariffBindingV1 } from './delivery/cache-tariff';
import { metricSourceKey, projectTaskMetricsImport, reconcileUsageSnapshots, sealUsageSnapshot } from './delivery/metrics';
import type { UsageV1, ObservedMetricV1, MetricsImportV1 } from './metrics/contract';

// This standalone demonstration uses entirely fabricated token observations,
// identities and rates; the normal #80 projector/sealer constructs exact
// provenance at runtime. No real observation, file input or provider call.
const t=(n:number)=>`2026-01-01T10:00:${String(n).padStart(2,'0')}.000Z`;
const metric=(value:number|null):ObservedMetricV1=>({knownSubtotal:value,observedValue:value,
  knownObservations:value===null?0:1,missingObservations:value===null?1:0});
function usage(uncached=100,read=200,write=50,output:number|null=40,reasoning:number|null=10):UsageV1{
  const sum=output===null?null:uncached+read+write+output;
  return {observations:1,tokens:{
    uncachedInput:metric(uncached),cacheRead:metric(read),cacheWrite:metric(write),outputIncludingReasoning:metric(output),
    reasoningIncludedInOutput:metric(reasoning),totalExcludingDoubleCount:sum!==null&&!Number.isSafeInteger(sum)?
      {knownSubtotal:null,observedValue:null,knownObservations:1,missingObservations:0}:metric(sum),
  },money:{currency:'USD',estimatedCost:metric(null),listPrice:metric(null),balanceCharge:metric(null),allowanceConsumption:metric(null)}};
}
const adapter={id:'fixture',version:1},instanceId='SOURCE-TEST',taskId='a'.repeat(64);
const key=metricSourceKey({adapter,instanceId,sourceObservationId:taskId});
const identity={provider:'fixture-provider',model:'fixture/model',api:'fixture-api',tier:'standard',currency:'USD' as const};
const tariff:CacheTariffV1={
  schemaVersion:1,...identity,version:'v1',semantics:'flat-disjoint-input-output-includes-reasoning-v1',
  effectiveFrom:t(0),effectiveUntil:t(10),observedAt:t(0),sourceRef:'https://example.invalid/pricing',sourceDigest:'d'.repeat(64),
  ratesMicroUsdPerMillion:{uncachedInput:'1000000',cacheRead:'100000',cacheWrite:'2000000',outputIncludingReasoning:'3000000'},
};
function fixture(u=usage(),start:string|null=t(1),end:string|null=t(2),linked=true){
  const report:MetricsImportV1={schemaVersion:1,adapter,coverage:'partial',omittedEvents:0,tasks:[{
    taskId,startedAt:start,finishedAt:end,durationMs:null,outcome:'completed',usageCoverage:'partial',
    streams:[{id:'native',...u,byModel:[{model:identity.model,usage:structuredClone(u)}]},
      {id:'other',...usage(100000,100000,0),byModel:[]}],
  }]};
  const p=projectTaskMetricsImport(report,instanceId,linked?[{scope:'task',sourceKey:key,taskId:'TASK-TEST',projectId:'PROJECT-TEST',bindingRef:'REF-TEST'}]:[],t(3));
  const history=reconcileUsageSnapshots([],sealUsageSnapshot(p.drafts[0],1,null,t(3)));
  const binding:CacheTariffBindingV1={schemaVersion:1,sourceKey:key,streamId:'native',snapshotDigest:history[0].snapshotDigest,
    ...identity,semantics:tariff.semantics,coverage:'partial-observed-slice',compatibility:'all-selected-rows-declared-compatible',
    evidenceDigest:'b'.repeat(64),evaluatedAt:t(4)};
  return {history,binding,presence:[p.presence]};
}

const args=process.argv.slice(2);
if(args.length===0||(args.length===1&&args[0]==='--help')){
  process.stdout.write(JSON.stringify({mode:'preview',usage:'cache-tariff-synthetic-fixture --emit (fixed synthetic data only)',executionAuthorized:false})+'\n');
}else if(args.length===1&&args[0]==='--emit'){
  const example=fixture();
  process.stdout.write(JSON.stringify({schemaVersion:1,...example,catalog:[tariff],conflictingSourceKeys:[]},null,2)+'\n');
}else{
  process.stderr.write(JSON.stringify({status:'blocked',code:'invalid-input',executionAuthorized:false})+'\n');
  process.exitCode=1;
}

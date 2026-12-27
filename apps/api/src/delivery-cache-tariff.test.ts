import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { DELIVERY_MAX_BYTES } from './delivery/contracts';
import { canonicalDeliveryJson } from './delivery/snapshots';
import { estimateCacheTariff, type CacheTariffV1, type CacheTariffBindingV1 } from './delivery/cache-tariff';
import { metricSourceKey, projectTaskMetricsImport, reconcileUsageSnapshots, sealUsageSnapshot } from './delivery/metrics';
import type { UsageV1, ObservedMetricV1, MetricsImportV1 } from './metrics/contract';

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

test('charges read and write explicitly, output includes reasoning once; hypothetical baseline is not billing',()=>{
  const f=fixture(),r=estimateCacheTariff(f.history,f.binding,[tariff],f.presence);
  assert.equal(r.status,'estimated');
  // 100*1 + 200*0.1 + 50*2 + 40*3 => 340 microUSD; 350*1 + 40*3 => 470.
  assert.deepEqual(r.estimate,{currency:'USD',observedSliceUsd:'0.00034',uncachedHypothesisUsd:'0.00047',baselineMinusEstimateUsd:'0.00013'});
  assert.equal(r.coverage,'partial-observed-slice');assert.equal(r.observations,1);
  assert.equal(r.tariffVersion,'v1');assert.match(r.tariffDigest!,/^[0-9a-f]{64}$/);assert.match(r.bindingDigest!,/^[0-9a-f]{64}$/);
  assert.equal(r.actualChargeUsd,null);assert.equal(r.allowanceConsumptionUsd,null);
  assert.equal(r.causalSavingsUsd,null);assert.equal(r.executionAuthorized,false);
  assert.equal(r.provenance,'caller-declared-unverified');
});

test('expensive cache writes can make hypothetical uncached cost lower; preserve signed difference',()=>{
  const f=fixture(usage(0,0,50,0,0)),r=estimateCacheTariff(f.history,f.binding,[tariff],f.presence);
  assert.deepEqual(r.estimate,{currency:'USD',observedSliceUsd:'0.0001',uncachedHypothesisUsd:'0.00005',baselineMinusEstimateUsd:'-0.00005'});
});

test('exact valid intervals and immutable version selection; crossing a tariff boundary abstains',()=>{
  const f=fixture();
  const old={...tariff,effectiveUntil:t(1)},next={...structuredClone(tariff),version:'v2',effectiveFrom:t(1),effectiveUntil:t(10)};
  assert.equal(estimateCacheTariff(f.history,f.binding,[old,next],f.presence).tariffVersion,'v2');
  const boundary={...structuredClone(tariff),effectiveUntil:t(2)};
  const later={...structuredClone(next),effectiveFrom:t(2)};
  assert.equal(estimateCacheTariff(f.history,f.binding,[boundary,later],f.presence).reason,'no-compatible-tariff');
  const overlapping={...structuredClone(next),effectiveFrom:t(0)};
  assert.equal(estimateCacheTariff(f.history,f.binding,[old,overlapping],f.presence).reason,'ambiguous-tariff');
  const future={...tariff,observedAt:t(5)};
  assert.equal(estimateCacheTariff(f.history,f.binding,[future],f.presence).reason,'tariff-not-observed-yet');
});

test('requires declared identity and exact selected model/stream snapshot; no cross-stream estimate',()=>{
  const f=fixture();
  for(const key of ['provider','api','tier','model'] as const){
    const bad={...tariff,[key]:'different'};
    assert.equal(estimateCacheTariff(f.history,f.binding,[bad],f.presence).reason,'no-compatible-tariff');
  }
  assert.equal(estimateCacheTariff(f.history,{...f.binding,model:'other'},[tariff],f.presence).reason,'model-not-observed');
  assert.equal(estimateCacheTariff(f.history,{...f.binding,streamId:'other'},[tariff],f.presence).reason,'model-not-observed');
  assert.equal(estimateCacheTariff(f.history,{...f.binding,snapshotDigest:'c'.repeat(64)},[tariff],f.presence).reason,'scope-mismatch');
  assert.equal(estimateCacheTariff(f.history,f.binding,[{...tariff,currency:'EUR'}],f.presence).reason,'invalid-evidence');
});

test('unknown, stale, unlinked or conflicted evidence abstains instead of inventing prices',()=>{
  const f=fixture();
  assert.equal(estimateCacheTariff(f.history,f.binding,[tariff],[]).reason,'not-current');
  assert.equal(estimateCacheTariff(f.history,f.binding,[tariff],[...f.presence,{...f.presence[0],asOf:t(5)}]).reason,'not-current');
  assert.equal(estimateCacheTariff(f.history,f.binding,[tariff],[...f.presence,{...f.presence[0],asOf:t(4),sourceKeys:[]}]).reason,'not-current');
  assert.equal(estimateCacheTariff(f.history,f.binding,[tariff],f.presence,[key]).reason,'not-current');
  const noTime=fixture(usage(),null,t(2));
  assert.equal(estimateCacheTariff(noTime.history,noTime.binding,[tariff],noTime.presence).reason,'unknown-interval');
  const unlinked=fixture(usage(),t(1),t(2),false);
  assert.equal(estimateCacheTariff(unlinked.history,unlinked.binding,[tariff],unlinked.presence).reason,'not-current');
  const incomplete=fixture(usage(100,20,10,null,null));
  const r=estimateCacheTariff(incomplete.history,incomplete.binding,[tariff],incomplete.presence);
  assert.equal(r.reason,'incomplete-observations');assert.equal(r.estimate,null);
  const missingInput=usage();missingInput.tokens.cacheWrite=metric(null);missingInput.tokens.totalExcludingDoubleCount=metric(null);
  const p=fixture(missingInput);
  assert.equal(estimateCacheTariff(p.history,p.binding,[tariff],p.presence).reason,'incomplete-observations');
  const tampered=structuredClone(f.history);tampered[0].streams[0].tokens.cacheRead.observedValue=999;
  assert.equal(estimateCacheTariff(tampered,f.binding,[tariff],f.presence).reason,'invalid-evidence');
});

test('fractional microUSD is exact, zero use is observed zero, unsafe estimated money abstains',()=>{
  const f=fixture(usage(1,1,1,1,1));
  const tiny={...tariff,ratesMicroUsdPerMillion:{uncachedInput:'1',cacheRead:'2',cacheWrite:'3',outputIncludingReasoning:'4'}};
  assert.deepEqual(estimateCacheTariff(f.history,f.binding,[tiny],f.presence).estimate,
    {currency:'USD',observedSliceUsd:'0.00000000001',uncachedHypothesisUsd:'0.000000000007',baselineMinusEstimateUsd:'-0.000000000003'});
  const huge=fixture(usage(Number.MAX_SAFE_INTEGER,1,1,1,0));
  const expensive={...tariff,ratesMicroUsdPerMillion:{...tariff.ratesMicroUsdPerMillion,uncachedInput:'9007199254740991'}};
  assert.equal(estimateCacheTariff(huge.history,huge.binding,[expensive],huge.presence).reason,'overflow');
  const zero=fixture(usage(0,0,0,0,0));
  assert.deepEqual(estimateCacheTariff(zero.history,zero.binding,[tariff],zero.presence).estimate,
    {currency:'USD',observedSliceUsd:'0',uncachedHypothesisUsd:'0',baselineMinusEstimateUsd:'0'});
});

test('strict contract rejects malformed, unsupported and accessor evidence without evaluating it',()=>{
  const f=fixture();
  assert.equal(estimateCacheTariff(f.history,{...f.binding,compatibility:'unknown'},[tariff],f.presence).reason,'invalid-evidence');
  assert.equal(estimateCacheTariff(f.history,f.binding,[{...tariff,ratesMicroUsdPerMillion:{...tariff.ratesMicroUsdPerMillion,cacheWrite:'1e2'}}],f.presence).reason,'invalid-evidence');
  assert.equal(estimateCacheTariff(f.history,f.binding,[{...tariff,sourceRef:'https://example.invalid/?token=private'}],f.presence).reason,'invalid-evidence');
  let called=false;
  const unsafe=Object.defineProperty({...f.binding},'provider',{enumerable:true,get(){called=true;return 'fixture-provider';}});
  assert.equal(estimateCacheTariff(f.history,unsafe,[tariff],f.presence).reason,'invalid-evidence');assert.equal(called,false);
});

const cli=join(__dirname,'cache-tariff-cli.ts');
const cliFixture=()=>({schemaVersion:1,...fixture(),catalog:[structuredClone(tariff)],conflictingSourceKeys:[]});
function runCli(args:string[],input:string|Buffer=''){
  return spawnSync(process.execPath,['--import','tsx',cli,...args],{input,encoding:'utf8',timeout:10000,maxBuffer:1024*1024});
}
function blocked(args:string[],input:string|Buffer){
  const r=runCli(args,input);
  assert.equal(r.status,1,r.error?.message);assert.equal(r.stdout,'');
  assert.deepEqual(JSON.parse(r.stderr),{status:'blocked',code:'invalid-input',executionAuthorized:false});
}
test('local tariff CLI previews without reading input and sealed synthetic fixture matches exact pure result',()=>{
  for(const args of [[],['--help']]){
    const p=runCli(args,'PRIVATE-FIXTURE');
    assert.equal(p.status,0);assert.equal(JSON.parse(p.stdout).mode,'preview');assert.equal(p.stderr,'');
    assert.ok(!p.stdout.includes('PRIVATE-FIXTURE'));
  }
  const generator=join(__dirname,'cache-tariff-synthetic-fixture.ts');
  const generated=spawnSync(process.execPath,['--import','tsx',generator,'--emit'],{encoding:'utf8',timeout:10000});
  assert.equal(generated.status,0,generated.stderr);assert.equal(generated.stderr,'');
  const raw=generated.stdout;
  assert.deepEqual(JSON.parse(raw),cliFixture());
  const f=cliFixture(),p=runCli(['--stdin'],raw),r=estimateCacheTariff(f.history,f.binding,f.catalog,f.presence,f.conflictingSourceKeys);
  assert.equal(p.status,0,p.stderr);assert.equal(p.stderr,'');assert.equal(p.stdout,canonicalDeliveryJson(r)+'\n');
  assert.deepEqual(r.estimate,{currency:'USD',observedSliceUsd:'0.00034',uncachedHypothesisUsd:'0.00047',baselineMinusEstimateUsd:'0.00013'});
  assert.equal(r.actualChargeUsd,null);assert.equal(r.causalSavingsUsd,null);assert.equal(r.executionAuthorized,false);
  assert.ok(!p.stdout.includes('https://example.invalid')&&!p.stdout.includes('fixture-provider'));
});
test('tariff CLI returns valid unknown states and refuses malformed data without leaking fixture content',()=>{
  const f=cliFixture();
  const wrong={...f,binding:{...f.binding,tier:'different'}};
  const unknown=runCli(['--stdin'],JSON.stringify(wrong));assert.equal(unknown.status,0,unknown.stderr);
  assert.equal(JSON.parse(unknown.stdout).reason,'no-compatible-tariff');assert.equal(JSON.parse(unknown.stdout).estimate,null);
  const stale=runCli(['--stdin'],JSON.stringify({...f,presence:[]}));
  assert.equal(stale.status,0,stale.stderr);assert.equal(JSON.parse(stale.stdout).reason,'not-current');
  const input=JSON.stringify(f);
  blocked(['--stdin'],'{"prompt":"PRIVATE-FIXTURE"}');
  blocked(['--stdin'],input.replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1'));
  blocked(['--stdin'],Buffer.from([0xc3,0x28]));
  blocked(['--stdin'],JSON.stringify({...f,binding:{...f.binding,rawPrompt:'PRIVATE-FIXTURE'}}));
  blocked(['--stdin'],JSON.stringify({...f,catalog:[{...f.catalog[0],sourceRef:'https://example.invalid/?fixture=PRIVATE-FIXTURE'}]}));
  const missing={...f} as Partial<typeof f>;delete missing.binding;blocked(['--stdin'],JSON.stringify(missing));
  blocked(['--file','PRIVATE-FIXTURE'],input);blocked(['--stdin','--execute'],input);
  const boundary=input+' '.repeat(DELIVERY_MAX_BYTES-Buffer.byteLength(input));
  assert.equal(runCli(['--stdin'],boundary).status,0);
  blocked(['--stdin'],boundary+' ');
});

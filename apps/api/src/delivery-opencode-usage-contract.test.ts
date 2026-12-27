import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { OPEN_CODE_USAGE_FIXTURE_MAX_BYTES,openCodeUsageProbePlan,openCodeUsageSource,reviewOpenCodeUsageFixture } from './delivery/opencode-usage-contract';

const t=(n:number)=>new Date(Date.UTC(2026,0,1,10,0,n)).toISOString();
const sessionDigest='a'.repeat(64);
const tokens={input:100,output:40,reasoning:10,cache:{read:20,write:5}};
const sample={readAt:t(1),sessionUpdatedAt:t(0),sessionDigest,selectedModel:'fixture/model',tokens};
const fixture={schemaVersion:1,mode:'synthetic-fixture',source:openCodeUsageSource,checkedAt:t(5),
  selection:{sessionDigest,expectedModel:'fixture/model'},reads:[sample]};
function abstains(value:unknown){
  const r=reviewOpenCodeUsageFixture(value);
  assert.equal(r.status,'abstained');assert.equal(r.runtimeVerified,false);assert.equal(r.sourceUsageFreshness,'not-observed');
  assert.equal(r.cacheRatio,null);assert.equal(r.normalizedUsage,null);assert.equal(r.normalizedTotalTokens,null);
  assert.equal(r.providerBilling,null);assert.equal(r.estimatedSavingsUsd,null);assert.equal(r.executionAuthorized,false);
  assert.equal(r.modelCorrelation,'not-observed');assert.equal(r.actorCorrelation,'not-observed');assert.equal(r.streamCorrelation,'not-observed');
  assert.equal(r.coverage,'unknown');assert.equal(r.billingCertified,false);
  return r;
}
test('exact static source allows descriptions only; visible output and reported reasoning are separate, coverage unknown despite all fields',()=>{
  const r=abstains(fixture);
  assert.equal(r.reason,'missing-coverage-and-billed-semantics');
  assert.deepEqual(r.reportedCounters,{reportedInput:100,visibleOutput:40,reportedReasoning:10,reportedCacheRead:20,reportedCacheWrite:5});
  const zero=abstains({...fixture,reads:[{...sample,tokens:{input:0,output:0,reasoning:0,cache:{read:0,write:0}}}]});
  assert.equal(zero.reportedCounters?.reportedCacheRead,0);assert.equal(zero.zeroMeansReportedZeroOnly,true);
});
test('source pin, exact selected session/model and schema prevent pretending current model identifies historical totals',()=>{
  for(const source of [
    {...openCodeUsageSource,version:'2.6.7'},{...openCodeUsageSource,version:'2.6.6-dev'},
    {...openCodeUsageSource,commit:'b'.repeat(40)},{...openCodeUsageSource,endpoint:'/api/chat/completions'}
  ])assert.equal(abstains({...fixture,source}).reason,'unsupported-source');
  assert.equal(abstains({...fixture,reads:[{...sample,sessionDigest:'b'.repeat(64)}]}).reason,'session-mismatch');
  assert.equal(abstains({...fixture,reads:[{...sample,selectedModel:'fixture/other'}]}).reason,'selected-model-mismatch');
  assert.equal(abstains({...fixture,reads:[{...sample,selectedModel:null}]}).reason,'selected-model-mismatch');
  const r=abstains({...fixture,selection:{sessionDigest},reads:[{...sample,selectedModel:null}]});
  assert.equal(r.reason,'missing-coverage-and-billed-semantics');assert.equal(r.modelCorrelation,'not-observed');
});
test('missing fields, foreign inclusive-counter schema, fractional/negative/overflow and content never become normalized evidence',()=>{
  for(const invalid of [
    {...tokens,input:undefined},{...tokens,reasoning:undefined},{...tokens,cache:{read:20}},
    {...tokens,output:40,outputIncludesReasoning:true},{...tokens,input:125,inputIncludesCache:true},
    {...tokens,input:-1},{...tokens,output:0.1},{...tokens,input:Number.MAX_SAFE_INTEGER+1},{...tokens,input:NaN}
  ])assert.equal(abstains({...fixture,reads:[{...sample,tokens:invalid}]}).reason,'invalid-fixture');
  assert.equal(abstains({...fixture,reads:[{...sample,tokens:{...tokens,input:Number.MAX_SAFE_INTEGER}}]}).reason,'unsafe-counter-total');
  assert.equal(abstains({...fixture,mode:'runtime'}).reason,'invalid-fixture');
  assert.equal(abstains({...fixture,reads:[{...sample,privatePrompt:'synthetic unknown field'}]}).reason,'invalid-fixture');
  assert.equal(abstains({...fixture,reads:Array.from({length:9},()=>sample)}).reason,'invalid-fixture');
});
test('fresh read is not fresh usage; stale/future/reordered/replayed read rejected and repeated cumulative totals never sum',()=>{
  assert.equal(abstains({...fixture,checkedAt:t(122)}).reason,'stale-read');
  assert.equal(abstains({...fixture,reads:[{...sample,readAt:t(6)}]}).reason,'future-read');
  assert.equal(abstains({...fixture,reads:[{...sample,sessionUpdatedAt:t(2)}]}).reason,'future-read');
  assert.equal(abstains({...fixture,reads:[sample,sample]}).reason,'replayed-or-reordered-read');
  assert.equal(abstains({...fixture,reads:[{...sample,readAt:t(2)},sample]}).reason,'replayed-or-reordered-read');
  assert.equal(abstains({...fixture,reads:[{...sample,readAt:t(2),sessionUpdatedAt:t(1)},{...sample,readAt:t(3)}]}).reason,'replayed-or-reordered-read');
  const r=abstains({...fixture,reads:[sample,{...sample,readAt:t(2)},{...sample,readAt:t(3),tokens:{...tokens,input:110}}]});
  assert.equal(r.duplicateSummaries,1);assert.equal(r.reportedCounters?.reportedInput,110);
  assert.deepEqual(r,reviewOpenCodeUsageFixture({...fixture,reads:[sample,{...sample,readAt:t(2)},{...sample,readAt:t(3),tokens:{...tokens,input:110}}]}));
});
test('offline CLI bounded, duplicate JSON and raw content fail closed; plan has no execution/network authority',()=>{
  const cli=(args:string[],input='')=>spawnSync(process.execPath,['--import','tsx','src/opencode-usage-contract-cli.ts',...args],{input,encoding:'utf8',timeout:10_000});
  const preview=cli([],'ignored');assert.equal(preview.status,0);assert.equal(JSON.parse(preview.stdout).status,'preview');
  const plan=cli(['--probe-plan']);assert.equal(plan.status,0);assert.deepEqual(JSON.parse(plan.stdout),openCodeUsageProbePlan());
  assert.equal(openCodeUsageProbePlan().networkAuthorized,false);assert.equal(openCodeUsageProbePlan().providerCallsAuthorized,false);
  const good=cli(['--review-fixture'],JSON.stringify(fixture));assert.equal(good.status,0);assert.deepEqual(JSON.parse(good.stdout),reviewOpenCodeUsageFixture(fixture));
  for(const invalid of ['{"schemaVersion":1,"schemaVersion":1}',' '.repeat(OPEN_CODE_USAGE_FIXTURE_MAX_BYTES+1),'synthetic marker']){
    const bad=cli(['--review-fixture'],invalid);assert.equal(bad.status,1);assert.doesNotMatch(bad.stderr,/synthetic marker/);
  }
  assert.equal(cli(['--execute']).status,1);
});

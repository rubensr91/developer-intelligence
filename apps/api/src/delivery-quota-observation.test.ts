import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { previewQuotaObservation, previewOpenAiApiRateLimits } from './delivery/quota-observation';
const at='2026-01-01T10:00:00.000Z',now=Date.parse(at),later='2026-01-01T10:00:01.000Z';
const reset='2026-01-01T14:00:00.000Z',week='2026-01-05T00:00:00.000Z',month='2026-02-01T00:00:00.000Z';
const meter=(percent:number,resetsAt:string,status='ok')=>({status,percent,resetsAt});
const go=(percent=30,status='ok')=>({provider:'opencode-go',accountId:'ACCOUNT-A',poolId:'POOL-GO',observedAt:at,status:'ok',retryAfterSeconds:null,payload:{usage:{rolling:meter(percent,reset,status),weekly:meter(50,week),monthly:meter(20,month)}}});
const preview=(observations:unknown[],time=now+1000)=>previewQuotaObservation(JSON.parse(JSON.stringify({schemaVersion:1,observations})),time);
const window=(p:number,minutes:number|null=300)=>({usedPercent:p,windowDurationMins:minutes,resetsAt:Date.parse(reset)/1000});
const bucket=(limitId:string,p:number,reached:string|null=null)=>({limitId,limitName:'never-copy-private-label',primary:window(p),secondary:null,rateLimitReachedType:reached,credits:{balance:'never-copy-private-balance'}});
const codex=(payload:unknown)=>({provider:'openai-codex',accountId:'ACCOUNT-A',poolId:'POOL-CODEX',observedAt:at,status:'ok',retryAfterSeconds:null,payload});

test('documented Go meters are independent windows, not token or cost totals; thresholds are advisory',()=>{
 const result=preview([go(70)]),p=result.pools[0];assert.equal(p.state,'fresh-complete');assert.equal(p.windows.length,3);assert.equal(new Set(p.windows.map(w=>w.bucketDigest)).size,1);assert.equal(p.reportedLevel,'warning');assert.equal(p.advice,'watch');assert.equal(p.costUsd,null);assert.equal(p.remainingTokens,null);assert.equal(p.capacityVerified,false);assert.equal(p.providerBlocked,null);assert.equal(result.executionAuthorized,false);assert.equal(result.modelCalls,0);
 assert.equal(preview([go(90)]).pools[0].advice,'checkpoint-before-new-work');assert.equal(preview([go(100)]).pools[0].advice,'wait-for-confirmed-reset');assert.equal(preview([go(30,'rate-limited')]).pools[0].reportedLevel,'exhausted');
});
test('same declared pool across PCs replaces observation, second account remains separate, conflict never green',()=>{
 const older=go(10),newer={...go(92),observedAt:later};const p=preview([older,newer,older]).pools[0];assert.equal(p.replacedObservations,2);assert.equal(p.windows.find(w=>w.kind==='rolling')?.usedPercent,92);assert.equal(p.reportedLevel,'checkpoint');
 assert.equal(preview([newer,{...go(10),accountId:'ACCOUNT-B'}]).pools.length,2);
 const conflict=preview([older,go(90)]).pools[0];assert.equal(conflict.state,'conflict');assert.equal(conflict.reportedLevel,'unknown');assert.deepEqual(conflict.windows,[]);assert.equal(preview([older,go(90),newer]).pools[0].state,'fresh-complete');
});
test('age/reset, malformed meter and HTTP failures cannot mean available capacity',()=>{
 assert.equal(preview([go()],now+121000).pools[0].state,'stale');assert.equal(preview([{...go(),observedAt:later}],now).pools[0].state,'stale');
 const near=go();near.payload.usage.rolling.resetsAt=later;assert.equal(preview([near],now+1000).pools[0].reportedLevel,'unknown');
 for(const val of [-1,101])assert.equal(preview([go(val)]).pools[0].state,'unavailable');
 assert.throws(()=>preview([go(12.5)]));
 const invalid=go();invalid.payload.usage.rolling.status='unknown-status';assert.equal(preview([invalid]).pools[0].state,'unavailable');
 const {payload:discard,...identity}=go();assert.ok(discard);
 for(const [status,advice] of [['unauthorized','authentication-required'],['forbidden','access-unavailable'],['unavailable','refresh-required']] as const){const p=preview([{...identity,status,payload:null}]).pools[0];assert.equal(p.reportedLevel,'unknown');assert.equal(p.advice,advice);assert.equal(p.state,'unavailable');}
 const throttled=preview([{...identity,status:'throttled',retryAfterSeconds:90,payload:null}]).pools[0];assert.equal(throttled.advice,'wait-before-recheck');assert.equal(throttled.retryAt,new Date(now+90000).toISOString());assert.equal(throttled.reportedLevel,'unknown');
 assert.equal(preview([go(10),{...identity,observedAt:later,status:'forbidden',payload:null}]).pools[0].state,'unavailable');
});
test('Codex multi-bucket view wins over duplicate legacy view; drops private metadata and retains windows',()=>{
 const a=bucket('codex',25),b={...bucket('codex_other',42),secondary:window(70,10080)};
 const result=preview([codex({rateLimits:a,rateLimitsByLimitId:{codex:a,codex_other:b},rateLimitResetCredits:{credits:[{id:'secret-credit-id'}],availableCount:2}})]),p=result.pools[0];
 assert.equal(p.state,'fresh-complete');assert.equal(p.windows.length,3);assert.equal(new Set(p.windows.map(w=>w.bucketDigest)).size,2);assert.equal(p.reportedLevel,'warning');assert.doesNotMatch(JSON.stringify(result),/never-copy|secret-credit-id|codex_other|availableCount/);
 const legacy=preview([codex({rateLimits:a})]).pools[0];assert.equal(legacy.state,'fresh-partial');assert.equal(legacy.advice,'insufficient-evidence');
 const missing=preview([codex({rateLimits:a,rateLimitsByLimitId:{codex_other:b}})]).pools[0];assert.equal(missing.state,'fresh-partial');assert.equal(missing.windows.length,2);
 assert.equal(preview([codex({rateLimits:a,rateLimitsByLimitId:{wrong:a}})]).pools[0].state,'unavailable');
 const limited=bucket('codex',12,'rate_limit_reached');assert.equal(preview([codex({rateLimitsByLimitId:{codex:limited}})]).pools[0].advice,'wait-for-confirmed-reset');
 const noWindows={...limited,primary:null};assert.equal(preview([codex({rateLimitsByLimitId:{codex:noWindows}})]).pools[0].reportedLevel,'exhausted');
 const noReset={...a,primary:{...a.primary,resetsAt:null}};assert.equal(preview([codex({rateLimitsByLimitId:{codex:noReset}})]).pools[0].state,'fresh-partial');
 assert.equal(preview([codex({rateLimits:a,rateLimitsByLimitId:null})]).pools[0].state,'fresh-partial');
 const uncertain=preview([codex({rateLimitsByLimitId:{codex:a},ordinaryUsageAllowed:null})]).pools[0];assert.equal(uncertain.advice,'insufficient-evidence');assert.equal(uncertain.providerBlocked,null);
 assert.equal(preview([codex({rateLimitsByLimitId:{codex:a},ordinaryUsageAllowed:false})]).pools[0].advice,'provider-blocked');
 assert.equal(preview([codex({rateLimitsByLimitId:{codex:{...a,spendControlReached:true}}})]).pools[0].advice,'provider-blocked');
 assert.equal(preview([codex({rateLimitsByLimitId:{codex:bucket('codex',5,'workspace_owner_credits_depleted')}})]).pools[0].advice,'provider-blocked');
});
test('Go and Codex are independent even with same account/pool alias; CLI is read-only',()=>{
 const q={...codex({rateLimitsByLimitId:{codex:bucket('codex',5)}}),poolId:'POOL-GO'};assert.equal(preview([go(99),q]).pools.length,2);
 const cli=join(__dirname,'delivery-cli.ts'),input=JSON.stringify({schemaVersion:1,observations:[go()]});const r=spawnSync(process.execPath,['--import','tsx',cli,'quota-preview'],{input,encoding:'utf8'});assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).networkUsed,false);assert.equal(JSON.parse(r.stdout).automaticSwitch,false);
 const denied=spawnSync(process.execPath,['--import','tsx',cli,'quota-preview','--execute'],{input,encoding:'utf8'});assert.notEqual(denied.status,0);
 const dup=spawnSync(process.execPath,['--import','tsx',cli,'quota-preview'],{input:'{"schemaVersion":1,"schemaVersion":1,"observations":[]}',encoding:'utf8'});assert.notEqual(dup.status,0);
 assert.throws(()=>preview([{...go(),credential:'not-a-valid-field'}]));
});

const api=(headers:unknown,httpStatus=200,failure:string|null=null)=>({schemaVersion:1,provider:'openai-api',accountId:'ACCOUNT-A',poolId:'POOL-API',observedAt:at,httpStatus,failure,headers});
const apiBase={'x-ratelimit-limit-requests':'60','x-ratelimit-remaining-requests':'59','x-ratelimit-reset-requests':'1s',
  'x-ratelimit-limit-tokens':'150000','x-ratelimit-remaining-tokens':'149984','x-ratelimit-reset-tokens':'6m0s'};
test('OpenAI API headers keep request/token/project limits separate from allowance, cost and usage',()=>{
 const p=previewOpenAiApiRateLimits(api({...apiBase,'x-ratelimit-limit-project-tokens':'60000','x-ratelimit-remaining-project-tokens':'5700','x-ratelimit-reset-project-tokens':'3s'}),now);
 assert.equal(p.state,'fresh-complete');assert.equal(p.windows[0].remaining,59);assert.equal(p.windows[0].resetAt,new Date(now+1000).toISOString());
 assert.equal(p.windows[1].remaining,149984);assert.equal(p.windows[1].resetAt,new Date(now+360000).toISOString());
 assert.equal(p.windows[2].unit,'tokens');assert.equal(p.windows[2].reportedLevel,'checkpoint');assert.equal(p.reportedLevel,'checkpoint');
 assert.equal(p.actualUsageTokens,null);assert.equal(p.subscriptionAllowance,null);assert.equal(p.costUsd,null);assert.equal(p.capacityVerified,false);assert.equal(p.modelCalls,0);assert.equal(p.retryNotBefore,null);
 const optional=previewOpenAiApiRateLimits(api(apiBase),now);assert.equal(optional.windows[2].state,'not-reported');assert.equal(optional.state,'fresh-complete');
});
test('elapsed resets, future/old observations, malformed or partial numeric headers never invent remaining capacity',()=>{
 const stale=previewOpenAiApiRateLimits(api(apiBase),now+1000);assert.equal(stale.state,'fresh-partial');assert.equal(stale.windows[0].state,'stale');assert.equal(stale.windows[0].reportedLevel,'unknown');assert.equal(stale.windows[0].remaining,null);
 for(const n of [now-1,now+121000])assert.equal(previewOpenAiApiRateLimits(api(apiBase),n).reportedLevel,'unknown');
 for(const remaining of ['61','-1','1.2','NaN','9999999999999999']){
   const p=previewOpenAiApiRateLimits(api({...apiBase,'x-ratelimit-remaining-requests':remaining}),now);
   assert.equal(p.windows[0].remaining,null);assert.equal(p.windows[0].state,'unavailable');assert.equal(p.state,'fresh-partial');
 }
 const missing=previewOpenAiApiRateLimits(api({'x-ratelimit-limit-tokens':'100','x-ratelimit-remaining-tokens':'10'}),now);
 assert.equal(missing.state,'fresh-partial');assert.equal(missing.windows[1].state,'partial');assert.equal(missing.windows[1].resetAt,null);assert.equal(missing.advice,'insufficient-evidence');
 assert.equal(previewOpenAiApiRateLimits(api({...apiBase,'x-ratelimit-reset-requests':'1s500ms'}),now).windows[0].resetAt,new Date(now+1500).toISOString());
 for(const reset of ['-1s','900000d','1x','', '1s1h']){
   if(reset==='')assert.throws(()=>previewOpenAiApiRateLimits(api({...apiBase,'x-ratelimit-reset-requests':reset}),now));
   else assert.equal(previewOpenAiApiRateLimits(api({...apiBase,'x-ratelimit-reset-requests':reset}),now).windows[0].resetAt,null);
 }
});
test('retry delay is separate from reset, stop directive wins, unknown 429 is not automatically retriable',()=>{
 const timed=previewOpenAiApiRateLimits(api({...apiBase,'x-should-retry':'true','retry-after-ms':'5000','retry-after':'90'},429,'temporary-rate-limit'),now);
 assert.equal(timed.retryNotBefore,new Date(now+5000).toISOString());assert.equal(timed.retryAuthorized,false);assert.equal(timed.automaticRetry,false);
 const stopped=previewOpenAiApiRateLimits(api({...apiBase,'x-should-retry':'false','retry-after':'90'},429,'temporary-rate-limit'),now);
 assert.equal(stopped.retryNotBefore,null);assert.equal(stopped.advice,'stop-retry');
 const unknown=previewOpenAiApiRateLimits(api({...apiBase,'retry-after':'90'},429,'unknown'),now);assert.equal(unknown.retryNotBefore,null);assert.equal(unknown.advice,'operator-check-required');assert.equal(unknown.reportedLevel,'unknown');
 const quota=previewOpenAiApiRateLimits(api({...apiBase,'retry-after':'90'},429,'billing-or-quota'),now);assert.equal(quota.retryNotBefore,null);assert.equal(quota.advice,'operator-check-billing-quota');
 const noRetry=previewOpenAiApiRateLimits(api(apiBase,429,'temporary-rate-limit'),now);assert.equal(noRetry.retryNotBefore,null);assert.equal(noRetry.advice,'operator-review-retry-policy');
 const date=new Date(now+90000).toUTCString();const overload=previewOpenAiApiRateLimits(api({'retry-after':date},503,'temporary-overload'),now);assert.equal(overload.retryNotBefore,new Date(now+90000).toISOString());
 const fallback=previewOpenAiApiRateLimits(api({'retry-after-ms':'junk','retry-after':'56'},503,'temporary-overload'),now);assert.equal(fallback.retryNotBefore,new Date(now+56000).toISOString());
});
test('API input is closed and bounded, never raw headers or provider metadata',()=>{
 for(const extra of [{'authorization':'Bearer secret'},{'x-request-id':'private-request'},{'openai-organization':'private-org'},{'x-ratelimit-limit-tokens':123}]){
   assert.throws(()=>previewOpenAiApiRateLimits(api(extra),now),/^Error: Invalid quota observation input$/);
 }
 assert.throws(()=>previewOpenAiApiRateLimits(api(apiBase,200,'temporary-rate-limit'),now));
 assert.throws(()=>previewOpenAiApiRateLimits(api(apiBase,429,'temporary-overload'),now));
 assert.throws(()=>previewOpenAiApiRateLimits({...api(apiBase),provider:'openai-codex'},now));
 const p=previewOpenAiApiRateLimits(api(apiBase),now);assert.equal(p.providerAuthenticated,false);assert.equal(p.networkUsed,false);assert.equal(p.executionAuthorized,false);
});

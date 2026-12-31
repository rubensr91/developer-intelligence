import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpenAiApiPassiveObserver } from './delivery/openai-api-passive';

const now=Date.parse('2026-12-31T12:00:00.000Z');
const binding={provider:'openai-api',accountId:'ACCOUNT-A',poolId:'POOL-API'};
const limits={'x-ratelimit-limit-requests':'60','x-ratelimit-remaining-requests':'59','x-ratelimit-reset-requests':'5s',
  'x-ratelimit-limit-tokens':'1000','x-ratelimit-remaining-tokens':'800','x-ratelimit-reset-tokens':'5m'};
const response=(headers:Record<string,string>=limits,status=200)=>new Response('unread-content',{headers,status});
const create=()=>createOpenAiApiPassiveObserver(binding);

test('native Response stays untouched and only allowlisted headers are read',async()=>{
 const o=create(),r=response({...limits,authorization:'private-value','x-request-id':'private-request'});
 const calls:string[]=[];const get=r.headers.get.bind(r.headers);
 Object.defineProperty(r.headers,'get',{value:(name:string)=>{calls.push(name);return get(name);}});
 assert.equal(o.snapshot(now).state,'not-observed');assert.equal(o.capture(r,now).state,'recorded');
 assert.equal(calls.length,12);assert.equal(new Set(calls).size,12);assert.ok(!calls.includes('authorization')&&!calls.includes('x-request-id'));
 assert.equal(r.bodyUsed,false);assert.equal(await r.text(),'unread-content');
 const s=o.snapshot(now);assert.equal(s.state,'fresh-complete');assert.equal(s.report?.windows[0].remaining,59);assert.equal(s.report?.windows[1].remaining,800);
 assert.ok(!JSON.stringify(s).includes('private-'));assert.equal(s.modelCalls,0);assert.equal(s.transportChanged,false);assert.equal(s.capacityVerified,false);
});
test('malformed allowlisted values become unknown instead of being retained or ignored',()=>{
 const o=create(),r=response({...limits,'x-ratelimit-limit-project-tokens':'invalid-sensitive-value','x-ratelimit-remaining-project-tokens':'100','x-ratelimit-reset-project-tokens':'5s'});
 o.capture(r,now);const s=o.snapshot(now);assert.equal(s.state,'fresh-partial');assert.equal(s.report?.windows[2].state,'unavailable');
 assert.equal(s.report?.windows[2].remaining,null);assert.ok(!JSON.stringify(s).includes('invalid-sensitive-value'));
});
test('429 with unknown cause never authorizes or schedules retry',()=>{
 const o=create();o.capture(response({...limits,'retry-after':'90','x-should-retry':'true'},429),now);
 const s=o.snapshot(now);assert.equal(s.report?.advice,'operator-check-required');assert.equal(s.report?.retryNotBefore,null);
 assert.equal(s.retryAuthorized,false);assert.equal(s.automaticRetry,false);assert.equal(s.costUsd,null);
 o.capture(response({...limits,'x-should-retry':'false'},429),now+1);assert.equal(o.snapshot(now+1).report?.advice,'stop-retry');
});
test('one latest response replaces missing/failure evidence, and snapshot recomputes reset/TTL',()=>{
 const o=create();o.capture(response(),now);assert.equal(o.snapshot(now+5000).report?.windows[0].remaining,null);
 assert.equal(o.snapshot(now+120001).state,'stale');assert.equal(o.snapshot(now+120001).report,null);
 o.capture(response({},503),now+120002);const s=o.snapshot(now+120002);assert.equal(s.state,'unavailable');assert.equal(s.report?.httpStatus,503);
 assert.equal(s.report?.windows[1].remaining,null);
});
test('duplicates, conflicts, clock regression and invalidation never revive previous evidence',()=>{
 const o=create();o.capture(response(),now);assert.equal(o.capture(response(),now).state,'unchanged');
 assert.equal(o.capture(response({...limits,'x-ratelimit-remaining-tokens':'20'}),now).state,'conflict');
 assert.equal(o.capture(response(),now).state,'conflict');assert.equal(o.snapshot(now).report,null);
 o.capture(response(),now+1);assert.equal(o.snapshot(now+1).state,'fresh-complete');
 assert.equal(o.capture(response(),now).state,'clock-regression');assert.equal(o.snapshot(now+1).state,'clock-unavailable');
 o.capture(response(),now+2);assert.equal(o.snapshot(now+2).state,'fresh-complete');
 o.invalidate(now+2);assert.equal(o.snapshot(now+2).state,'conflict');assert.equal(o.snapshot(now+2).report,null);
 o.capture(response(),now+3);o.invalidate(now+4);assert.equal(o.snapshot(now+4).state,'unavailable');assert.equal(o.snapshot(now+4).report,null);
});
test('getter failures fail closed without throwing or exposing metadata; only explicit API binding admitted',()=>{
 const o=create();o.capture(response(),now);const r=response();Object.defineProperty(r.headers,'get',{value:()=>{throw Error('private-error');}});
 assert.equal(o.capture(r,now+1).state,'unavailable');assert.equal(o.snapshot(now+1).report,null);
 assert.equal(o.capture(response(),NaN).state,'clock-unavailable');assert.equal(o.snapshot(now+1).report,null);
 assert.throws(()=>createOpenAiApiPassiveObserver({...binding,provider:'openai-codex'}));
 assert.throws(()=>createOpenAiApiPassiveObserver({...binding,credential:'not-allowed'}));
});

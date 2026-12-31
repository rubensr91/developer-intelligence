import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { request, type RequestOptions } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createGoQuotaObserver,createGoQuotaTransport,type GoQuotaTransport } from './delivery/go-quota-reader';

const initial=Date.parse('2026-12-30T00:00:00.000Z');
const binding={accountId:'ACCOUNT-SYNTHETIC',poolId:'POOL-GO'};
const key='fixture-only';
const data=Buffer.from(JSON.stringify({usage:Object.fromEntries(['rolling','weekly','monthly'].map(w=>[w,{status:'ok',percent:30,resetsAt:'2026-12-31T00:00:00.000Z'}]))}));
const success={httpStatus:200,retryAfter:null,body:data};
function fakeResponse(status:number,headers:Record<string,string>,chunks:Buffer[],inspect:(o:RequestOptions)=>void=()=>{}) {
  const send=(options:RequestOptions,cb:(r:IncomingMessage)=>void)=>{
    inspect(options);
    const req=new EventEmitter() as EventEmitter&{end:()=>void;destroy:()=>void};
    const res=new PassThrough() as PassThrough&{statusCode:number;headers:Record<string,string>;complete:boolean};
    res.statusCode=status;res.headers=headers;res.complete=false;
    req.end=()=>queueMicrotask(()=>{cb(res as unknown as IncomingMessage);for(const chunk of chunks){if(res.destroyed)break;res.write(chunk);}res.complete=true;res.end();});
    req.destroy=()=>res.destroy();return req;
  };
  return createGoQuotaTransport(send as unknown as typeof request);
}
test('native transport uses fixed TLS GET and bounded JSON, never follows redirects or returns an error body',async()=>{
 let requests=0;
 const got=await fakeResponse(200,{'content-type':'application/json'},[data],o=>{
  requests++;assert.equal(o.hostname,'opencode.ai');assert.equal(o.port,443);assert.equal(o.path,'/inference/go/v1/usage');
  assert.equal(o.method,'GET');assert.equal(o.rejectUnauthorized,true);assert.equal(o.agent,false);assert.equal((o.headers as Record<string,string>).Authorization,`Bearer ${key}`);
 })(key);assert.equal(requests,1);assert.deepEqual(got,success);
 const redirect=await fakeResponse(302,{location:'https://example.invalid/'},[Buffer.from('do not read')],()=>requests++)(key);
 assert.equal(requests,2);assert.equal(redirect.httpStatus,302);assert.equal(redirect.body,null);
 assert.equal((await fakeResponse(200,{'content-type':'text/html'},[data])(key)).body,null);
 assert.equal((await fakeResponse(200,{'content-type':'application/json','content-encoding':'gzip'},[data])(key)).body,null);
 assert.equal((await fakeResponse(200,{'content-type':'application/json','content-length':'16385'},[data])(key)).body,null);
 assert.equal((await fakeResponse(200,{'content-type':'application/json'},[Buffer.alloc(10_000),Buffer.alloc(10_000)])(key)).body,null);
 assert.equal((await fakeResponse(429,{'retry-after':'120'},[data])(key)).retryAfter,'120');
 const bad=await fakeResponse(200,{'content-type':'application/json'},[data],()=>{throw new Error('must not dispatch');})('bad\r\nheader');assert.equal(bad.httpStatus,null);
});
test('transport real deadline includes connected stream that never finishes; request destroyed',async()=>{
 let destroyed=false;
 const send=()=>{const req=new EventEmitter() as EventEmitter&{end:()=>void;destroy:()=>void};req.end=()=>{};req.destroy=()=>{destroyed=true;};return req;};
 const start=Date.now(),out=await createGoQuotaTransport(send as unknown as typeof request)(key);
 assert.equal(out.httpStatus,null);assert.equal(destroyed,true);assert.ok(Date.now()-start>=4_900);
});
test('single observer suppresses concurrent requests and caches only one pool; stale and failed source never green',async()=>{
 let time=initial,calls=0,reads=0,finish:((r:typeof success)=>void)|undefined;
 const transport:GoQuotaTransport=()=>{calls++;return calls===1?new Promise(resolve=>{finish=resolve;}):Promise.resolve({httpStatus:503,retryAfter:null,body:Buffer.from('private error')});};
 const obs=createGoQuotaObserver(binding,()=>{reads++;return key;},transport,()=>time);
 const pending=obs.observe();assert.equal((await obs.observe()).action,'busy');assert.equal(reads,1);
 assert.ok(finish);finish(success);const first=await pending;
 assert.equal(first.quota.pools[0].state,'fresh-complete');assert.equal(first.lastResponseCredentialAccepted,true);assert.equal(first.poolIdentityVerified,false);assert.equal(first.networkAttempted,true);assert.equal(first.executionAuthorized,false);assert.equal(first.modelCalls,0);
 assert.doesNotMatch(JSON.stringify(first),/fixture-only|private error/);
 time+=59_999;const cached=await obs.observe();assert.equal(cached.action,'cached');assert.equal(cached.networkAttempted,false);assert.equal(calls,1);
 time+=1;const fail=await obs.observe();assert.equal(fail.quota.pools[0].reportedLevel,'unknown');assert.equal(fail.lastResponseCredentialAccepted,false);assert.equal(calls,2);assert.doesNotMatch(JSON.stringify(fail),/private error/);
 time+=60_000;await obs.observe();assert.equal(calls,3);time+=60_000;assert.equal((await obs.observe()).action,'cached');
 time+=60_000;await obs.observe();assert.equal(calls,4);
});
test('401/403 and excessive Retry-After require operator; valid 429 not retried before its delay',async()=>{
 for(const [code,retry] of [[401,null],[403,null],[429,'999999999999999999999999']] as const){
  let time=initial,calls=0;const obs=createGoQuotaObserver(binding,()=>key,async()=>{calls++;return{httpStatus:code,retryAfter:retry,body:null};},()=>time);
  const first=await obs.observe();assert.equal(first.operatorRequired,true);assert.equal(first.nextPollAt,null);assert.equal(first.quota.pools[0].reportedLevel,'unknown');time+=86_400_000;assert.equal((await obs.observe()).action,'operator-required');assert.equal(calls,1);
 }
 for(const delay of ['180',new Date(initial+180_000).toUTCString()]){
  let time=initial,calls=0;const obs=createGoQuotaObserver(binding,()=>key,async()=>{calls++;return{httpStatus:429,retryAfter:delay,body:null};},()=>time);
  const first=await obs.observe();assert.equal(first.nextPollAt,new Date(initial+180_000).toISOString());assert.equal(first.quota.pools[0].advice,'wait-before-recheck');
  time+=121_000;const stale=await obs.observe();assert.equal(stale.quota.pools[0].state,'stale');assert.equal(calls,1);time+=59_000;await obs.observe();assert.equal(calls,2);
 }
});
test('reject malformed duplicate or decimal meters, invalid key and wrong identity before external calls',async()=>{
 for(const bytes of [Buffer.from('{"usage":{},"usage":{}}'),Buffer.from(data.toString().replace('30','30.1')),Buffer.from('not json'),Buffer.alloc(16_385)]){
  const obs=createGoQuotaObserver(binding,()=>key,async()=>({...success,body:bytes}),()=>initial);
  const output=await obs.observe();assert.equal(output.quota.pools[0].state,'unavailable');assert.equal(output.lastResponseCredentialAccepted,false);
 }
 let calls=0;const transport:GoQuotaTransport=async()=>{calls++;return success;};
 assert.throws(()=>createGoQuotaObserver({accountId:'unsafe alias',poolId:'POOL-OK'},()=>key,transport));
 const obs=createGoQuotaObserver(binding,()=>'',transport,()=>initial);assert.equal((await obs.observe()).action,'credential-unavailable');assert.equal(calls,0);
 const cli=join(__dirname,'delivery-cli.ts');
 for(const flags of [['--account','ACCOUNT-A','--pool','POOL-GO'],['--account','ACCOUNT-A','--pool','POOL-GO','--execute','--url','https://example.invalid/']]){
  const r=spawnSync(process.execPath,['--import','tsx',cli,'quota-go-read',...flags],{input:key,encoding:'utf8'});assert.notEqual(r.status,0);assert.doesNotMatch(r.stderr+ r.stdout,/fixture-only/);
 }
 const missing=spawnSync(process.execPath,['--import','tsx',cli,'quota-go-read','--account','ACCOUNT-A','--pool','POOL-GO','--execute'],{input:'',encoding:'utf8'});
 assert.equal(missing.status,0,missing.stderr);assert.equal(JSON.parse(missing.stdout).action,'credential-unavailable');assert.equal(JSON.parse(missing.stdout).networkAttempted,false);
});
test('untrusted transport rejection and clock rollback produce no capacity or error detail',async()=>{
 let time=initial;
 const broken=createGoQuotaObserver(binding,()=>key,async()=>{throw new Error('fixture-only-private-error');},()=>time);
 const out=await broken.observe();assert.equal(out.quota.pools[0].state,'unavailable');assert.doesNotMatch(JSON.stringify(out),/fixture-only-private-error/);
 const clockRollback=createGoQuotaObserver(binding,()=>key,async()=>{time--;return success;},()=>time);
 const rollback=await clockRollback.observe();assert.equal(rollback.operatorRequired,true);assert.equal(rollback.quota.pools.length,0);assert.equal(rollback.lastResponseCredentialAccepted,false);
});

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync,realpathSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodexQuotaSession } from './delivery/codex-quota-session';
import { watchCodexQuota } from './delivery/codex-quota-watch';
import { reserveCodexQuotaPoll,reserveGoQuotaPoll,readQuotaCache,invalidateCodexQuotaCache } from './delivery/quota-cache';
const base=Date.parse('2026-12-30T12:00:00.000Z'),binding={accountId:'ACCOUNT-SYNTHETIC',poolId:'POOL-CODEX'};
const identity={provider:'openai-codex' as const,...binding},skip=!process.getuid;
type Msg={method:string;id:string;params:unknown};
const bucket={limitId:'codex',limitName:'never-copy-private-label',primary:{usedPercent:72,windowDurationMins:300,resetsAt:(base+3600000)/1000},secondary:null,rateLimitReachedType:null,spendControlReached:false};
const payload={rateLimits:bucket,rateLimitsByLimitId:{codex:bucket},ordinaryUsageAllowed:true,accountId:'never-copy-private-account'};
const line=(o:unknown)=>JSON.stringify(o)+'\n';
const chatgptAccount={account:{type:'chatgpt',email:'never-copy@example.invalid'},userId:'never-copy-user'};
const startupMethods=['initialize','initialized','account/read'];
const quotaRead='account/rateLimits/read';
function fake(respond?:(m:Msg,from:PassThrough)=>void,accountResponse:unknown=chatgptAccount,changeAfterAccount=false){
 const from=new PassThrough(),to=new PassThrough(),sent:Msg[]=[];
 to.on('data',(b:Buffer)=>{const m=JSON.parse(b.toString()) as Msg;sent.push(m);queueMicrotask(()=>{
    if(m.method==='initialize')from.write(line({id:m.id,result:{userAgent:'test/1'}}));
    if(m.method==='account/read')from.write(line({method:'account/updated'})+line({id:m.id,result:accountResponse})+
      (changeAfterAccount?line({method:'account/updated'}):''));
   if(m.method==='account/rateLimits/read'){if(respond)respond(m,from);else from.write(line({id:m.id,result:payload}));}
 });});
 return{from,to,sent};
}
test('long lived connection initializes once, distinct reads and no reflected notification content',async()=>{
 const {from,to,sent}=fake(),changes:string[]=[];let time=base;
 const session=createCodexQuotaSession(binding,from,to,r=>changes.push(r),()=>time);
 assert.equal((await session.read()).reason,'observed');time+=61000;
 from.write(line({method:'account/rateLimits/updated',params:{private:'never-copy'}}));
 const r=await session.read();assert.equal(r.reason,'observed');assert.equal(r.quota.pools[0].reportedLevel,'warning');assert.doesNotMatch(JSON.stringify(r),/never-copy/);
  assert.deepEqual(sent.map(x=>x.method),[...startupMethods,quotaRead,quotaRead]);
  assert.deepEqual(sent[2].params,{refreshToken:false});
  assert.notEqual(sent[3].id,sent[4].id);assert.deepEqual(sent[4].params,{excludeResetCreditDetails:true,supportsLunaReserve:false});
 assert.deepEqual(changes,['quota-changed']);
 from.write(line({method:'account/updated',params:{private:'never-copy'}}));
  assert.equal(session.closed,'refresh-required');assert.equal((await session.read()).reason,'refresh-required');assert.equal(sent.length,5);assert.deepEqual(changes,['quota-changed','account-changed']);
 session.close();
 });
 test('account readiness is local type-only; missing, API-key or malformed accounts do not read provider limits',async()=>{
  for(const payload of [{account:null},{account:{type:'apiKey'}},{account:{type:'amazonBedrock'}},{account:{}}]){
    const f=fake(undefined,payload),session=createCodexQuotaSession(binding,f.from,f.to,()=>{},()=>base);
    const result=await session.read();assert.equal(result.reason,'source-unavailable');assert.equal(result.readRequestSent,false);
    assert.deepEqual(f.sent.map(m=>m.method),startupMethods);
    session.close();
  }
 });
 test('an account change after readiness in the same frame batch prevents the first quota read',async()=>{
  const f=fake(undefined,chatgptAccount,true),changes:string[]=[];
  const session=createCodexQuotaSession(binding,f.from,f.to,reason=>changes.push(reason),()=>base);
  const result=await session.read();
  assert.equal(result.reason,'refresh-required');assert.equal(result.readRequestSent,false);
  assert.deepEqual(changes,['account-changed']);assert.deepEqual(f.sent.map(m=>m.method),startupMethods);
 });
test('concurrent notifications invalidate response; unexpected requests and expired leases do not get an answer',async()=>{
 const f=fake((m,out)=>out.write(line({id:m.id,result:payload})+line({method:'account/rateLimits/updated'})));
 const s=createCodexQuotaSession(binding,f.from,f.to,()=>{},()=>base);
 assert.equal((await s.read()).reason,'refresh-required');assert.equal(s.closed,null);
  f.from.write(line({method:'account/chatgptAuthTokens/refresh',id:'server'}));assert.equal(s.closed,'server-request');assert.equal(f.sent.length,4);
 const g=fake();const denied=createCodexQuotaSession(binding,g.from,g.to,()=>{},()=>base,()=>false);
 assert.equal((await denied.read()).reason,'source-unavailable');assert.deepEqual(g.sent.map(x=>x.method),['initialize','initialized']);
});
test('idle flood/uncorrelated response closes the connection and leaves no usable snapshot',async()=>{
 const f=fake(),s=createCodexQuotaSession(binding,f.from,f.to,()=>{},()=>base);
  await s.read();f.from.write(line({id:'changed',result:payload}));assert.equal(s.closed,'protocol-error');assert.equal(f.sent.length,4);
 const g=fake(),v=createCodexQuotaSession(binding,g.from,g.to,()=>{},()=>base);
 await v.read();for(let i=0;i<34;i++)g.from.write(line({method:'irrelevant'}));assert.equal(v.closed,'protocol-error');
});
test('foreground watcher uses one owned child, same-pool claim and cooldown; notification clears cached observation', {skip},async()=>{
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'di-codex-watch-test-'));let t=base,launches=0,sleeps=0,signals=0;
 const ctrl=new AbortController(),f=fake(),events:unknown[]=[];
 const child=Object.assign(new EventEmitter(),{stdout:f.from,stdin:f.to,kill:()=>{signals++;return true;},unref:()=>{}});
 f.to.once('finish',()=>child.emit('close'));
 try{
   const r=await watchCodexQuota(dir,binding,'/synthetic/codex','0'.repeat(64),ctrl.signal,false,{clock:()=>t,verify:()=>true,launch:(_p,args,opts)=>{
     launches++;assert.deepEqual(args,['app-server','--listen','stdio://']);assert.equal(opts.shell,false);queueMicrotask(()=>child.emit('spawn'));return child;
   },onEvent:e=>events.push(e),sleep:async(ms)=>{
     sleeps++;assert.ok(ms>=60000);
     assert.equal(readQuotaCache(dir,t).pools[0].reportedLevel,'warning');
     assert.equal(reserveCodexQuotaPoll(dir,identity,t).state,'deferred');
     assert.equal(reserveGoQuotaPoll(dir,identity,t).state,'unavailable');
     if(sleeps===1){
       f.from.write(line({method:'account/rateLimits/updated'}));
       assert.equal(readQuotaCache(dir,t).pools[0].reportedLevel,'unknown');
       t+=ms;
     }else ctrl.abort();
   }});
   assert.equal(r.state,'stopped');assert.equal(r.stopConfirmed,true);assert.equal(r.processStarted,true);assert.equal(launches,1);assert.equal(signals,0);assert.equal('requests' in r&&r.requests,2);
    assert.deepEqual(f.sent.map(m=>m.method),[...startupMethods,quotaRead,quotaRead]);
   assert.equal(readQuotaCache(dir,t).pools[0].reportedLevel,'unknown');assert.doesNotMatch(JSON.stringify(events),/never-copy|ACCOUNT-SYNTHETIC|POOL-CODEX/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('disconnect prevents automatic restart; stale observer cannot overwrite newer observation', {skip},async()=>{
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'di-codex-watch-test-'));let t=base,launches=0;
 const f=fake(),child=Object.assign(new EventEmitter(),{stdout:f.from,stdin:f.to,kill:()=>true,unref:()=>{}});
 f.to.once('finish',()=>child.emit('close'));
 try{
   const r=await watchCodexQuota(dir,binding,'/synthetic/codex','0'.repeat(64),new AbortController().signal,false,{clock:()=>t,verify:()=>true,launch:()=>{launches++;queueMicrotask(()=>child.emit('spawn'));return child;},sleep:async()=>{t+=1;f.from.end();await new Promise<void>(resolve=>setImmediate(resolve));}});
   assert.equal(r.state,'operator-required');assert.equal(launches,1);assert.equal(readQuotaCache(dir,t).pools[0].reportedLevel,'unknown');
   assert.equal(invalidateCodexQuotaCache(dir,identity,new Date(base).toISOString(),t).state,'superseded');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('busy pool cannot start a second child; one-shot and watcher share reservations', {skip},async()=>{
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'di-codex-watch-test-'));let launches=0;
 try{
   assert.equal(reserveCodexQuotaPoll(dir,identity,base).state,'claimed');
   const r=await watchCodexQuota(dir,binding,'/synthetic/codex','0'.repeat(64),new AbortController().signal,false,{clock:()=>base,verify:()=>true,launch:()=>{launches++;throw Error('must not launch');},once:true});
   assert.equal(r.state,'busy');assert.equal(r.processStarted,false);assert.equal(r.operatorRequired,false);assert.equal(launches,0);
   assert.equal(reserveGoQuotaPoll(dir,{...identity,provider:'opencode-go'},base).state,'claimed');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('unconfirmed own shutdown invalidates one-shot observation without duplicating process', {skip},async()=>{
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'di-codex-watch-test-'));let launches=0,unref=false,ownedDir='';const signals:string[]=[];
 const f=fake(),child=Object.assign(new EventEmitter(),{stdout:f.from,stdin:f.to,kill:(s:string)=>{signals.push(s);return true;},unref:()=>{unref=true;}});
 try{
   const r=await watchCodexQuota(dir,binding,'/synthetic/codex','0'.repeat(64),new AbortController().signal,false,{clock:()=>base,verify:()=>true,launch:(_p,_a,opts)=>{launches++;ownedDir=String(opts.cwd);queueMicrotask(()=>child.emit('spawn'));return child;},once:true});
   assert.equal(r.state,'stop-unconfirmed');assert.equal(r.stopConfirmed,false);assert.equal(launches,1);assert.equal(unref,true);assert.deepEqual(signals,['SIGTERM','SIGKILL']);
   assert.equal(readQuotaCache(dir,base).pools[0].reportedLevel,'unknown');
 }finally{rmSync(dir,{recursive:true,force:true});if(ownedDir)rmSync(ownedDir,{recursive:true,force:true});}
});

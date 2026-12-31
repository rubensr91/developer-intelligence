import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { chmodSync,existsSync,lstatSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn,spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { readQuotaCache,recordQuotaCache,reserveGoQuotaPoll,goQuotaPollCurrent,finishGoQuotaPoll,type GoPollLease } from './delivery/quota-cache';
import { createGoQuotaObserver,type GoQuotaTransport } from './delivery/go-quota-reader';
import { createCoordinatedGoReader,watchGoQuota } from './delivery/go-quota-watch';
const time=Date.parse('2026-12-30T12:00:00.000Z');
const binding={provider:'opencode-go' as const,accountId:'ACCOUNT-A',poolId:'POOL-GO'};
const skip=!process.getuid;
const key='fixture-only-go-watch';
const data=Buffer.from(JSON.stringify({usage:Object.fromEntries(['rolling','weekly','monthly'].map(w=>[w,{status:'ok',percent:92,resetsAt:'2026-12-31T00:00:00.000Z'}]))}));
const success={httpStatus:200,retryAfter:null,body:data};
const dir=()=>mkdtempSync(join(realpathSync(tmpdir()),'di-quota-poll-test-'));
function claimed(r:ReturnType<typeof reserveGoQuotaPoll>):GoPollLease{assert.equal(r.state,'claimed');assert.ok('lease' in r&&r.lease);return r.lease;}
test('transaction serializes GETs, crash retains cooldown, expired/foreign lease cannot commit',{skip},async()=>{
 const root=dir();try{
  const l=claimed(reserveGoQuotaPoll(root,binding,time));assert.equal(goQuotaPollCurrent(root,binding,l,time),true);
  assert.equal(reserveGoQuotaPoll(root,binding,time+1).state,'busy');assert.equal(goQuotaPollCurrent(root,binding,l,time+15000),false);
  const afterCrash=reserveGoQuotaPoll(root,binding,time+16000);assert.equal(afterCrash.state,'deferred');assert.equal(afterCrash.nextPollAt,new Date(time+60000).toISOString());
  assert.equal(reserveGoQuotaPoll(root,binding,time-1).state,'clock-regression');
  const l2=claimed(reserveGoQuotaPoll(root,binding,time+60000));const obs=await createGoQuotaObserver(binding,()=>key,async()=>success,()=>time+60000).observe();
  assert.equal(finishGoQuotaPoll(root,binding,l,obs,time+60000).state,'unavailable');
  assert.equal(finishGoQuotaPoll(root,binding,{...l2,owner:l.owner},obs,time+60000).state,'unavailable');
  assert.equal(finishGoQuotaPoll(root,binding,l2,obs,time+60000).state,'recorded');assert.equal(goQuotaPollCurrent(root,binding,l2,time+60001),false);
  assert.equal(readQuotaCache(root,time+60001).pools[0].reportedLevel,'checkpoint');assert.equal(reserveGoQuotaPoll(root,binding,time+60001).state,'deferred');
  assert.doesNotMatch(readFileSync(join(root,'quota-cache.sqlite3')).toString('utf8'),/fixture-only-go-watch/);
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('429 cooldown survives fresh processes and explicit reauthorization cannot shorten provider wait or operator block',{skip},async()=>{
 const root=dir();try{let now=time,calls=0;
  const limited:GoQuotaTransport=async()=>{calls++;return {httpStatus:429,retryAfter:'180',body:null};};
  const first=createCoordinatedGoReader(root,binding,()=>key,limited,()=>now);const a=await first.once();assert.equal(a.state,'observed');assert.equal(calls,1);
  const fresh=createCoordinatedGoReader(root,binding,()=>key,limited,()=>now);now+=60000;const b=await fresh.once(true);assert.equal(b.state,'deferred');assert.equal(calls,1);assert.equal('nextPollAt' in b&&b.nextPollAt,new Date(time+180000).toISOString());
  now=time+180000;const long=createCoordinatedGoReader(root,binding,()=>key,async()=>{calls++;return {httpStatus:429,retryAfter:'999999999',body:null};},()=>now);
  const c=await long.once();assert.equal(c.state,'observed');assert.equal('operatorRequired' in c&&c.operatorRequired,true);now+=86400000;
  const block=await first.once(true);assert.equal(block.state,'operator-required');assert.equal(calls,2);assert.equal(readQuotaCache(root,now).pools[0].reportedLevel,'unknown');
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('authentication block needs explicit resume after waiting; no credential lookup when denied',{skip},async()=>{
 const root=dir();try{let now=time,calls=0,reads=0;const bad=createCoordinatedGoReader(root,binding,()=>{reads++;return key;},async()=>{calls++;return {httpStatus:401,retryAfter:null,body:null};},()=>now);
  const r=await bad.once();assert.equal(r.state,'observed');assert.equal('operatorRequired' in r&&r.operatorRequired,true);assert.equal(calls,1);
  const good=createCoordinatedGoReader(root,binding,()=>{reads++;return key;},async()=>{calls++;return success;},()=>now);
  assert.equal((await good.once(true)).state,'deferred');assert.equal(reads,1);now+=60000;assert.equal((await good.once()).state,'operator-required');assert.equal(reads,1);
  assert.equal((await good.once(true)).state,'observed');assert.equal(calls,2);assert.equal(reads,2);assert.equal(readQuotaCache(root,now).pools[0].reportedLevel,'checkpoint');
 }finally{rmSync(root,{recursive:true,force:true});}
});
function launchColdClaim(root:string){
 const module=join(__dirname,'delivery/quota-cache.ts');
 return new Promise<string>((resolve,reject)=>{const code='const {reserveGoQuotaPoll}=require(process.argv[1]); const x=JSON.parse(require("node:fs").readFileSync(0,"utf8"));process.stdout.write(JSON.stringify(reserveGoQuotaPoll(x.dir,x.binding,x.time).state));';const p=spawn(process.execPath,['--import','tsx','-e',code,module],{stdio:['pipe','pipe','ignore']});let out='';p.stdout.on('data',d=>out+=String(d));p.on('error',reject);p.on('close',code=>code===0?resolve(JSON.parse(out)):reject(new Error('child failed')));p.stdin.end(JSON.stringify({dir:root,binding,time}));});
}
test('two real local processes attempting same pool reserve exactly one GET; different pool is independent',{skip},async()=>{
 const root=dir();try{
  const results=await Promise.all([launchColdClaim(root),launchColdClaim(root)]);
  assert.deepEqual(results.sort(),['busy','claimed']);assert.equal(reserveGoQuotaPoll(root,{...binding,poolId:'POOL-SECOND'},time).state,'claimed');
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('cold initialization repeated under contention preserves one claim and cooldown',{skip},async()=>{
 for(let round=0;round<4;round++){
  const root=dir();try{
   const results=await Promise.all([launchColdClaim(root),launchColdClaim(root)]);
   assert.deepEqual(results.sort(),['busy','claimed']);
   assert.equal(reserveGoQuotaPoll(root,binding,time+1).state,'busy');
   assert.equal(reserveGoQuotaPoll(root,binding,time+16_000).state,'deferred');
  }finally{rmSync(root,{recursive:true,force:true});}
 }
});
test('optional disappearing journal handling never admits dangling or other-target symlinks',{skip},async()=>{
 const root=dir();try{
  const initial=await createGoQuotaObserver(binding,()=>key,async()=>success,()=>time).observe();
  assert.equal(recordQuotaCache(root,binding,initial,time).state,'recorded');
  const journal=join(root,'quota-cache.sqlite3-journal');
  for(const target of [join(root,'missing'),join(root,'quota-cache.sqlite3')]){
   symlinkSync(target,journal);
   assert.equal(reserveGoQuotaPoll(root,binding,time+60_000).state,'unavailable');
   assert.equal(readQuotaCache(root,time).state,'unavailable');
   assert.equal(lstatSync(journal).isSymbolicLink(),true);
   rmSync(journal);
  }
  assert.equal(reserveGoQuotaPoll(root,binding,time+60_000).state,'claimed');
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('v1 cache read does not migrate; first explicit claim migrates transactionally and retains existing rows',{skip},async()=>{
 const root=dir();try{const prior=await createGoQuotaObserver(binding,()=>key,async()=>success,()=>time).observe();assert.equal(recordQuotaCache(root,binding,prior,time).state,'recorded');
  const path=join(root,'quota-cache.sqlite3'),db=new DatabaseSync(path);db.exec('DROP TABLE quota_poll; PRAGMA user_version=1;');db.close();chmodSync(path,0o600);
  assert.equal(readQuotaCache(root,time).pools[0].reportedLevel,'checkpoint');const reader=new DatabaseSync(path,{readOnly:true});assert.equal(Number(reader.prepare('PRAGMA user_version').get()?.user_version),1);reader.close();
  // Respect the original v1 cached nextPollAt even though no poll table existed.
  assert.equal(reserveGoQuotaPoll(root,binding,time).state,'deferred');assert.equal(reserveGoQuotaPoll(root,binding,time+60000).state,'claimed');const next=new DatabaseSync(path,{readOnly:true});assert.equal(Number(next.prepare('PRAGMA user_version').get()?.user_version),2);assert.equal(Number(next.prepare('SELECT count(*) AS n FROM quota_poll').get()?.n),1);assert.equal(Number(next.prepare('SELECT count(*) AS n FROM quota_pool').get()?.n),1);next.close();
  const after=readQuotaCache(root,time+60000);assert.equal(after.pools[0].reportedLevel,'checkpoint');assert.equal(after.pools[0].poll?.state,'in-flight');
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('foreground watcher stops on signal and does not poll without a durable claim; invalid CLI cannot start network',{skip},async()=>{
 const root=dir();try{let now=time,calls=0;const controller=new AbortController();const sleep=async(ms:number)=>{now+=ms;controller.abort();};
  const result=await watchGoQuota(root,binding,()=>key,controller.signal,false,{transport:async()=>{calls++;return success;},clock:()=>now,sleep});
  assert.equal(result.state,'stopped');assert.equal(calls,1);assert.equal(result.requests,1);assert.equal(result.observations,1);
  const busyRoot=dir();try{claimed(reserveGoQuotaPoll(busyRoot,binding,time));const r=await watchGoQuota(busyRoot,binding,()=>{throw new Error('must not read');},new AbortController().signal,false,{transport:async()=>{calls++;return success;},clock:()=>time});assert.equal(r.state,'busy');assert.equal(calls,1);}finally{rmSync(busyRoot,{recursive:true,force:true});}
  const cli=join(__dirname,'delivery-cli.ts'),missing=join(root,'absent');const args=['--account','ACCOUNT-A','--pool','POOL-GO','--cache',missing];
  for(const flags of [args,[...args,'--confirm','wrong','--execute']]){const r=spawnSync(process.execPath,['--import','tsx',cli,'quota-go-watch',...flags],{input:key,encoding:'utf8'});assert.notEqual(r.status,0);assert.doesNotMatch(r.stderr+r.stdout,/fixture-only-go-watch/);assert.equal(existsSync(missing),false);}
  const invalid=spawnSync(process.execPath,['--import','tsx',cli,'quota-go-watch',...args,'--execute'],{input:'',encoding:'utf8'});assert.equal(invalid.status,0,invalid.stderr);const value=JSON.parse(invalid.stdout);assert.equal(value.state,'operator-required');assert.equal(value.requests,0);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('signal during a simulated GET settles the own observation and emits one compact running event; unsafe cache makes no request',{skip},async()=>{
 const root=dir();try{const controller=new AbortController();let calls=0;const events:unknown[]=[];
  const r=await watchGoQuota(root,binding,()=>key,controller.signal,false,{clock:()=>time,transport:async()=>{calls++;controller.abort();return success;},onEvent:e=>events.push(e)});
  assert.equal(r.state,'stopped');assert.equal(r.requests,1);assert.equal(r.observations,1);assert.equal(calls,1);assert.equal(events.length,1);assert.doesNotMatch(JSON.stringify(events),/fixture-only-go-watch|ACCOUNT-A|POOL-GO/);assert.equal(readQuotaCache(root,time).pools[0].reportedLevel,'checkpoint');
  chmodSync(root,0o755);try{const no=await watchGoQuota(root,binding,()=>{throw Error('must not read');},new AbortController().signal,false,{clock:()=>time,transport:async()=>{calls++;return success;}});assert.equal(no.state,'unavailable');assert.equal(calls,1);}finally{chmodSync(root,0o700);}
 }finally{rmSync(root,{recursive:true,force:true});}
});

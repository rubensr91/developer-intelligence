import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { mkdtempSync,writeFileSync,rmSync,chmodSync,realpathSync,symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { readCodexQuotaStream,readCodexQuotaLocal,verifyCodexBinary,codexQuotaEnvironment } from './delivery/codex-quota-reader';
const time=Date.parse('2026-12-30T12:00:00.000Z');
const binding={accountId:'ACCOUNT-SYNTHETIC',poolId:'POOL-CODEX'};
const bucket={limitId:'codex',limitName:'never-copy-private-label',primary:{usedPercent:72,windowDurationMins:300,resetsAt:(time+3600000)/1000},secondary:null,rateLimitReachedType:null,spendControlReached:false};
const payload={rateLimits:bucket,rateLimitsByLimitId:{codex:bucket},ordinaryUsageAllowed:true,accountId:'never-copy-account-id',rateLimitResetCredits:{availableCount:3,credits:[{id:'never-copy-credit-id'}]}};
type Message={method:string;id?:string;params:Record<string,unknown>};
function fake(onRead:(id:string,out:PassThrough)=>void= (id,out)=>out.write(JSON.stringify({id,result:payload})+'\n')){
 const from=new PassThrough(),to=new PassThrough(),sent:Message[]=[];
 to.on('data',(b:Buffer)=>{
  const msg=JSON.parse(b.toString()) as Message;sent.push(msg);
  queueMicrotask(()=>{
   if(msg.method==='initialize')from.write(JSON.stringify({id:msg.id,result:{userAgent:'test/1',codexHome:'never-copy-private-path',platformFamily:'unix'}})+'\n');
   if(msg.method==='account/rateLimits/read')onRead(msg.id!,from);
  });
 });
 return{from,to,sent};
}
test('stable Codex handshake sends only limits read; projected response drops account and credits',async()=>{
 const {from,to,sent}=fake((id,out)=>{const line=JSON.stringify({id,result:payload})+'\n';out.write(line.slice(0,30));out.write(line.slice(30));});
 const r=await readCodexQuotaStream(binding,from,to,()=>time);
 assert.equal(r.reason,'observed');assert.equal(r.readRequestSent,true);assert.equal(r.replyObserved,true);assert.equal(r.quota.pools[0].reportedLevel,'warning');assert.equal(r.quota.pools[0].ordinaryUsageAllowed,true);assert.equal(r.poolIdentityVerified,false);assert.equal(r.executionAuthorized,false);assert.equal(r.modelCalls,0);
 assert.deepEqual(sent.map(s=>s.method),['initialize','initialized','account/rateLimits/read']);
 assert.notEqual(sent[0].id,sent[2].id);assert.deepEqual(sent[2].params,{excludeResetCreditDetails:true,supportsLunaReserve:false});assert.doesNotMatch(JSON.stringify(r),/never-copy|availableCount/);
});
test('legacy null identifier does not erase usable map; incomplete or blocked result remains conservative',async()=>{
 const {from,to}=fake((id,out)=>out.write(JSON.stringify({id,result:{...payload,rateLimits:{...bucket,limitId:null},ordinaryUsageAllowed:null}})+'\n'));
 const r=await readCodexQuotaStream(binding,from,to,()=>time);assert.equal(r.reason,'observed');assert.equal(r.quota.pools[0].state,'fresh-partial');assert.equal(r.quota.pools[0].windows.length,1);assert.equal(r.quota.pools[0].capacityVerified,false);
 const blocked=fake((id,out)=>out.write(JSON.stringify({id,result:{...payload,ordinaryUsageAllowed:false}})+'\n'));assert.equal((await readCodexQuotaStream(binding,blocked.from,blocked.to,()=>time)).quota.pools[0].advice,'provider-blocked');
});
test('server requests, uncorrelated replies, malformed/oversize frames, duplicates and account events never authorize work',async()=>{
 const cases:[string,(id:string,out:PassThrough)=>void][]=[
  ['server-request',(_id,out)=>out.write(JSON.stringify({id:'s',method:'account/chatgptAuthTokens/refresh',params:{private:'never-copy'}})+'\n')],
  ['protocol-error',(_id,out)=>out.write(JSON.stringify({id:'wrong',result:payload})+'\n')],
  ['protocol-error',(id,out)=>out.write(`{"id":"${id}","result":{},"result":{}}\n`)],
  ['protocol-error',(_id,out)=>out.write(Buffer.alloc(65_537,97))],
  ['protocol-error',(_id,out)=>{for(let i=0;i<34;i++)out.write('{"method":"other"}\n');}],
  ['server-error',(id,out)=>out.write(JSON.stringify({id,error:{code:-1,message:'never-copy-private-error'}})+'\n')],
  ['refresh-required',(id,out)=>out.write(JSON.stringify({method:'account/rateLimits/updated',params:{rateLimits:bucket}})+'\n'+JSON.stringify({id,result:payload})+'\n')],
  ['refresh-required',(id,out)=>out.write(JSON.stringify({id,result:payload})+'\n'+JSON.stringify({method:'account/updated',params:{private:'never-copy'}})+'\n')],
  ['disconnected',(_id,out)=>out.end()],
 ];
 for(const [reason,write] of cases){const {from,to,sent}=fake(write);const r=await readCodexQuotaStream(binding,from,to,()=>time);assert.equal(r.reason,reason);assert.equal(r.quota.pools[0].reportedLevel,'unknown');assert.equal(sent.length,3);assert.doesNotMatch(JSON.stringify(r),/never-copy/);}
});
test('real total deadline bounds unresponsive stream, with no follow-up request',async()=>{
 const from=new PassThrough(),to=new PassThrough();let sends=0;to.on('data',()=>{sends++;});
 const t=Date.now();const r=await readCodexQuotaStream(binding,from,to,()=>time);assert.equal(r.reason,'timeout');assert.equal(r.readRequestSent,false);assert.equal(sends,1);assert.ok(Date.now()-t>=9900);
});
test('operator binary pin rejects wrappers, wrong digests, symlinks, writable binaries; no credential variables inherited',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'di-codex-binary-test-'));try{
  const f=join(root,process.platform==='win32'?'codex.exe':'codex');
  const bytes=Buffer.from('7f454c460000000000','hex'),hash=createHash('sha256').update(bytes).digest('hex');writeFileSync(f,bytes,{mode:0o700});
  assert.equal(verifyCodexBinary(f,hash),true);assert.equal(verifyCodexBinary(f,'0'.repeat(64)),false);assert.equal(verifyCodexBinary('codex',hash),false);
  if(process.platform!=='win32'){
   chmodSync(f,0o777);assert.equal(verifyCodexBinary(f,hash),false);chmodSync(f,0o700);
   const link=join(root,'codex-symlink');symlinkSync(f,link);assert.equal(verifyCodexBinary(link,hash),false);
  }
  const script=Buffer.from('#!/bin/sh\nexit 0\n');writeFileSync(f,script);assert.equal(verifyCodexBinary(f,createHash('sha256').update(script).digest('hex')),false);
 }finally{rmSync(root,{recursive:true,force:true});}
 const env=codexQuotaEnvironment({HOME:'/home/example',PATH:'/bin',CODEX_HOME:'/home/example/.codex',OPENAI_API_KEY:'x',NODE_OPTIONS:'synthetic',LD_PRELOAD:'synthetic',HTTPS_PROXY:'synthetic'});
 assert.deepEqual(env,{HOME:'/home/example',PATH:'/bin',CODEX_HOME:'/home/example/.codex'});
});
test('owned child gets fixed arguments, EOF closes it, unverified local binary never launches; CLI guard',async()=>{
 let launches=0,signals=0;const {from,to}=fake();
 const child=Object.assign(new EventEmitter(),{stdout:from,stdin:to,kill:()=>{signals++;return true;},unref:()=>{}});
 to.once('finish',()=>child.emit('close',0,null));
 const launcher=(path:string,args:string[],options:SpawnOptions)=>{launches++;assert.equal(path,'/synthetic/codex');assert.deepEqual(args,['app-server','--listen','stdio://']);assert.equal(options.shell,false);assert.deepEqual(options.stdio,['pipe','pipe','ignore']);queueMicrotask(()=>child.emit('spawn'));return child;};
 const blocked=await readCodexQuotaLocal(binding,'/synthetic/codex','0'.repeat(64),launcher,()=>false,()=>time);assert.equal(blocked.reason,'binary-unverified');assert.equal(launches,0);
 const good=await readCodexQuotaLocal(binding,'/synthetic/codex','0'.repeat(64),launcher,()=>true,()=>time);assert.equal(good.reason,'observed');assert.equal(good.stopConfirmed,true);assert.equal(good.processStarted,true);assert.equal(signals,0);assert.equal(launches,1);
 const cli=join(__dirname,'delivery-cli.ts'),args=['--account','ACCOUNT-A','--pool','POOL-CODEX','--codex-bin','/absent/codex','--sha256','0'.repeat(64)];
 const no=spawnSync(process.execPath,['--import','tsx',cli,'quota-codex-read',...args],{encoding:'utf8'});assert.notEqual(no.status,0);
 const invalid=spawnSync(process.execPath,['--import','tsx',cli,'quota-codex-read',...args,'--execute'],{encoding:'utf8'});assert.equal(invalid.status,0,invalid.stderr);assert.equal(JSON.parse(invalid.stdout).reason,'binary-unverified');assert.equal(JSON.parse(invalid.stdout).processStarted,false);
});
test('only owned child is signalled; unconfirmed close discards observed quota and stops automatic use',async()=>{
 for(const neverClose of [false,true]){
  const {from,to}=fake();const signals:string[]=[];let unref=false;let dir='';
  const child=Object.assign(new EventEmitter(),{pid:12345,stdout:from,stdin:to,kill:(s:string)=>{signals.push(s);if(!neverClose)queueMicrotask(()=>child.emit('close',null,s));return true;},unref:()=>{unref=true;}});
  const launcher=(_path:string,_args:string[],opts:SpawnOptions)=>{dir=String(opts.cwd);queueMicrotask(()=>child.emit('spawn'));return child;};
  try{
   const r=await readCodexQuotaLocal(binding,'/synthetic/codex','0'.repeat(64),launcher,()=>true,()=>time);
   if(neverClose){assert.equal(r.reason,'stop-unconfirmed');assert.equal(r.stopConfirmed,false);assert.equal(r.quota.pools[0].reportedLevel,'unknown');assert.deepEqual(signals,['SIGTERM','SIGKILL']);assert.equal(unref,true);assert.equal('ownedPid' in r&&r.ownedPid,12345);}
   else{assert.equal(r.reason,'observed');assert.equal(r.stopConfirmed,true);assert.deepEqual(signals,['SIGTERM']);assert.equal(unref,false);}
  }finally{if(dir)rmSync(dir,{recursive:true,force:true});}
 }
});
test('notification before the read is superseded by the later correlated response',async()=>{
 const {from,to}=fake();from.write(JSON.stringify({method:'account/rateLimits/updated',params:{rateLimits:bucket}})+'\n');
 const r=await readCodexQuotaStream(binding,from,to,()=>time);assert.equal(r.reason,'observed');assert.equal(r.quota.pools[0].reportedLevel,'warning');
});

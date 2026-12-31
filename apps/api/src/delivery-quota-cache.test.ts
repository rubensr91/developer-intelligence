import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { chmodSync,lstatSync,mkdtempSync,realpathSync,rmSync,existsSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn,spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { previewQuotaObservation } from './delivery/quota-observation';
import { readQuotaCache,recordQuotaCache } from './delivery/quota-cache';
const time=Date.parse('2026-12-30T12:00:00.000Z');
const go={provider:'opencode-go' as const,accountId:'ACCOUNT-A',poolId:'POOL-GO'};
const codex={provider:'openai-codex' as const,accountId:'ACCOUNT-A',poolId:'POOL-CODEX'};
const skip=!process.getuid;
function root(){return mkdtempSync(join(realpathSync(tmpdir()),'di-quota-cache-test-'));}
function report(b:typeof go|typeof codex,p:number,at=time,status='ok',next:number|null=null,operatorRequired=false){
 const resetsAt=new Date(time+3600000).toISOString();const meter={status:'ok',percent:p,resetsAt};
 const bucket={limitId:'codex',limitName:'never-copy-private-label',primary:{usedPercent:p,windowDurationMins:300,resetsAt:(time+3600000)/1000},secondary:null,rateLimitReachedType:null,spendControlReached:false};
 const payload=b.provider==='opencode-go'?{usage:{rolling:meter,weekly:meter,monthly:meter}}:{rateLimits:bucket,rateLimitsByLimitId:{codex:bucket},ordinaryUsageAllowed:true,accountId:'private-id'};
 return {mode:b.provider==='opencode-go'?'local-go-quota-observer':'local-codex-quota-read',modelCalls:0,poolIdentityVerified:false,executionAuthorized:false,automaticSwitch:false,operatorRequired,nextPollAt:next===null?null:new Date(next).toISOString(),quota:previewQuotaObservation({schemaVersion:1,observations:[{...b,observedAt:new Date(at).toISOString(),status,retryAfterSeconds:status==='throttled'?180:null,payload:status==='ok'?JSON.parse(JSON.stringify(payload)):null}]},at)};
}
test('read-only absent cache creates nothing; explicit snapshots replace per pool with bounded private DB', {skip},()=>{
 const dir=root();try{const missing=join(dir,'not-created');assert.equal(readQuotaCache(missing,time).state,'not-configured');assert.equal(existsSync(missing),false);assert.equal(readQuotaCache(dir,time).state,'not-configured');assert.equal(existsSync(join(dir,'quota-cache.sqlite3')),false);
  assert.equal(recordQuotaCache(dir,go,report(go,30),time).outcome,'inserted');assert.equal(recordQuotaCache(dir,go,report(go,30),time).outcome,'unchanged');
  assert.equal(recordQuotaCache(dir,go,report(go,92,time+1000),time+1000).outcome,'replaced');assert.equal(recordQuotaCache(dir,go,report(go,30),time+1000).outcome,'ignored-older');
  assert.equal(recordQuotaCache(dir,codex,report(codex,10,time+1000),time+1000).outcome,'inserted');const r=readQuotaCache(dir,time+1001);assert.equal(r.state,'ok');assert.equal(r.pools.length,2);assert.equal(r.pools.find(p=>p.provider==='opencode-go')?.reportedLevel,'checkpoint');assert.equal(r.pools.find(p=>p.provider==='openai-codex')?.reportedLevel,'normal');assert.equal(r.networkUsed,false);assert.equal(r.executionAuthorized,false);assert.doesNotMatch(JSON.stringify(r),/private-label|private-id/);
  assert.equal(lstatSync(join(dir,'quota-cache.sqlite3')).mode&0o777,0o600);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('failure supersedes success, conflicts stay unknown until newer; stale/reset and retry are distinct', {skip},()=>{
 const dir=root();try{
  assert.equal(recordQuotaCache(dir,go,report(go,20),time).state,'recorded');
  assert.equal(recordQuotaCache(dir,go,report(go,99),time).outcome,'conflict');assert.equal(readQuotaCache(dir,time).pools[0].state,'conflict');assert.equal(readQuotaCache(dir,time).pools[0].reportedLevel,'unknown');assert.equal(recordQuotaCache(dir,go,report(go,20),time).outcome,'conflict');
  assert.equal(recordQuotaCache(dir,go,report(go,20,time+1000),time+1000).outcome,'replaced');assert.equal(readQuotaCache(dir,time+121001).pools[0].state,'stale');assert.equal(readQuotaCache(dir,time+121001).pools[0].reportedLevel,'unknown');
  const at=time+2000;assert.equal(recordQuotaCache(dir,go,report(go,20,at,'throttled',at+180000),at).outcome,'replaced');const throttled=readQuotaCache(dir,at+130000).pools[0];assert.equal(throttled.state,'stale');assert.equal(throttled.advice,'wait-before-recheck');assert.equal(throttled.reportedLevel,'unknown');
  assert.equal(recordQuotaCache(dir,go,report(go,20,at+1000,'forbidden',null,true),at+1000).outcome,'replaced');const blocked=readQuotaCache(dir,at+1000).pools[0];assert.equal(blocked.operatorRequired,true);assert.equal(blocked.advice,'operator-required');assert.equal(blocked.reportedLevel,'unknown');
  assert.equal(recordQuotaCache(dir,go,report(go,20,time+5000),time+2000).state,'unavailable');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('database refuses unsafe paths, corruption, over-capacity and active write contention without deleting a journal', {skip},()=>{
 const dir=root();try{
  const link=join(dir,'symlink');symlinkSync(dir,link);assert.equal(readQuotaCache(link,time).state,'unavailable');assert.equal(recordQuotaCache(link,go,report(go,20),time).state,'unavailable');
  chmodSync(dir,0o755);assert.equal(recordQuotaCache(dir,go,report(go,20),time).state,'unavailable');chmodSync(dir,0o700);
  for(let i=0;i<32;i++){const b={...go,poolId:`POOL-${i}`};assert.equal(recordQuotaCache(dir,b,report(b,20),time).state,'recorded');}
  assert.equal(recordQuotaCache(dir,go,report(go,20),time).state,'unavailable');assert.equal(readQuotaCache(dir,time).pools.length,32);
  const path=join(dir,'quota-cache.sqlite3'),db=new DatabaseSync(path);try{db.exec('BEGIN IMMEDIATE');const b={...go,poolId:'POOL-0'};assert.equal(recordQuotaCache(dir,b,report(b,80,time+1),time+1).state,'unavailable');db.exec('ROLLBACK');
    db.exec("UPDATE quota_pool SET digest='invalid' WHERE pool_key=(SELECT pool_key FROM quota_pool LIMIT 1)");assert.equal(readQuotaCache(dir,time).state,'unavailable');
  }finally{db.close();}
  const wrong=join(dir,'wrong');writeFileSync(wrong,'unrelated local file',{mode:0o600});const pathDir=root();try{symlinkSync(wrong,join(pathDir,'quota-cache.sqlite3'));assert.equal(readQuotaCache(pathDir,time).state,'unavailable');assert.equal(recordQuotaCache(pathDir,go,report(go,20),time).state,'unavailable');assert.equal(lstatSync(wrong).size,20);}finally{rmSync(pathDir,{recursive:true,force:true});}
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('two actual processes cannot overwrite newer snapshot with delayed arrival', {skip},async()=>{
 const dir=root();try{assert.equal(recordQuotaCache(dir,go,report(go,30),time).state,'recorded');
  const module=join(__dirname,'delivery/quota-cache.ts');
  const launch=(r:ReturnType<typeof report>,at:number)=>new Promise<string>((resolve,reject)=>{
   const code='const {recordQuotaCache}=require(process.argv[1]); const {readFileSync}=require("node:fs");const x=JSON.parse(readFileSync(0,"utf8"));process.stdout.write(JSON.stringify(recordQuotaCache(x.dir,x.binding,x.reader,x.at)));';
   const p=spawn(process.execPath,['--import','tsx','-e',code,module],{stdio:['pipe','pipe','ignore']});let out='';p.stdout.on('data',d=>out+=String(d));p.on('error',reject);p.on('close',code=>code===0?resolve(JSON.parse(out).state):reject(new Error('child failed')));p.stdin.end(JSON.stringify({dir,binding:go,reader:r,at}));
  });
  const outcomes=await Promise.all([launch(report(go,95,time+2000),time+2000),launch(report(go,10,time+1000),time+2000)]);assert.deepEqual(outcomes,['recorded','recorded']);assert.equal(readQuotaCache(dir,time+2001).pools[0].reportedLevel,'checkpoint');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('CLI status is offline, rejects execution flag, explicit failed reader can cache unknown without starting process', {skip},()=>{
 const dir=root();try{const cli=join(__dirname,'delivery-cli.ts'),r=spawnSync(process.execPath,['--import','tsx',cli,'quota-status','--cache',dir],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).state,'not-configured');assert.equal(existsSync(join(dir,'quota-cache.sqlite3')),false);
  const rejected=spawnSync(process.execPath,['--import','tsx',cli,'quota-status','--cache',dir,'--execute'],{encoding:'utf8'});assert.notEqual(rejected.status,0);
  const obs=spawnSync(process.execPath,['--import','tsx',cli,'quota-codex-read','--account','ACCOUNT-A','--pool','POOL-CODEX','--codex-bin','/absent/codex','--sha256','0'.repeat(64),'--cache',dir,'--execute'],{encoding:'utf8'});assert.equal(obs.status,0,obs.stderr);const value=JSON.parse(obs.stdout);assert.equal(value.processStarted,false);assert.equal(value.cache.state,'recorded');const state=readQuotaCache(dir);assert.equal(state.pools[0].reportedLevel,'unknown');assert.equal(state.pools[0].operatorRequired,true);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('reset crossed inside freshness window and unrelated database stay unavailable', {skip},()=>{
 const dir=root();const other=root();try{const near=time+3590000;assert.equal(recordQuotaCache(dir,go,report(go,20,near),near).state,'recorded');const stale=readQuotaCache(dir,near+20000).pools[0];assert.equal(stale.state,'stale');assert.equal(stale.reportedLevel,'unknown');
  const path=join(other,'quota-cache.sqlite3');const db=new DatabaseSync(path);db.exec('CREATE TABLE unrelated (n INTEGER); INSERT INTO unrelated VALUES(42);');db.close();chmodSync(path,0o600);
  assert.equal(recordQuotaCache(other,go,report(go,20),time).state,'unavailable');assert.equal(readQuotaCache(other,time).state,'unavailable');const verify=new DatabaseSync(path,{readOnly:true});try{assert.equal(verify.prepare('SELECT n FROM unrelated').get()?.n,42);assert.equal(Number(verify.prepare('PRAGMA user_version').get()?.user_version),0);}finally{verify.close();}
 }finally{rmSync(dir,{recursive:true,force:true});rmSync(other,{recursive:true,force:true});}
});

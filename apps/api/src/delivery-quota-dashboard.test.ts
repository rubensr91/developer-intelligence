import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync,realpathSync,rmSync,existsSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { quotaDashboardView } from './delivery/quota-dashboard';
import { recordQuotaCache } from './delivery/quota-cache';
import { createGoQuotaObserver } from './delivery/go-quota-reader';
const skip=!process.getuid;const root=()=>mkdtempSync(join(realpathSync(tmpdir()),'di-quota-dashboard-'));
const env={RADAR_SOURCES:'none',JOBS_PUBLIC_SOURCES:'none',JOBS_LEVER_SOURCES:'none',DI_AUTH_MODE:'local'};
async function save(dir:string,p:number,now:number,i=0){const binding={provider:'opencode-go' as const,accountId:'ACCOUNT-PRIVATE',poolId:`POOL-PRIVATE-${i}`};const data=Buffer.from(JSON.stringify({usage:Object.fromEntries(['rolling','weekly','monthly'].map(w=>[w,{status:'ok',percent:p,resetsAt:new Date(now+3600000).toISOString()}]))}));const observed=await createGoQuotaObserver(binding,()=> 'fixture-key',async()=>({httpStatus:200,retryAfter:null,body:data}),()=>now).observe();assert.equal(recordQuotaCache(dir,binding,observed,now).state,'recorded');}
test('local projection capped, stale no windows, remote disables before reading', {skip},async()=>{
 const dir=root();try{const now=Date.parse('2026-12-30T12:00:00.000Z');assert.equal((await quotaDashboardView(dir,true,now)).status,'not-configured');assert.equal(existsSync(join(dir,'quota-cache.sqlite3')),false);assert.equal((await quotaDashboardView('/nonexistent/remote',false,now)).status,'remote-disabled');
  for(let i=0;i<10;i++)await save(dir,i===9?100:10,now,i);const view=await quotaDashboardView(dir,true,now);assert.equal(view.status,'ok');assert.equal(view.total,10);assert.equal(view.omitted,2);assert.equal(view.items[0].level,'exhausted');assert.equal(view.executionAuthorized,false);assert.equal(view.capacityVerified,false);assert.equal(view.networkUsed,false);assert.doesNotMatch(JSON.stringify(view),/ACCOUNT-PRIVATE|POOL-PRIVATE|fixture-key/);
  const stale=await quotaDashboardView(dir,true,now+121000);assert.ok(stale.items.every(p=>p.state==='stale'&&p.windows.length===0&&p.level==='unknown'));
  const alias=dir+'-alias';symlinkSync(dir,alias);try{assert.equal((await quotaDashboardView(alias,true,now)).status,'unavailable');}finally{rmSync(alias);}
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('actual agent feed includes cache only when local configured; authenticated remote with no cache exposure',{skip},async()=>{
 const dir=root();try{await save(dir,92,Date.now());const app=await NestFactory.create(AppModule.register({pool:null,env:{...env,DI_QUOTA_CACHE_DIR:dir}}),{logger:false,bodyParser:false});try{await app.listen(0,'127.0.0.1');const url=await app.getUrl()+'/api/agents';const response=await fetch(url);assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');const observed=(await response.json()).quotaObservation;assert.equal(observed.status,'ok');assert.equal(observed.items[0].level,'checkpoint');assert.equal(observed.items[0].windows.length,3);assert.doesNotMatch(JSON.stringify(observed),/ACCOUNT-PRIVATE|POOL-PRIVATE|fixture-key/);const dedicated=await fetch(url+'/quota');assert.equal(dedicated.status,200);assert.equal(dedicated.headers.get('cache-control'),'no-store');const compact=await dedicated.json();assert.equal(compact.status,observed.status);assert.deepEqual(compact.items,observed.items);assert.equal(compact.executionAuthorized,false);assert.equal((await fetch(url+'/quota',{headers:{Origin:'https://outside.invalid'}})).status,403);assert.equal((await fetch(url,{headers:{Origin:'https://outside.invalid'}})).status,403);}finally{await app.close();}
  const cred=createHash('sha256').update('synthetic quota remote test').digest('hex');const auth='Basic '+Buffer.from('operator:'+cred).toString('base64');
  const remote=await NestFactory.create(AppModule.register({pool:null,env:{...env,DI_AUTH_MODE:'single-user',DI_AUTH_PASSWORD:cred,DI_HTTPS_ORIGIN:'https://di.example.invalid',DI_QUOTA_CACHE_DIR:dir}}),{logger:false,bodyParser:false});try{await remote.listen(0,'127.0.0.1');const url=await remote.getUrl()+'/api/agents';assert.equal((await fetch(url)).status,401);const response=await fetch(url,{headers:{Authorization:auth}});assert.equal(response.status,200);const quota=(await response.json()).quotaObservation;assert.equal(quota.status,'remote-disabled');assert.deepEqual(quota.items,[]);assert.equal((await fetch(url+'/quota')).status,401);const compact=await fetch(url+'/quota',{headers:{Authorization:auth}});assert.equal(compact.status,200);assert.equal((await compact.json()).status,'remote-disabled');}finally{await remote.close();}
 }finally{rmSync(dir,{recursive:true,force:true});}
});

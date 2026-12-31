import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { TaskUsageModule, createTaskUsageReader, taskUsageSummary } from './metrics/task-usage-http';
import { opencodeMetricsAdapter } from './metrics/opencode';
import { AppModule } from './app';

const time='2026-01-01T10:00:00.000Z';
const cred=createHash('sha256').update('synthetic task usage test').digest('hex');
const authorization='Basic '+Buffer.from('operator:'+cred).toString('base64');
const id=(n:number)=>n.toString(16).padStart(8,'0')+'-0000-0000-0000-000000000001';
const privateMarker='model-'+'a'.repeat(32);
const taskId=id(1);
function usage(n:number,source:'native'|'go',input:number|null,task=taskId){
  return {version:1,id:id(n),task,type:'usage',time,session:'session-'+'b'.repeat(32),role:'general',model:privateMarker,
    source,kind:'primary',input,output:5,reasoning:2,cache_read:1,cache_write:0,cost:source==='native'?0:0.01,
    list_cost:source==='native'?null:0.03,allowance:source==='native'?null:0.02,billing_source:source==='native'?'unknown':'go'};
}
function write<T extends {id:string}>(dir:string,event:T){
  writeFileSync(join(dir,event.id+'.json'),JSON.stringify(event),{mode:0o600});
}
function fixture(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'di-task-usage-')),root=mkdtempSync(join(tmpdir(),'di-task-root-'));
  t.after(()=>{rmSync(dir,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});});
  return {dir,root};
}

test('actual guarded loopback HTTP imports bounded task-only usage without path, model, session or raw UUID',async t=>{
  const {dir,root}=fixture(t);
  write(dir,usage(2,'native',7));write(dir,usage(3,'go',null));write(dir,{...usage(4,'native',4),prompt:'private synthetic marker'});
  const app=await NestFactory.create(TaskUsageModule.register({DI_TASK_METRICS_DIR:dir},root),{logger:false,bodyParser:false});
  try{
    await app.listen(0,'127.0.0.1'); const url=await app.getUrl()+'/api/agents/task-usage';
    const result=await fetch(url);assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store');
    const body=await result.json();assert.equal(body.status,'ok');assert.equal(body.sourceFreshness,'not-observed');
    assert.equal(body.snapshot.coverage,'partial');assert.equal(body.snapshot.omittedEvents,1);assert.equal(body.snapshot.totalTasks,1);
    const task=body.snapshot.tasks[0];assert.match(task.taskId,/^[0-9a-f]{64}$/);assert.equal(task.binding,'unlinked-task');
    assert.equal(body.attribution,'source-task-only');assert.equal(body.crossStreamTotal,null);assert.equal(body.executionAuthorized,false);
    assert.deepEqual(task.streams.map((s:{id:string})=>s.id),['native','go']);
    assert.equal(task.streams[0].tokens.totalExcludingDoubleCount.knownSubtotal,13);
    assert.equal(task.streams[0].money.estimatedCost.knownSubtotal,null);
    assert.equal(task.streams[1].tokens.totalExcludingDoubleCount.knownSubtotal,null);
    assert.equal(task.streams[1].money.balanceCharge.knownSubtotal,0.01);
    assert.equal(task.streams[1].money.listPrice.knownSubtotal,0.03);
    for(const text of [dir,taskId,privateMarker,'session-','private synthetic marker','byModel'])assert(!JSON.stringify(body).includes(text));
    const compact=await fetch(url+'-summary');assert.equal(compact.status,200);assert.equal(compact.headers.get('cache-control'),'no-store');
    const summary=await compact.json();assert.equal(summary.status,'ok');assert.equal(summary.cached,true);assert.equal(summary.coverage,'partial');assert.equal(summary.crossStreamTotal,null);assert.equal(summary.sourceFreshness,'not-observed');
    assert.equal(summary.snapshot.tasks[0].taskId,task.taskId);assert.deepEqual(summary.snapshot.tasks[0].streams.map((v:{id:string})=>v.id),['native','go']);
    assert.deepEqual(summary.snapshot.tasks[0].streams[0].tokens,task.streams[0].tokens.totalExcludingDoubleCount);assert.deepEqual(summary.snapshot.tasks[0].streams[1].money,task.streams[1].money);
    for(const text of [dir,taskId,privateMarker,'session-','private synthetic marker','byModel'])assert(!JSON.stringify(summary).includes(text));
    assert.equal((await fetch(url+'-summary?path=arbitrary')).status,400);assert.equal((await fetch(url+'-summary',{headers:{Origin:'https://outside.example'}})).status,403);
    assert.equal((await fetch(url+'?path=arbitrary')).status,400);
    assert.equal((await fetch(url,{headers:{Origin:'https://outside.example'}})).status,403);
    assert.notEqual((await fetch(url,{method:'POST'})).status,200);
  }finally{await app.close();}
});

test('missing, unsafe, repository-contained or ancestor sources fail closed; remote disabled before reading',t=>{
  const {dir,root}=fixture(t);
  let reads=0;
  const adapter={import(path:string){reads++;return opencodeMetricsAdapter.import(path);}};
  const remote=createTaskUsageReader({DI_TASK_METRICS_DIR:dir,DI_AUTH_MODE:'single-user',DI_AUTH_PASSWORD:cred,DI_HTTPS_ORIGIN:'https://di.example.invalid'},root,undefined,adapter);
  assert.equal(remote.snapshot().status,'remote-disabled');assert.equal(remote.snapshot().snapshot,null);assert.equal(reads,0);
  assert.equal(createTaskUsageReader({},root,undefined,adapter).snapshot().status,'not-configured');assert.equal(reads,0);
  for(const path of [root,join(root,'child'),join(dir,'..'),'relative','']){
    assert.equal(createTaskUsageReader({DI_TASK_METRICS_DIR:path},root,undefined,adapter).snapshot().status,'unavailable');
  }
  assert.equal(reads,0);
  chmodSync(dir,0o755);
  assert.equal(createTaskUsageReader({DI_TASK_METRICS_DIR:dir},root).snapshot().status,'unavailable');
  chmodSync(dir,0o700);
  const link=join(root,'link');symlinkSync(dir,link);
  assert.equal(createTaskUsageReader({DI_TASK_METRICS_DIR:link},root).snapshot().status,'unavailable');
  assert.equal(createTaskUsageReader({DI_TASK_METRICS_DIR:join(dir,'missing')},root).snapshot().status,'unavailable');
});

test('cache throttles successes and failures, replaces observed values and never retains a failed source snapshot',t=>{
  const {dir,root}=fixture(t);
  let now=Date.parse(time),reads=0;
  const reader=createTaskUsageReader({DI_TASK_METRICS_DIR:dir},root,()=>new Date(now),{import(path:string){reads++;return opencodeMetricsAdapter.import(path);}});
  write(dir,usage(2,'native',7));
  const first=reader.snapshot();assert.equal(first.cached,false);assert.equal(reads,1);
  write(dir,usage(3,'native',10));now+=59_999;
  assert.equal(reader.snapshot().cached,true);assert.equal(reader.snapshot().readAt,first.readAt);assert.equal(reads,1);
  now++;const replacement=reader.snapshot();assert.equal(reads,2);assert.equal(replacement.cached,false);
  assert.equal(replacement.snapshot?.tasks[0].streams[0].tokens.totalExcludingDoubleCount.knownSubtotal,29);
  assert.equal(replacement.snapshot?.tasks[0].taskId,first.snapshot?.tasks[0].taskId);
  chmodSync(dir,0o755);now+=60_000;
  assert.equal(reader.snapshot().snapshot,null);assert.equal(reader.snapshot().status,'unavailable');assert.equal(reads,3);
  chmodSync(dir,0o700);now+=60_000;
  assert.equal(reader.snapshot().status,'ok');assert.equal(reads,4);
  now-=60_001;assert.equal(reader.snapshot().cached,true);assert.equal(reads,4);
});

test('bounded deterministic projection of many task IDs; does not merge task aggregates or emit model labels',t=>{
  const {dir,root}=fixture(t);
  for(let n=1;n<=102;n++)write(dir,usage(n+200,'native',n,id(n)));
  const reader=createTaskUsageReader({DI_TASK_METRICS_DIR:dir},root);
  const result=reader.snapshot().snapshot!;
  assert.equal(result.totalTasks,102);assert.equal(result.returnedTasks,100);assert.equal(result.omittedTasks,2);
  assert.equal(new Set(result.tasks.map(t=>t.taskId)).size,100);
  assert.deepEqual(result.tasks.map(t=>t.taskId),[...result.tasks.map(t=>t.taskId)].sort());
  assert.deepEqual(reader.snapshot().snapshot,result);
  const compact=taskUsageSummary(reader.snapshot());assert.equal(compact.snapshot?.tasks.length,8);assert.equal(compact.snapshot?.omittedTasks,94);assert.equal(compact.snapshot?.totalTasks,102);
  result.tasks[0].taskId="fixture mutation";assert.notEqual(reader.snapshot().snapshot?.tasks[0].taskId,"fixture mutation");
});

test('actual AppModule route applies single-user authentication and remote deployment cannot expose local data',async t=>{
  const {dir}=fixture(t);write(dir,usage(2,'native',7));
  const env={DI_TASK_METRICS_DIR:dir,DI_AUTH_MODE:'single-user',DI_AUTH_PASSWORD:cred,RADAR_SOURCES:'none',JOBS_LEVER_SOURCES:'none',JOBS_PUBLIC_SOURCES:'none',AI_PROVIDER:'none',DATABASE_URL:''};
  const app=await NestFactory.create(AppModule.register({env}),{logger:false,bodyParser:false});
  try{await app.listen(0,'127.0.0.1');const url=await app.getUrl()+'/api/agents/task-usage';
    assert.equal((await fetch(url)).status,401);
    const response=await fetch(url,{headers:{Authorization:authorization}});assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal((await response.json()).status,'ok');assert.equal((await fetch(url+'-summary')).status,401);assert.equal((await (await fetch(url+'-summary',{headers:{Authorization:authorization}})).json()).status,'ok');
  }finally{await app.close();}
  const remote=await NestFactory.create(AppModule.register({env:{...env,DI_HTTPS_ORIGIN:'https://di.example.invalid'}}),{logger:false,bodyParser:false});
  try{await remote.listen(0,'127.0.0.1');const url=await remote.getUrl()+'/api/agents/task-usage';
    const response=await fetch(url,{headers:{Authorization:authorization}});assert.equal(response.status,200);
    const body=await response.json();assert.equal(body.status,'remote-disabled');assert.equal(body.snapshot,null);const summary=await (await fetch(url+'-summary',{headers:{Authorization:authorization}})).json();assert.equal(summary.status,'remote-disabled');assert.equal(summary.snapshot,null);
  }finally{await remote.close();}
});

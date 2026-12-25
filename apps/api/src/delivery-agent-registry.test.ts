import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync, symlinkSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { AgentRegistry } from './delivery/agent-registry';

const at='2026-12-25T10:00:00.000Z';
const source={instanceId:'INSTANCE-DEMO',adapter:'fixture',version:'1',mode:'fixture'};
const session={sessionId:'SESSION-DEMO',agentId:'AGENT-DEMO',binding:null,model:null,startedAt:at,heartbeatAt:at,lastActivityAt:at,
  state:'active',revision:1,declaredCapabilities:['observe','cancel'],probedCapabilities:['observe'],usage:null,
  events:[{revision:1,at,state:'active',kind:'registered',referenceId:null}]};
const snapshot=(sequence=1,sessions:unknown[]=[session],kind='snapshot',observedAt=at)=>({schemaVersion:1,instanceId:source.instanceId,adapter:source.adapter,version:source.version,sequence,observedAt,kind,sessions});
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'di-agents-'));const path=join(root,source.instanceId+'.json');
  const put=(value:unknown)=>{const temp=join(root,'tmp.json');writeFileSync(temp,JSON.stringify(value),{mode:0o600});renameSync(temp,path);};
  writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[source]}),{mode:0o600});
  let now=new Date(at);const registry=new AgentRegistry(root,()=>now);
  return {root,path,put,registry,advance:(ms:number)=>now=new Date(Date.parse(at)+ms),clean:()=>rmSync(root,{recursive:true,force:true})};
}
test('registry disabled unless operator explicitly chooses a private directory',()=>{
  const r=new AgentRegistry(undefined).snapshot();assert.equal(r.status,'not-configured');assert.deepEqual(r.sessions,[]);
});
test('private source snapshot, idempotent repeats, delta and expiry without inferred stop',()=>{
  const f=fixture();try{
    f.put(snapshot());let r=f.registry.snapshot();assert.equal(r.sessions[0].effectiveState,'active');assert.equal(r.sessions[0].readOnly,true);
    assert.deepEqual(f.registry.snapshot(),r);f.advance(1000);
    const t=new Date(Date.parse(at)+1000).toISOString();
    const next={...session,revision:2,state:'waiting-for-human',heartbeatAt:t,lastActivityAt:t,events:[...session.events,{revision:2,at:t,state:'waiting-for-human',kind:'state-changed',referenceId:null}]};
    f.put(snapshot(2,[next],'delta',t));r=f.registry.snapshot();assert.equal(r.sessions[0].effectiveState,'waiting-for-human');assert.equal(r.sessions.length,1);
    f.advance(122000);assert.equal(f.registry.snapshot().sessions[0].effectiveState,'stale');
    rmSync(f.path);assert.equal(f.registry.snapshot().sessions[0].effectiveState,'unknown');
  }finally{f.clean();}
});
test('gap requires snapshot; conflicting repeats, foreign sources, and immutable binding fail closed',()=>{
  const f=fixture();try{
    f.put(snapshot());f.registry.snapshot();
    f.put(snapshot(3,[],'delta'));assert.equal(f.registry.snapshot().status,'unavailable');
    f.put(snapshot(3));assert.equal(f.registry.snapshot().status,'ok');
    f.put({...snapshot(3),sessions:[]});assert.equal(f.registry.snapshot().sessions[0].effectiveState,'unknown');
    f.put({...snapshot(4),instanceId:'INSTANCE-OTHER'});assert.equal(f.registry.snapshot().status,'unavailable');
    f.put(snapshot(4,[{...session,binding:{projectId:'PROJECT-A',taskId:'TASK-A',runId:'RUN-A',attempt:1,roleId:'ROLE-A'}}]));assert.equal(f.registry.snapshot().status,'unavailable');
    f.put(snapshot(4,[]));assert.equal(f.registry.snapshot().sessions[0].effectiveState,'stale');
    f.put(snapshot(5,[],'delta'));assert.equal(f.registry.snapshot().sessions[0].effectiveState,'stale');
  }finally{f.clean();}
});
test('rejects private fields, duplicates, unknown file mode, symlinks, and unconfigured instance',()=>{
  const f=fixture();try{
    f.put(snapshot(1,[{...session,prompt:'fixture private text'}]));assert.deepEqual(f.registry.snapshot().sessions,[]);
    f.put(snapshot(1,[session,session]));assert.equal(f.registry.snapshot().status,'unavailable');
    f.put(snapshot());chmodSync(f.path,0o644);assert.equal(f.registry.snapshot().status,'unavailable');
    rmSync(f.path);symlinkSync(join(f.root,'registry.json'),f.path);assert.equal(f.registry.snapshot().status,'unavailable');
    rmSync(f.path);writeFileSync(join(f.root,'INSTANCE-OTHER.json'),JSON.stringify(snapshot()),{mode:0o600});assert.deepEqual(f.registry.snapshot().sessions,[]);
  }finally{f.clean();}
});
test('HTTP agent registry is guarded and no-store, with no mutation route',async()=>{
  const f=fixture();const t=new Date().toISOString();f.put(snapshot(1,[{...session,startedAt:t,heartbeatAt:t,lastActivityAt:t,events:[{...session.events[0],at:t}]}],'snapshot',t));
  const app=await NestFactory.create(AppModule.register({pool:null,env:{DI_AGENT_REGISTRY_DIR:f.root,RADAR_SOURCES:'none'}}),{logger:false,bodyParser:false});
  try{
    await app.listen(0,'127.0.0.1');
    const base=await app.getUrl();
    const ok=await fetch(base+'/api/agents');assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store');
    const body=await ok.json();assert.equal(body.readOnly,true);assert.equal(body.sessions.length,1);
    assert.equal((await fetch(base+'/api/agents',{headers:{Origin:'https://example.invalid'}})).status,403);
    assert.notEqual((await fetch(base+'/api/agents',{method:'POST'})).status,200);
    assert.equal(JSON.stringify(body).includes(f.root),false);
  }finally{await app.close();f.clean();}
});

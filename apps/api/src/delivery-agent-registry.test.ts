import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync, symlinkSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { AgentRegistry, OBSERVED_TITLE_MAX_LENGTH, sanitizeObservedTitle } from './delivery/agent-registry';

const at='2026-12-25T10:00:00.000Z';
const source={instanceId:'INSTANCE-DEMO',adapter:'fixture',version:'1',mode:'fixture'};
const session={sessionId:'SESSION-DEMO',agentId:'AGENT-DEMO',binding:null,model:null,observedRole:'persistente-coder',startedAt:at,heartbeatAt:at,lastActivityAt:at,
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
test('live-retention sources replace current rows without accumulating historical identities past the cap',()=>{
  const root=mkdtempSync(join(tmpdir(),'di-agents-live-'));
  const live={instanceId:'INSTANCE-LIVE',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const path=join(root,live.instanceId+'.json');
  const put=(value:unknown)=>{const temp=join(root,'tmp.json');writeFileSync(temp,JSON.stringify(value),{mode:0o600});renameSync(temp,path);};
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[live]}),{mode:0o600});
    const registry=new AgentRegistry(root,()=>new Date(at));
    const row=(n:number)=>({...session,sessionId:`SESSION-${String(n).padStart(3,'0')}`,agentId:`AGENT-${String(n).padStart(3,'0')}`});
    const snap=(n:number,kind:'snapshot'|'delta'='snapshot')=>({schemaVersion:1,instanceId:live.instanceId,adapter:live.adapter,version:live.version,
      sequence:n,observedAt:at,kind,sessions:[row(n)],discovery:'active'});
    for(let n=1;n<=70;n++){
      put(snap(n));
      const result=registry.snapshot();
      assert.equal(result.status,'ok',`sequence ${n}`);
      assert.deepEqual(result.sessions.map(s=>s.sessionId),[`SESSION-${String(n).padStart(3,'0')}`]);
    }
    put(snap(71,'delta'));
    assert.equal(registry.snapshot().status,'unavailable');
    put(snap(71));
    assert.equal(registry.snapshot().status,'ok');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('registry enforces discovery, retention and adapter contracts and preserves cached rows on incompatible snapshots',()=>{
  const root=mkdtempSync(join(tmpdir(),'di-agents-mode-'));
  const explicitSource={instanceId:'INSTANCE-MODE',adapter:'opencode',version:'2.6.7',mode:'external'};
  const liveSource={instanceId:'INSTANCE-MODE-LIVE',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const path=join(root,explicitSource.instanceId+'.json'),livePath=join(root,liveSource.instanceId+'.json');
  const put=(target:string,value:unknown)=>{const temp=join(root,'tmp.json');writeFileSync(temp,JSON.stringify(value),{mode:0o600});renameSync(temp,target);};
  const snap=(source:{instanceId:string;adapter:string;version:string},n:number,sessionValue:unknown,discovery?:'active')=>({
    schemaVersion:1,instanceId:source.instanceId,adapter:source.adapter,version:source.version,
    sequence:n,observedAt:at,kind:'snapshot',sessions:[sessionValue],...(discovery?{discovery}:{})});
  const explicit={...session,sessionId:'SESSION-MODE-EXPLICIT',agentId:'AGENT-MODE-ONE',
    binding:{projectId:'PROJECT-MODE',taskId:'TASK-MODE',runId:'RUN-MODE',attempt:1,roleId:'ROLE-MODE'}};
  const auto={...session,sessionId:'SESSION-MODE-AUTO',agentId:'AGENT-MODE-TWO',binding:null};
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[explicitSource]}),{mode:0o600});
    const registry=new AgentRegistry(root,()=>new Date(at));
    put(path,snap(explicitSource,1,explicit));
    assert.deepEqual(registry.snapshot().sessions.map(s=>s.sessionId),['SESSION-MODE-EXPLICIT']);
    put(path,snap(explicitSource,2,auto,'active'));
    let result=registry.snapshot();
    assert.equal(result.status,'unavailable');assert.equal(result.sessions.length,1);
    assert.equal(result.sessions[0].sessionId,'SESSION-MODE-EXPLICIT');assert.equal(result.sessions[0].effectiveState,'unknown');

    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[liveSource]}),{mode:0o600});
    const liveRegistry=new AgentRegistry(root,()=>new Date(at));
    put(livePath,snap(liveSource,1,auto));
    assert.equal(liveRegistry.snapshot().status,'unavailable');assert.deepEqual(liveRegistry.snapshot().sessions,[]);
    put(livePath,snap(liveSource,2,auto,'active'));
    result=liveRegistry.snapshot();
    assert.equal(result.status,'ok');assert.deepEqual(result.sessions.map(s=>s.sessionId),['SESSION-MODE-AUTO']);
    put(livePath,snap(liveSource,3,auto));
    result=liveRegistry.snapshot();
    assert.equal(result.status,'unavailable');assert.equal(result.sessions.length,1);
    assert.equal(result.sessions[0].sessionId,'SESSION-MODE-AUTO');assert.equal(result.sessions[0].effectiveState,'unknown');

    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[{...liveSource,adapter:'fixture'}]}),{mode:0o600});
    result=new AgentRegistry(root,()=>new Date(at)).snapshot();
    assert.equal(result.status,'unavailable');assert.deepEqual(result.sources,[]);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('registry exposes opaque parent links once, rejects self-parent and immutable parent changes',()=>{
  const f=fixture();try{
    const parent={...session,sessionId:'SESSION-PARENT',agentId:'AGENT-PARENT'};
    const child={...session,sessionId:'SESSION-CHILD',agentId:'AGENT-CHILD',parentSessionId:'SESSION-PARENT'};
    f.put(snapshot(1,[parent,child]));let r=f.registry.snapshot();
    assert.equal(r.status,'ok');assert.equal(r.sessions.find(s=>s.sessionId==='SESSION-CHILD')?.parentSessionId,'SESSION-PARENT');
    f.put(snapshot(1,[parent,{...child,parentSessionId:'SESSION-CHILD'}]));assert.equal(f.registry.snapshot().status,'unavailable');
    f.put(snapshot(1,[parent,child]));assert.equal(f.registry.snapshot().status,'ok');
    f.advance(1000);const t=new Date(Date.parse(at)+1000).toISOString();
    const next=(s:typeof session,extra:Record<string,unknown>={})=>({...s,revision:2,heartbeatAt:t,lastActivityAt:t,
      events:[...s.events,{revision:2,at:t,state:'active',kind:'heartbeat',referenceId:null}],...extra});
    f.put(snapshot(2,[next(parent),next(child,{parentSessionId:'SESSION-OTHER'})],'delta',t));
    assert.equal(f.registry.snapshot().status,'unavailable');
    f.put(snapshot(2,[next(parent),next(child)],'delta',t));r=f.registry.snapshot();
    assert.equal(r.status,'ok');assert.equal(r.sessions.find(s=>s.sessionId==='SESSION-CHILD')?.parentSessionId,'SESSION-PARENT');
    // A legacy row without a parent may be enriched once; it cannot lose or swap it afterwards.
    f.advance(2000);const t2=new Date(Date.parse(at)+2000).toISOString();
    const fresh={...session,sessionId:'SESSION-FRESH',agentId:'AGENT-FRESH'};
    f.put(snapshot(3,[fresh],'delta',t2));assert.equal(f.registry.snapshot().status,'ok');
    f.advance(3000);const t3=new Date(Date.parse(at)+3000).toISOString();
    f.put(snapshot(4,[{...fresh,revision:2,heartbeatAt:t3,lastActivityAt:t3,parentSessionId:parent.sessionId,
      events:[...fresh.events,{revision:2,at:t3,state:'active',kind:'heartbeat',referenceId:null}]}],'delta',t3));
    r=f.registry.snapshot();
    assert.equal(r.status,'ok');assert.equal(r.sessions.find(s=>s.sessionId==='SESSION-FRESH')?.parentSessionId,'SESSION-PARENT');
  }finally{f.clean();}
});

test('observed role is optional and bounded without inference',()=>{
  const valid=fixture();try{
    valid.put(snapshot(1,[{...session,observedRole:'persistente-coder'}]));
    assert.equal(valid.registry.snapshot().sessions[0].observedRole,'persistente-coder');
    valid.put(snapshot(1,[{...session,observedRole:'invalid role'}]));
    assert.equal(valid.registry.snapshot().status,'unavailable');
    valid.put(snapshot(1,[{...session,observedRole:'x'.repeat(65)}]));
    assert.equal(valid.registry.snapshot().status,'unavailable');
  }finally{valid.clean();}
  const absent=fixture();try{
    const withoutRole={...session};delete (withoutRole as {observedRole?:string}).observedRole;
    absent.put(snapshot(1,[withoutRole]));
    assert.equal(absent.registry.snapshot().status,'ok');
    assert.equal(absent.registry.snapshot().sessions[0].observedRole,undefined);
    absent.advance(1000);
    const t=new Date(Date.parse(at)+1000).toISOString();
    absent.put({...snapshot(1,[{...withoutRole,revision:2,heartbeatAt:t,lastActivityAt:t,
      events:[...withoutRole.events,{revision:2,at:t,state:'active',kind:'heartbeat',referenceId:null}]}]),
      sequence:2,observedAt:t});
    assert.equal(absent.registry.snapshot().status,'ok');
    assert.equal(absent.registry.snapshot().sessions[0].observedRole,undefined);
  }finally{absent.clean();}
});

test('observed title is optional, sanitized, mutable on a new revision and absent when removed without changing task',()=>{
  assert.equal(sanitizeObservedTitle('  Sesión\u202e ficticia\u0085  de\tprueba  '), 'Sesión ficticia de prueba');
  assert.equal(sanitizeObservedTitle('\u061c\u200e\u200f\u200bCaso\u2066 bidi\u2069'), 'Caso bidi');
  assert.equal(sanitizeObservedTitle('cafe\u0301'), 'café');
  const separated = sanitizeObservedTitle('e\u200B\u0301');
  assert.equal(separated, 'é');
  assert.equal(sanitizeObservedTitle(separated), separated);
  for(const raw of ['e\u200B\u0301','  Sesión\u202e ficticia\u0085  de\tprueba  ','x'.repeat(OBSERVED_TITLE_MAX_LENGTH + 50),'<img src=x onerror=alert(1)>']){
    const once = sanitizeObservedTitle(raw);
    assert.ok(once);
    assert.equal(sanitizeObservedTitle(once), once);
  }
  assert.equal(sanitizeObservedTitle('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>');
  assert.equal(sanitizeObservedTitle('\u0000\u202e \n'), undefined);
  assert.equal(sanitizeObservedTitle(42), undefined);
  const truncated = sanitizeObservedTitle('x'.repeat(OBSERVED_TITLE_MAX_LENGTH + 50))!;
  assert.equal(Array.from(truncated).length, OBSERVED_TITLE_MAX_LENGTH);
  assert.ok(truncated.endsWith('…'));

  const f = fixture();try{
    f.put(snapshot(1,[{...session,observedTitle:'Sesión de prueba ficticia'}]));
    assert.equal(f.registry.snapshot().sessions[0].observedTitle,'Sesión de prueba ficticia');
    for(const invalid of [{observedTitle:'Sesión\u202e falsa'},{observedTitle:'x'.repeat(OBSERVED_TITLE_MAX_LENGTH + 1)},{observedTitle:'e\u0301'},{observedTitle:''},{observedTitle:42}]){
      f.put(snapshot(2,[{...session,...invalid}]));assert.equal(f.registry.snapshot().status,'unavailable');
    }
    f.put(snapshot(1,[{...session,observedTitle:'Sesión de prueba ficticia'}]));
    assert.equal(f.registry.snapshot().status,'ok');
    f.advance(1000);
    const t = new Date(Date.parse(at) + 1000).toISOString();
    const update = (extra:Record<string,unknown>) => ({...session,...extra,revision:2,heartbeatAt:t,lastActivityAt:t,
      events:[...session.events,{revision:2,at:t,state:'active',kind:'heartbeat',referenceId:null}]});
    f.put(snapshot(2,[update({observedTitle:'Título ficticio actualizado'})],'delta',t));
    let result = f.registry.snapshot();
    assert.equal(result.status,'ok');assert.equal(result.sessions[0].observedTitle,'Título ficticio actualizado');
    assert.equal(result.sessions[0].binding,null);
    f.put(snapshot(2,[update({observedTitle:'Título ficticio distinto'})],'delta',t));
    assert.equal(f.registry.snapshot().status,'unavailable');
    f.put(snapshot(2,[update({observedTitle:'Título ficticio actualizado'})],'delta',t));
    f.advance(2000);
    const t2 = new Date(Date.parse(at) + 2000).toISOString();
    f.put(snapshot(3,[{...session,revision:3,heartbeatAt:t2,lastActivityAt:t2,
      events:[...session.events,{revision:2,at:t,state:'active',kind:'heartbeat',referenceId:null},
        {revision:3,at:t2,state:'active',kind:'heartbeat',referenceId:null}]}],'delta',t2));
    result = f.registry.snapshot();
    assert.equal(result.status,'ok');assert.equal(result.sessions[0].observedTitle,undefined);
    assert.equal(result.sessions[0].binding,null);
  }finally{f.clean();}
});

test('observed title truncation with combining marks near and after the cut stays NFC and idempotent',()=>{
  const cases = [
    `A${'q\u0301'.repeat(100)}`,
    `${'x'.repeat(158)}e\u0301${'z'.repeat(20)}`,
  ];
  for(const raw of cases){
    assert.ok(Array.from(raw).length > OBSERVED_TITLE_MAX_LENGTH);
    const output = sanitizeObservedTitle(raw);
    assert.ok(output);
    assert.equal(output.normalize('NFC'), output);
    assert.ok(Array.from(output).length <= OBSERVED_TITLE_MAX_LENGTH);
    assert.equal(sanitizeObservedTitle(output), output);
  }
  assert.equal(sanitizeObservedTitle(cases[1]!), `${'x'.repeat(158)}é…`);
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
test('active snapshot coverage counts linked parent rows separately from selected sessions',()=>{
  const root=mkdtempSync(join(tmpdir(),'di-agents-parent-coverage-'));
  const live={instanceId:'INSTANCE-PARENT-COVERAGE',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const path=join(root,live.instanceId+'.json');
  const put=(value:unknown)=>{const temp=join(root,'tmp.json');writeFileSync(temp,JSON.stringify(value),{mode:0o600});renameSync(temp,path);};
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[live]}),{mode:0o600});
    const row=(sessionId:string,agentId:string,state:'active'|'idle'='active')=>({...session,sessionId,agentId,state,
      events:[{revision:1,at,state,kind:'state-changed',referenceId:null}]});
    const active=row('SESSION-ACTIVE','AGENT-ACTIVE'),parent=row('SESSION-PARENT','AGENT-PARENT','idle'),retained=row('SESSION-RETAINED','AGENT-RETAINED');
    const snapshot={schemaVersion:1,instanceId:live.instanceId,adapter:live.adapter,version:live.version,
      sequence:1,observedAt:at,kind:'snapshot',discovery:'active',sessions:[active,parent,retained],
      coverage:{selected:2,unavailable:1,omittedSessionIds:['SESSION-RETAINED']},
      parentCoverage:{candidates:1,observed:1,unavailable:0,omitted:0}};
    put(snapshot);
    const registry=new AgentRegistry(root,()=>new Date(at));
    const result=registry.snapshot();
    assert.equal(result.status,'partial');
    assert.deepEqual(result.sources[0].coverage,{selected:2,unavailable:1});
    assert.deepEqual(result.sources[0].parentCoverage,{candidates:1,observed:1,unavailable:0,omitted:0});
    assert.equal(result.sessions.find(s=>s.sessionId==='SESSION-ACTIVE')?.effectiveState,'active');
    assert.equal(result.sessions.find(s=>s.sessionId==='SESSION-PARENT')?.effectiveState,'idle');
    assert.equal(result.sessions.find(s=>s.sessionId==='SESSION-RETAINED')?.effectiveState,'stale');
    assert.deepEqual(new AgentRegistry(root,()=>new Date(at)).snapshot(),result);
    // Without the separate parent count the same three rows cannot satisfy
    // coverage for two selected active sessions; inflated counts fail too.
    put({...snapshot,parentCoverage:undefined});
    assert.equal(new AgentRegistry(root,()=>new Date(at)).snapshot().status,'unavailable');
    put({...snapshot,parentCoverage:{candidates:2,observed:2,unavailable:0,omitted:0}});
    assert.equal(new AgentRegistry(root,()=>new Date(at)).snapshot().status,'unavailable');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('declared source version stays bound while observedVersion is recorded and foreign adapters require exact version',()=>{
  const root=mkdtempSync(join(tmpdir(),'di-agents-version-'));
  const opencode={instanceId:'INSTANCE-OC-MIGRATE',adapter:'opencode',version:'2.6.7',mode:'external'};
  const foreign={instanceId:'INSTANCE-FOREIGN-VERSION',adapter:'fixture',version:'1',mode:'fixture'};
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[opencode,foreign]}),{mode:0o600});
    writeFileSync(join(root,opencode.instanceId+'.json'),JSON.stringify({
      schemaVersion:1,instanceId:opencode.instanceId,adapter:opencode.adapter,version:'2.6.7',observedVersion:'2.7.0',
      sequence:1,observedAt:at,kind:'snapshot',sessions:[session]
    }),{mode:0o600});
    writeFileSync(join(root,foreign.instanceId+'.json'),JSON.stringify({
      schemaVersion:1,instanceId:foreign.instanceId,adapter:foreign.adapter,version:'2',
      sequence:1,observedAt:at,kind:'snapshot',sessions:[session]
    }),{mode:0o600});
    const result=new AgentRegistry(root,()=>new Date(at)).snapshot();
    assert.equal(result.status,'partial');
    assert.equal(result.sessions.length,1);
    assert.equal(result.sessions[0].instanceId,opencode.instanceId);
    assert.equal(result.sessions[0].adapterVersion,'2.6.7');
    assert.equal(result.sessions[0].observedVersion,undefined);
    assert.equal(result.sources.find(s=>s.instanceId===opencode.instanceId)?.version,'2.6.7');
    assert.equal(result.sources.find(s=>s.instanceId===opencode.instanceId)?.observedVersion,'2.7.0');
    assert.equal(result.sources.find(s=>s.instanceId===foreign.instanceId)?.status,'unknown');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('HTTP agent registry is guarded and no-store, with no mutation route',async()=>{
  const f=fixture();const t=new Date().toISOString();f.put(snapshot(1,[{...session,observedTitle:'Título ficticio local',startedAt:t,heartbeatAt:t,lastActivityAt:t,events:[{...session.events[0],at:t}]}],'snapshot',t));
  const app=await NestFactory.create(AppModule.register({pool:null,env:{DI_AGENT_REGISTRY_DIR:f.root,RADAR_SOURCES:'none'}}),{logger:false,bodyParser:false});
  try{
    await app.listen(0,'127.0.0.1');
    const base=await app.getUrl();
    const ok=await fetch(base+'/api/agents');assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store');
    const body=await ok.json();assert.equal(body.readOnly,true);assert.equal(body.sessions.length,1);
    assert.equal(body.sessions[0].observedRole,'persistente-coder');
    assert.equal(body.sessions[0].observedTitle,'Título ficticio local');
    assert.equal((await fetch(base+'/api/agents',{headers:{Origin:'https://example.invalid'}})).status,403);
    assert.notEqual((await fetch(base+'/api/agents',{method:'POST'})).status,200);
    assert.equal(JSON.stringify(body).includes(f.root),false);
    const prior=body.sessions[0];
    const retained={...session,observedTitle:'Título ficticio local',startedAt:t,heartbeatAt:t,lastActivityAt:t,events:[{...session.events[0],at:t}]};
    const fresh={...retained,sessionId:'SESSION-SECOND',agentId:'AGENT-SECOND'};
    f.put({...snapshot(2,[retained,fresh],'snapshot',t),coverage:{selected:2,unavailable:1,omittedSessionIds:[session.sessionId]}});
    const partial=await (await fetch(base+'/api/agents')).json();
    assert.equal(partial.status,'partial');assert.deepEqual(partial.sources[0].coverage,{selected:2,unavailable:1});
    assert.equal(partial.sessions[0].effectiveState,'stale');assert.equal(partial.sessions[0].heartbeatAt,prior.heartbeatAt);
    assert.deepEqual(partial.interruptible,[]);
    const health=await (await fetch(base+'/api/agents/health')).json();
    assert.equal(health.registry.status,'partial');assert.equal(health.registry.fixture.byState.active,1);
    assert.equal(health.registry.fixture.byState.stale,1);
  }finally{await app.close();f.clean();}
});

test('single-user local without HTTPS origin keeps observed titles on authenticated loopback',async()=>{
  const f=fixture();const exampleCredential=createHash('sha256').update('synthetic local title test').digest('hex');
  const auth='Basic '+Buffer.from('operator:'+exampleCredential).toString('base64');
  const t=new Date().toISOString();
  f.put(snapshot(1,[{...session,observedTitle:'Título ficticio local autenticado',startedAt:t,heartbeatAt:t,lastActivityAt:t,
    events:[{...session.events[0],at:t}]}],'snapshot',t));
  const app=await NestFactory.create(AppModule.register({pool:null,env:{DI_AUTH_MODE:'single-user',DI_AUTH_PASSWORD:exampleCredential,
    DI_AGENT_REGISTRY_DIR:f.root,RADAR_SOURCES:'none'}}),{logger:false,bodyParser:false});
  try{
    await app.listen(0,'127.0.0.1');const url=await app.getUrl()+'/api/agents';
    assert.equal((await fetch(url)).status,401);
    const response=await fetch(url,{headers:{Authorization:auth}});assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.sessions[0].observedTitle,'Título ficticio local autenticado');
  }finally{await app.close();f.clean();}
});

test('remote HTTPS deployment omits observed titles and workspace from the authenticated agent feed',async()=>{
  const f=fixture();const exampleCredential=createHash('sha256').update('synthetic remote title test').digest('hex');
  const auth='Basic '+Buffer.from('operator:'+exampleCredential).toString('base64');
  const t=new Date().toISOString();
  f.put(snapshot(1,[{...session,observedTitle:'Título ficticio remoto',startedAt:t,heartbeatAt:t,lastActivityAt:t,
    observedWorkspace:{folder:'workspace-fixture',name:'remote-fixture',version:'8.9.10'},
    events:[{...session.events[0],at:t}]}],'snapshot',t));
  const app=await NestFactory.create(AppModule.register({pool:null,env:{DI_AUTH_MODE:'single-user',DI_AUTH_PASSWORD:exampleCredential,
    DI_HTTPS_ORIGIN:'https://di.example.invalid',DI_AGENT_REGISTRY_DIR:f.root,RADAR_SOURCES:'none'}}),{logger:false,bodyParser:false});
  try{
    await app.listen(0,'127.0.0.1');const url=await app.getUrl()+'/api/agents';
    assert.equal((await fetch(url)).status,401);
    const response=await fetch(url,{headers:{Authorization:auth}});assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.sessions[0].observedRole,'persistente-coder');
    assert.equal(Object.hasOwn(body.sessions[0],'observedTitle'),false);
    assert.equal(Object.hasOwn(body.sessions[0],'observedWorkspace'),false);
    assert.equal(JSON.stringify(body).includes('Título ficticio remoto'),false);
  }finally{await app.close();f.clean();}
});

test('partial snapshot coverage retains stale historical evidence across restart and requires fresh recovery',()=>{
  const f=fixture();try{
    const second={...session,sessionId:'SESSION-SECOND',agentId:'AGENT-SECOND'};
    f.put(snapshot(1,[session,second]));assert.equal(f.registry.snapshot().status,'ok');
    f.advance(1000);
    const t=new Date(Date.parse(at)+1000).toISOString();
    const update=(s:typeof session)=>({...s,revision:2,heartbeatAt:t,events:[...s.events,{revision:2,at:t,state:'active',kind:'heartbeat',referenceId:null}]});
    const secondFresh=update(second);
    const valid={...snapshot(2,[session,secondFresh],'snapshot',t),coverage:{selected:2,unavailable:1,omittedSessionIds:[session.sessionId]}};
    f.put(valid);
    let r=f.registry.snapshot();assert.equal(r.status,'partial');assert.equal(r.sources[0].status,'observed');
    assert.equal(r.sessions[0].effectiveState,'stale');assert.equal(r.sessions[0].heartbeatAt,at);assert.equal(r.sessions[1].effectiveState,'active');
    const restarted=new AgentRegistry(f.root,()=>new Date(t));
    assert.deepEqual(restarted.snapshot(),r);
    // Reject malformed coverage and changed content at the omitted revision.
    for(const invalid of [
      {...valid,sequence:3,coverage:{...valid.coverage,omittedSessionIds:['SESSION-OTHER']}},
      {...valid,sequence:3,coverage:{...valid.coverage,omittedSessionIds:[session.sessionId,session.sessionId]}},
      {...valid,sequence:3,coverage:{...valid.coverage,selected:1}},
      {...valid,sequence:3,kind:'delta'},
      {...valid,sequence:3,sessions:[{...session,model:'fake-model'},secondFresh]},
      snapshot(3,[session,secondFresh],'snapshot',t),
      snapshot(3,[],'delta',t)
    ]){
      f.put(invalid);assert.equal(f.registry.snapshot().status,'unavailable');
    }
    // A missed earlier successful observation may be retained by a newer
    // producer snapshot, but it never becomes a current/active reading.
    const allUnavailable={...snapshot(3,[update(session),secondFresh],'snapshot',t),
      coverage:{selected:2,unavailable:2,omittedSessionIds:[session.sessionId,second.sessionId]}};
    f.put(allUnavailable);
    r=f.registry.snapshot();assert.equal(r.status,'unavailable');
    assert.deepEqual(r.sessions.map(s=>s.effectiveState),['unknown','unknown']);
    assert.equal(r.sessions[0].revision,2);
    assert.equal(new AgentRegistry(f.root,()=>new Date(t)).snapshot().status,'unavailable');
    f.advance(2000);const now=new Date(Date.parse(at)+2000).toISOString();
    const recover=(s:typeof secondFresh)=>({...s,revision:3,heartbeatAt:now,events:[...s.events,{revision:3,at:now,state:'active',kind:'heartbeat',referenceId:null}]});
    f.put(snapshot(4,[recover(update(session)),recover(secondFresh)],'snapshot',now));
    r=f.registry.snapshot();assert.equal(r.status,'ok');assert.deepEqual(r.sessions.map(s=>s.revision),[3,3]);
  }finally{f.clean();}
});

test('guarded registry accepts bounded actor-stream cache evidence; rejects missing binding, invalid coverage, extra fields and future evidence',async()=>{
  const f=fixture();try{
    const t=new Date().toISOString();
    const m=(n:number)=>({knownSubtotal:n,observedValue:n,knownObservations:1,missingObservations:0});
    const aggregate={observations:1,tokens:{uncachedInput:m(100),cacheRead:m(20),cacheWrite:m(5),outputIncludingReasoning:m(40),reasoningIncludedInOutput:m(10)}};
    const cacheBreakdown={kind:'actor-bound-usage-v1',asOf:t,aggregate,models:[{model:'fixture/model',usage:aggregate}],omittedModels:0};
    const absent={knownSubtotal:null,knownObservations:0,missingObservations:1};
    const usage={id:'native',tokens:{knownSubtotal:165,knownObservations:1,missingObservations:0},estimatedCostUsd:absent,listPriceUsd:absent,balanceChargeUsd:absent,allowanceConsumptionUsd:absent,cacheBreakdown};
    const bound={...session,binding:{projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,roleId:'ROLE-DEMO'},
      startedAt:t,heartbeatAt:t,lastActivityAt:t,events:[{...session.events[0],at:t}],usage:[usage]};
    f.advance(Date.parse(t)-Date.parse(at));f.put(snapshot(1,[bound],'snapshot',t));
    const app=await NestFactory.create(AppModule.register({pool:null,env:{DI_AGENT_REGISTRY_DIR:f.root,RADAR_SOURCES:'none'}}),{logger:false,bodyParser:false});
    try{
      await app.listen(0,'127.0.0.1');const url=await app.getUrl()+'/api/agents';
      const response=await fetch(url);assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
      const body=await response.json();assert.deepEqual(body.sessions[0].usage[0].cacheBreakdown,cacheBreakdown);
      assert.equal(JSON.stringify(body).includes(f.root),false);
      assert.equal((await fetch(url,{headers:{Origin:'https://example.invalid'}})).status,403);
    }finally{await app.close();}
    const bad=(cache:unknown)=>({...bound,usage:[{...usage,cacheBreakdown:cache}]});
    for(const invalid of [
      {...bound,binding:null},
      bad({...cacheBreakdown,asOf:new Date(Date.parse(t)+1).toISOString()}),
      bad({...cacheBreakdown,aggregate:{...aggregate,observations:2}}),
      bad({...cacheBreakdown,models:[...cacheBreakdown.models,...cacheBreakdown.models]}),
      bad({...cacheBreakdown,models:Array.from({length:5},(_,i)=>({model:'fixture/model'+i,usage:aggregate}))}),
      bad({...cacheBreakdown,privatePrompt:'synthetic private data'}),
      bad({...cacheBreakdown,aggregate:{...aggregate,tokens:{...aggregate.tokens,cacheRead:{...m(20),observedValue:21}}}}),
    ]){
      f.put(snapshot(2,[invalid],'snapshot',t));assert.equal(f.registry.snapshot().status,'unavailable');
    }
  }finally{f.clean();}
});

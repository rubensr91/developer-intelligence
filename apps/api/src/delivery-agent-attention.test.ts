import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { ATTENTION_MAX_ALERTS, ATTENTION_MAX_RESOLUTIONS, projectAgentAttention } from './delivery/agent-attention';
import { AgentRegistry } from './delivery/agent-registry';

const base = Date.parse('2026-01-01T12:00:00.000Z');
const at = (offset=0) => new Date(base+offset).toISOString();
const source = {instanceId:'INSTANCE-DEMO',mode:'external',status:'observed',observedAt:at(),adapter:'opencode',version:'1.0.0'};
const linked = {projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',roleId:'ROLE-DEMO',attempt:1};
const question = {id:'QUESTION-DEMO',revision:1,kind:'ordinary',createdAt:at(),expiresAt:at(60_000),state:'pending',
  prompt:'Example private context /tmp/demo/project',options:[{id:'OPTION-DEMO',label:'Example private label'}],allowText:false};
const session = {instanceId:source.instanceId,sessionId:'SESSION-DEMO',agentId:'AGENT-DEMO',mode:source.mode,revision:1,
  state:'waiting-for-human',effectiveState:'waiting-for-human',startedAt:at(),heartbeatAt:at(),lastActivityAt:at(),readOnly:true,
  binding:linked,questions:[question],events:[{revision:1,at:at(),state:'waiting-for-human',kind:'registered',referenceId:null}],
  adapter:'opencode',adapterVersion:'1.0.0',model:null,usage:null,declaredCapabilities:['observe','questions'],probedCapabilities:['observe']};
const feed = (sessions:unknown[]=[session],sources:unknown[]=[source],checkedAt=at(),status='ok')=>
  ({schemaVersion:1,readOnly:true,checkedAt,status,sources,sessions});
const next = (q:typeof question=question,state='waiting-for-human',time=1000)=>({...session,revision:2,state,effectiveState:state,
  heartbeatAt:at(time),lastActivityAt:at(time),questions:[q],events:[...session.events,{revision:2,at:at(time),state,kind:'heartbeat',referenceId:null}]});
const sourceAt = (time:number)=>({...source,observedAt:at(time)});
const one = (input:unknown) => {
  const projected = projectAgentAttention(input);
  assert.equal(projected.status,'projected');
  assert.equal(projected.alerts.length,1);
  return projected.alerts[0];
};

test('attention question identity survives heartbeats, expiry boundary, explicit resolution and reopening',()=>{
  const initial = one(feed());
  assert.equal(initial.kind,'question');
  assert.equal(initial.state,'pending');
  const repeated = one(feed([next()],[sourceAt(1000)],at(1000)));
  assert.equal(repeated.id,initial.id);
  assert.equal(repeated.revision,1); // Question revision, not heartbeat revision.
  assert.equal(one(feed([next(question,'waiting-for-human',60_000)],[sourceAt(60_000)],at(60_000))).state,'expired');
  const expired = one(feed([next(question,'waiting-for-human',60_000)],[sourceAt(60_000)],at(60_000)));
  assert.equal(expired.id,initial.id);
  assert.equal(expired.priority,'high');
  const resolved = projectAgentAttention(feed([next({...question,revision:2,state:'answered'},'idle')],[sourceAt(1000)],at(1000)));
  assert.equal(resolved.alerts.length,0);
  assert.deepEqual(resolved.resolutions,[{id:initial.id,mode:'external',instanceId:source.instanceId,sessionId:session.sessionId,
    questionId:question.id,state:'answered',revision:2}]);
  const reopened = one(feed([next({...question,revision:3},'waiting-for-human')],[sourceAt(1000)],at(1000)));
  assert.equal(reopened.id,initial.id);
  assert.equal(reopened.revision,3);
  const unknown = one(feed([next({...question,state:'unknown'},'waiting-for-human')],[sourceAt(1000)],at(1000)));
  assert.equal(unknown.id,initial.id);
  assert.equal(unknown.state,'unknown');
});

test('wait without observed question has no invented expiry; explicit pending question suppresses duplicate wait',()=>{
  const wait = one(feed([{...session,questions:[]}]));
  assert.equal(wait.kind,'human-wait');
  assert.equal(wait.expiresAt,null);
  assert.equal(one(feed([{...next(),questions:[]}],[sourceAt(1000)],at(1000))).id,wait.id);
  const noWait = projectAgentAttention(feed([{...next(question,'idle'),questions:[]}],[sourceAt(1000)],at(1000)));
  assert.deepEqual(noWait.alerts,[]);
  assert.deepEqual(noWait.resolutions,[]); // Absence is not a recorded resolution.
  assert.equal(one(feed()).kind,'question');
});

test('source and selected-session observation gaps are distinct, stable and never inferred failure or resolution',()=>{
  const staleSource = {...source,status:'stale'};
  const stale = one(feed([{...session,effectiveState:'stale'}],[staleSource],at(200_000),'unavailable'));
  assert.equal(stale.kind,'source-gap');
  assert.equal(stale.state,'stale');
  const unknown = projectAgentAttention(feed([{...session,effectiveState:'unknown',questions:[{...question,state:'answered'}]}],
    [{...source,status:'unknown'}],at(200_000),'unavailable'));
  assert.equal(unknown.alerts.length,1);
  assert.equal(unknown.alerts[0].id,stale.id);
  assert.equal(unknown.alerts[0].state,'unknown');
  assert.deepEqual(unknown.resolutions,[]);
  const missing = one(feed([{...session,effectiveState:'stale'}],[sourceAt(200_000)],at(200_000),'partial'));
  assert.equal(missing.kind,'session-gap');
  assert.notEqual(missing.id,stale.id);
  assert.equal(one(feed([{...session,effectiveState:'unknown'}],[sourceAt(200_000)],at(200_000),'partial')).id,missing.id);
  assert.equal(one(feed()).kind,'question');
  const noEvidence = one(feed([],[{...source,status:'unknown',observedAt:null}],at(1000),'unavailable'));
  assert.equal(noEvidence.evidence,'unavailable');
  assert.equal(noEvidence.evidenceAt,null);
  assert.equal(noEvidence.id,stale.id);
});

test('only matching terminal event proves reported failure, kept historical after loss of source',()=>{
  const failed = {...next(question,'failed'),questions:[]};
  const result = one(feed([failed],[sourceAt(1000)],at(1000)));
  assert.equal(result.kind,'terminal-failure');
  assert.equal(result.state,'reported-failure');
  assert.equal(result.evidence,'last-reported');
  const lost = projectAgentAttention(feed([failed],[{...sourceAt(1000),status:'unknown'}],at(200_000),'unavailable'));
  assert.equal(lost.alerts.length,2);
  assert.equal(lost.alerts.find(row=>row.kind==='terminal-failure')?.id,result.id);
  assert.equal(lost.alerts.some(row=>row.kind==='source-gap'),true);
  for(const falseFailure of [{...failed,events:session.events},{...session,effectiveState:'failed'},{...failed,effectiveState:'idle'}]) {
    const unavailable = projectAgentAttention(feed([falseFailure],[sourceAt(1000)],at(1000)));
    assert.equal(unavailable.status,'unavailable');
    assert.deepEqual(unavailable.alerts,[]);
  }
  assert.deepEqual(projectAgentAttention(feed([{...next(question,'stopped'),questions:[]}],[sourceAt(1000)],at(1000))).alerts,[]);
  assert.deepEqual(projectAgentAttention(feed([next(question,'stopped')],[sourceAt(1000)],at(1000))).alerts,[]);
  const terminalResolved = projectAgentAttention(feed([next({...question,state:'denied'},'stopped')],[sourceAt(1000)],at(1000)));
  assert.equal(terminalResolved.resolutions[0].state,'denied');
});

test('bounded deterministic priority and coverage preserve real vs fixture and stable keys',()=>{
  const extra = {...source,instanceId:'INSTANCE-OTHER'};
  const mock = {...source,instanceId:'INSTANCE-FIXTURE',mode:'fixture'};
  const rows = Array.from({length:64},(_,i)=>({...session,sessionId:`SESSION-${i}`,questions:[{...question,id:`QUESTION-${i}`}]}));
  const high = {...session,instanceId:extra.instanceId,sessionId:'SESSION-HIGH',questions:[{...question,kind:'permission'}]};
  const simulated = {...high,instanceId:mock.instanceId,mode:'fixture'};
  const data = feed([...rows,high,simulated],[mock,extra,source]);
  const projected = projectAgentAttention(data);
  assert.equal(projected.alerts.length,ATTENTION_MAX_ALERTS);
  assert.equal(projected.alerts[0].sessionId,high.sessionId);
  assert.equal(projected.alerts.every(row=>row.mode==='external'),true);
  assert.deepEqual(projected.coverage.alerts,{external:{total:65,visible:64,omitted:1},fixture:{total:1,visible:0,omitted:1}});
  assert.deepEqual(projectAgentAttention(feed([...rows,high,simulated].reverse(),[source,extra,mock])).alerts,projected.alerts);
  assert.equal(new Set(projected.alerts.map(row=>row.id)).size,ATTENTION_MAX_ALERTS);
  const smaller = projectAgentAttention(feed([high,simulated],[extra,mock]));
  assert.deepEqual(smaller.alerts.map(row=>row.mode),['external','fixture']);
  assert.notEqual(smaller.alerts[0].id,smaller.alerts[1].id);
  const answered = [...rows,high,simulated].map(row=>({...row,questions:row.questions.map(q=>({...q,state:'denied'}))}));
  const resolved = projectAgentAttention(feed(answered,[mock,extra,source]));
  assert.equal(resolved.resolutions.length,ATTENTION_MAX_RESOLUTIONS);
  assert.deepEqual(resolved.coverage.resolutions,{external:{total:65,visible:64,omitted:1},fixture:{total:1,visible:0,omitted:1}});
});

test('invalid and oversized registry metadata fails closed without leaking validation details',()=>{
  for(const data of [feed([session,session]),feed([session],[source,source]),feed([{...session,mode:'fixture'}]),
    feed([{...session,revision:0}]),feed([{...session,heartbeatAt:at(1)}]),feed([{...session,questions:[question,question]}]),
    feed([{...session,questions:[{...question,expiresAt:at()}]}]),feed([{...session,binding:null}]),
    feed([session],[{...source,observedAt:null}]),feed([session],[{...source,status:'unknown'}]),
    feed(Array.from({length:65},(_,i)=>({...session,sessionId:`SESSION-${i}`}))),
    feed(Array.from({length:1025},()=>session)),feed([],Array.from({length:17},()=>source)),
    feed([{...session,questions:Array.from({length:9},()=>question)}]),{...feed(),readOnly:false},
    {...feed(),status:'not-configured'}]) {
    const projected = projectAgentAttention(data);
    assert.equal(projected.status,'unavailable');
    assert.equal(projected.checkedAt,null);
    assert.deepEqual(projected.alerts,[]);
    assert.deepEqual(projected.resolutions,[]);
    assert.equal(projected.executionAuthorized,false);
  }
  const clean = projectAgentAttention(feed([],[],at(),'not-configured'));
  assert.equal(clean.registryStatus,'not-configured');
  assert.equal(clean.status,'projected');
  assert.deepEqual(clean.alerts,[]);
});

test('actual private registry fixture produces sanitized metadata and observes expiry/recovery without controls',()=>{
  const root = mkdtempSync(join(tmpdir(),'di-attention-'));
  try {
    const registration = {instanceId:source.instanceId,adapter:'opencode',version:'1.0.0',mode:'external'};
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[registration]}),{mode:0o600});
    const path = join(root,source.instanceId+'.json');
    const put = (sequence:number,row:typeof session,when:string)=>{
      const {instanceId,mode,effectiveState,readOnly,adapter,adapterVersion,...observed} = row;
      assert.equal(instanceId,registration.instanceId); assert.equal(mode,registration.mode);
      assert.equal(adapter,registration.adapter);assert.equal(adapterVersion,registration.version);
      assert.equal(effectiveState,row.state);assert.equal(readOnly,true);
      const tmp = join(root,'tmp.json');
      writeFileSync(tmp,JSON.stringify({schemaVersion:1,...registration,mode:undefined,sequence,observedAt:when,kind:'snapshot',sessions:[observed]}),{mode:0o600});
      renameSync(tmp,path);
    };
    let now = new Date(at());
    const registry = new AgentRegistry(root,()=>now);
    put(1,session,at());
    const snapshot = registry.snapshot();
    assert.equal(snapshot.status,'ok');
    const initial = one(snapshot);
    const projection = projectAgentAttention(snapshot);
    assert.equal(projection.readOnly,true);
    assert.equal(projection.executionAuthorized,false);
    assert.doesNotMatch(JSON.stringify(projection),/Example private|\/tmp\/|prompt|options|capabilities|canRespond|interruptible/);
    now = new Date(at(60_000));
    assert.equal(one(registry.snapshot()).id,initial.id);
    assert.equal(one(registry.snapshot()).state,'expired');
    now = new Date(at(130_000));
    assert.equal(one(registry.snapshot()).kind,'source-gap');
    rmSync(path);
    assert.equal(one(registry.snapshot()).state,'unknown');
    put(2,next({...question,revision:2,state:'answered'},'idle',130_000),at(130_000));
    const recovered = projectAgentAttention(registry.snapshot());
    assert.deepEqual(recovered.alerts,[]);
    assert.equal(recovered.resolutions[0].id,initial.id);
  } finally { rmSync(root,{recursive:true,force:true}); }
});


test('guarded agent feed projects attention from its exact private registry snapshot, no new control route or content',async()=>{
  const root=mkdtempSync(join(tmpdir(),'di-attention-http-'));
  const now=Date.now(), observedAt=new Date(now-1000).toISOString(), createdAt=new Date(now-3000).toISOString();
  const registration={instanceId:'INSTANCE-HTTP',adapter:'opencode',version:'2.6.6',mode:'external'};
  const demo={instanceId:'INSTANCE-FIXTURE',adapter:'fixture',version:'1',mode:'fixture'};
  const row=(id:string)=>({sessionId:`SESSION-${id}`,agentId:`AGENT-${id}`,binding:linked,model:null,startedAt:createdAt,
    heartbeatAt:observedAt,lastActivityAt:createdAt,state:'waiting-for-human',revision:1,usage:null,
    declaredCapabilities:['observe','questions'],probedCapabilities:['observe'],
    questions:[{...question,id:`QUESTION-${id}`,createdAt,expiresAt:new Date(now+60_000).toISOString()}],
    events:[{revision:1,at:observedAt,state:'waiting-for-human',kind:'registered',referenceId:null}]});
  writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[registration,demo]}),{mode:0o600});
  for(const [reg,id] of [[registration,'REAL'],[demo,'FIXTURE']] as const){
    writeFileSync(join(root,`${reg.instanceId}.json`),JSON.stringify({schemaVersion:1,instanceId:reg.instanceId,adapter:reg.adapter,
      version:reg.version,sequence:1,observedAt,kind:'snapshot',sessions:[row(id)]}),{mode:0o600});
  }
  const app=await NestFactory.create(AppModule.register({pool:null,env:{DI_AGENT_REGISTRY_DIR:root,RADAR_SOURCES:'none'}}),{logger:false,bodyParser:false});
  try{
    await app.listen(0,'127.0.0.1');const url=await app.getUrl();
    const response=await fetch(url+'/api/agents');assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    const body=await response.json();assert.equal(body.status,'ok');assert.equal(body.sessions.length,2);
    assert.deepEqual(body.attention,projectAgentAttention(body));assert.equal(body.attention.checkedAt,body.checkedAt);
    assert.deepEqual(body.attention.alerts.map((r:{mode:string})=>r.mode),['external','fixture']);
    assert.equal(body.attention.executionAuthorized,false);assert.equal(body.attention.readOnly,true);
    assert.doesNotMatch(JSON.stringify(body.attention),/Example private|\/tmp\/|prompt|options|canRespond|interruptible/);
    assert.equal((await fetch(url+'/api/agents',{headers:{Origin:'https://example.invalid'}})).status,403);
    assert.notEqual((await fetch(url+'/api/agents',{method:'POST'})).status,200);
    rmSync(join(root,registration.instanceId+'.json'));
    const lost=await fetch(url+'/api/agents').then(r=>r.json());
    assert.equal(lost.status,'partial');assert.deepEqual(lost.attention,projectAgentAttention(lost));
    assert.equal(lost.attention.alerts.find((r:{mode:string})=>r.mode==='external').kind,'source-gap');
    assert.equal(lost.attention.resolutions.length,0);
  }finally{await app.close();rmSync(root,{recursive:true,force:true});}
});

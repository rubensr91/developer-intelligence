import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { AGENT_SNAPSHOT_MAX_BYTES, AgentRegistry } from './delivery/agent-registry';
import { OpenCodeInterrupt, observeOpenCode } from './delivery/opencode-observer';
import { initializeOpenCodeInterruptJournal, OpenCodeInterruptJournal } from './delivery/opencode-interrupt-journal';

const source = {instanceId:'INSTANCE-OPENCODE', adapter:'opencode', version:'2.6.6', mode:'external'};
const first = 'ses_fixture1';
const second = 'ses_fixture2';
const binding = {projectId:'PROJECT-DEMO', taskId:'TASK-DEMO', runId:'RUN-DEMO', roleId:'ROLE-DEV', attempt:1};

test('real loopback HTTP publishes only selected agent observations and preserves them on failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'di-opencode-observer-'));
  const credential = randomUUID();
  const filename = join(root, `${source.instanceId}.json`);
  const requests: string[] = [];
  const start = Date.now() - 10_000;
  let running = true;
  let broken = false;
  let oversized = false;
  let version = source.version;
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`) {
      res.statusCode = 401;
      return res.end();
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/info') return res.end(JSON.stringify({version, paths:{home:'/private/example'}}));
    if (req.url === '/api/session/active') return res.end(JSON.stringify({data:running ? {[first]:{type:'running'}, ses_foreign:{type:'running'}} : {}}));
    if (req.url === '/api/shell') return res.end(JSON.stringify({data:[]}));
    if (req.url === `/api/session/${second}` && broken) {
      res.writeHead(302, {location:'/unexpected'});
      return res.end();
    }
    if (req.url === `/api/session/${second}` && oversized) return res.end(' '.repeat(256 * 1024 + 1));
    const id = req.url?.split('/').at(-1);
    if (id !== first && id !== second) {
      res.statusCode = 404;
      return res.end();
    }
    res.end(JSON.stringify({data:{id, title:'private prompt', agent:'build', time:{created:start, updated:start},
      ...(id === first ? {model:{providerID:'fixture', id:'model'}, cost:99, tokens:{input:120, output:20, reasoning:15, cache:{read:10,write:0}}} : {})}}));
  });
  try {
    writeFileSync(join(root, 'registry.json'), JSON.stringify({schemaVersion:1,sources:[source]}), {mode:0o600});
    writeFileSync(join(root, 'opencode-observer.json'), JSON.stringify({instanceId:source.instanceId,sessions:[
      {openCodeSessionId:first,agentId:'AGENT-DEV',binding},
      {openCodeSessionId:second,agentId:'AGENT-QA',binding:null}
    ]}), {mode:0o600});
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const registry = new AgentRegistry(root);
    assert.equal(await observeOpenCode(root, address.port, credential), 2);
    const snapshot = registry.snapshot();
    assert.equal(snapshot.status, 'ok');
    const [dev, qa] = snapshot.sessions;
    assert.deepEqual(dev.binding, binding);
    assert.equal(dev.agentId, 'AGENT-DEV');
    assert.equal(dev.model, 'fixture/model');
    assert.equal(dev.effectiveState, 'active');
    assert.equal(dev.usage?.[0].tokens.knownSubtotal, 140);
    assert.equal(dev.usage?.[0].balanceChargeUsd.knownSubtotal, null);
    assert.equal(dev.readOnly, true);
    assert.equal(qa.effectiveState, 'idle');
    assert.equal(qa.usage, null);
    assert.equal(qa.binding, null);
    assert.notEqual(dev.sessionId, qa.sessionId);
    assert.equal(statSync(filename).mode & 0o777, 0o600);
    const published = readFileSync(filename, 'utf8');
    assert.doesNotMatch(published, /private prompt|ses_fixture|ses_foreign/);
    assert.equal(published.includes(credential), false);
    assert.deepEqual(new Set(requests), new Set(['GET /api/info','GET /api/session/active','GET /api/shell',`GET /api/session/${first}`,`GET /api/session/${second}`]));

    running = false;
    await observeOpenCode(root, address.port, credential);
    const updated = registry.snapshot();
    assert.equal(updated.sessions[0].effectiveState, 'idle');
    assert.equal(updated.sessions[0].events.at(-1)?.kind, 'state-changed');
    const previous = readFileSync(filename, 'utf8');

    broken = true;
    await assert.rejects(observeOpenCode(root, address.port, credential));
    assert.equal(readFileSync(filename, 'utf8'), previous);
    assert.equal(requests.includes('GET /unexpected'), false);

    requests.length = 0;
    version = '2.7.0';
    await assert.rejects(observeOpenCode(root, address.port, credential));
    assert.deepEqual(requests, ['GET /api/info']);
    assert.equal(readFileSync(filename, 'utf8'), previous);
    await assert.rejects(observeOpenCode(root, address.port, 'invalid'));
    assert.equal(readFileSync(filename, 'utf8'), previous);
    version = source.version;
    broken = false;
    oversized = true;
    await assert.rejects(observeOpenCode(root, address.port, credential), /response too large/);
    assert.equal(readFileSync(filename, 'utf8'), previous);

    requests.length = 0;
    mkdirSync(join(root, `${source.instanceId}.lock`), {mode:0o700});
    await assert.rejects(observeOpenCode(root, address.port, credential), {code:'EEXIST'});
    assert.deepEqual(requests, []);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, {recursive:true,force:true});
  }
});

test('auto discovery observes all active turns and running shells with opaque IDs and live-only retention', async () => {
  const root = mkdtempSync(join(tmpdir(), 'di-opencode-auto-'));
  const credential = randomUUID();
  const sourceAuto = {instanceId:'INSTANCE-AUTO', adapter:'opencode', version:'2.6.7', mode:'external', retention:'live'};
  const filename = join(root, `${sourceAuto.instanceId}.json`);
  const a='ses_auto1', b='ses_auto2', c='ses_auto3';
  const started=Date.now()-10_000;
  let active:{[key:string]:{type:string}}={[a]:{type:'running'},[b]:{type:'running'}};
  let shellRunning=true;
  const requests:string[]=[];
  const server=createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:sourceAuto.version,pid:process.pid}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:active}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:shellRunning?[
      {id:'sh_shell1',status:'running',metadata:{sessionID:c},time:{started},command:'private shell command'}
    ]:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(![a,b,c].includes(id)){res.statusCode=404;return res.end();}
    res.end(JSON.stringify({data:{id,title:'private auto title',agent:'private-agent',time:{created:started-1000,updated:started,busy:id===a?started:undefined},
      model:{providerID:'fixture',id:'model'},tokens:{input:12,output:3}}}));
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    initializeOpenCodeInterruptJournal(root);
    assert.equal(await observeOpenCode(root,address.port,credential),3);
    let snapshot=registry.snapshot();
    assert.equal(snapshot.status,'ok');
    assert.equal(snapshot.sessions.length,3);
    assert(snapshot.sessions.every(row=>row.binding===null&&row.readOnly===true));
    assert(snapshot.sessions.every(row=>/^SESSION-[A-F0-9]{40}$/.test(row.sessionId)&&/^AGENT-[A-F0-9]{40}$/.test(row.agentId)));
    assert(snapshot.sessions.every(row=>row.effectiveState==='active'));
    assert.deepEqual(new Set(snapshot.sessions.map(row=>row.agentId)).size,3);
    assert(snapshot.sessions.some(row=>row.executionRef&&row.executionStartedAt));
    assert.deepEqual(new OpenCodeInterrupt(root,address.port,credential).available(snapshot.sessions),[]);
    const published=readFileSync(filename,'utf8');
    for(const hidden of [a,b,c,'private auto title','private-agent','private shell command','sh_shell1'])assert(!published.includes(hidden),hidden);
    assert(!published.includes(credential));
    assert.deepEqual(new Set(requests),new Set(['GET /api/info','GET /api/session/active','GET /api/shell',`GET /api/session/${a}`,`GET /api/session/${b}`,`GET /api/session/${c}`]));

    active={[b]:{type:'running'}};shellRunning=false;
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    snapshot=registry.snapshot();
    assert.equal(snapshot.sessions.length,1);
    assert.equal(snapshot.sessions[0].revision,2);

    active={};
    assert.equal(await observeOpenCode(root,address.port,credential),0);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'ok');
    assert.deepEqual(snapshot.sessions,[]);

    active={[a]:{type:'invalid'}};
    await assert.rejects(observeOpenCode(root,address.port,credential));
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'unavailable');
    assert.deepEqual(snapshot.sessions,[]);
    assert.deepEqual(snapshot.sources[0].coverage,{selected:1,unavailable:1});
    assert.deepEqual(JSON.parse(readFileSync(filename,'utf8')).coverage,
      {selected:1,unavailable:1,omittedSessionIds:[]});
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('auto discovery enforces exact supported version, live retention, deterministic rows and active-session limit', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-auto-limits-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-AUTO-L',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const started=Date.now()-10_000;
  let activeIds:string[]=['ses_one'];
  let version='2.6.7';
  const server=createServer((req,res)=>{
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:Object.fromEntries(activeIds.map(id=>[id,{type:'running'}]))}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(!activeIds.includes(id)){res.statusCode=404;return res.end();}
    res.end(JSON.stringify({data:{id,title:'private',time:{created:started,updated:started}}}));
  });
  const write=(sessions?:unknown)=>writeFileSync(join(root,'opencode-observer.json'),JSON.stringify(sessions??{schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    write();
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const before=readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8');
    activeIds=Array.from({length:65},(_,i)=>`ses_${String(i).padStart(3,'0')}`);
    await assert.rejects(observeOpenCode(root,address.port,credential),(error:unknown)=>
      error instanceof Error&&(error as {code?:string}).code==='active-session-limit');
    assert.equal(readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8'),before);
    await assert.rejects(promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'opencode-observer-cli.ts'),
      '--execute','--port',String(address.port)],{cwd:resolve(__dirname,'..'),timeout:12000,
      env:{PATH:process.env.PATH,HOME:process.env.HOME,DI_AGENT_REGISTRY_DIR:root,['OPENCODE_SERVER_PASSWORD']:credential}}),(error:unknown)=>{
      const e=error as {code?:number;stderr?:string};
      try{return e.code===1&&JSON.stringify(JSON.parse(e.stderr?.trim()??''))===JSON.stringify({status:'unavailable',reason:'active-session-limit'});}
      catch{return false;}
    });
    assert.equal(readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8'),before);
    activeIds=['ses_one'];version='2.6.6';
    await assert.rejects(observeOpenCode(root,address.port,credential),/version/);
    assert.equal(readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8'),before);
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[{...sourceAuto,retention:undefined}]}),{mode:0o600});
    await assert.rejects(observeOpenCode(root,address.port,credential),/retention/);
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    write({instanceId:sourceAuto.instanceId,sessions:[{openCodeSessionId:'ses_one',agentId:'AGENT-LEGACY',binding:null}]});
    await assert.rejects(observeOpenCode(root,address.port,credential),/retention/);
    write();
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[{...sourceAuto,version:'2.6.8'}]}),{mode:0o600});
    await assert.rejects(observeOpenCode(root,address.port,credential),/Unsupported/);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('oversized snapshots with 64 sessions, growth and hidden history are not written and preserve the last valid observation', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-limit-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-LIMIT',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const ids=Array.from({length:64},(_,i)=>`ses_s${String(i).padStart(2,'0')}`);
  const started=Date.now()-5_000;
  const baseTime=new Date(started).toISOString();
  let activeIds=ids;
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const aid=(id:string)=>'AGENT-'+createHash('sha256').update(`di-opencode-auto-agent-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const usage=[{id:'opencode-input-output',tokens:{knownSubtotal:15,knownObservations:1,missingObservations:0},
    estimatedCostUsd:{knownSubtotal:null,missingObservations:1,knownObservations:0},
    listPriceUsd:{knownSubtotal:null,missingObservations:1,knownObservations:0},
    balanceChargeUsd:{knownSubtotal:null,missingObservations:1,knownObservations:0},
    allowanceConsumptionUsd:{knownSubtotal:null,missingObservations:1,knownObservations:0}}];
  const event=(revision:number)=>({revision,at:baseTime,state:'active',kind:revision===1?'registered':'heartbeat',referenceId:null});
  const row=(sessionId:string,agentId:string,events:number,withUsage:boolean)=>({
    sessionId,agentId,binding:null,model:withUsage?'fixture/model':null,
    startedAt:baseTime,heartbeatAt:baseTime,lastActivityAt:baseTime,state:'active',revision:events,
    declaredCapabilities:['observe'],probedCapabilities:['observe'],usage:withUsage?usage:null,
    events:Array.from({length:events},(_,i)=>event(i+1))
  });
  const history=Array.from({length:64},(_,i)=>row(`SESSION-HIST${String(i).padStart(2,'0')}`,`AGENT-HIST${String(i).padStart(2,'0')}`,1,false));
  const snapshot=(events:number)=>JSON.stringify({schemaVersion:1,instanceId:sourceAuto.instanceId,adapter:sourceAuto.adapter,
    version:sourceAuto.version,sequence:1,observedAt:baseTime,kind:'snapshot',discovery:'active',history,
    sessions:ids.map(id=>row(sid(id),aid(id),events,true))});
  let previousEvents=0;
  for(let n=1;n<31;n++)if(Buffer.byteLength(snapshot(n))<=AGENT_SNAPSHOT_MAX_BYTES)previousEvents=n;
  assert.ok(previousEvents>=1&&previousEvents<31);
  assert.ok(Buffer.byteLength(snapshot(previousEvents+1))>AGENT_SNAPSHOT_MAX_BYTES);
  const server=createServer((req,res)=>{
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:'2.6.7'}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:Object.fromEntries(activeIds.map(id=>[id,{type:'running'}]))}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(!ids.includes(id)){res.statusCode=404;return res.end();}
    res.end(JSON.stringify({data:{id,title:'private limit title',time:{created:started,updated:started},
      model:{providerID:'fixture',id:'model'},tokens:{input:12,output:3}}}));
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    const previous=snapshot(previousEvents);
    assert.ok(Buffer.byteLength(previous)<=AGENT_SNAPSHOT_MAX_BYTES);
    writeFileSync(filename,previous,{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    assert.equal(registry.snapshot().status,'ok');
    assert.equal(registry.snapshot().sessions.length,64);
    await assert.rejects(observeOpenCode(root,address.port,credential),/snapshot too large/);
    assert.equal(readFileSync(filename,'utf8'),previous);
    const after=registry.snapshot();
    assert.equal(after.status,'ok');assert.equal(after.sessions.length,64);
    assert.equal(after.sources[0].observedAt,baseTime);
    assert.equal(after.sessions.every(row=>row.effectiveState==='active'),true);

    activeIds=[ids[0]];
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const recovered=new AgentRegistry(root).snapshot();
    assert.equal(recovered.status,'ok');assert.equal(recovered.sessions.length,1);
    assert(Buffer.byteLength(readFileSync(filename))<=AGENT_SNAPSHOT_MAX_BYTES);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('explicit and auto modes migrate on the same instance preserving identity revision and binding history', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-migrate-'));
  const credential=randomUUID();
  const instanceId='INSTANCE-MIGRATE', id='ses_migrate';
  const explicitSource={instanceId,adapter:'opencode',version:'2.6.7',mode:'external'};
  const binding={projectId:'PROJECT-MIGRATE',taskId:'TASK-MIGRATE',runId:'RUN-MIGRATE',attempt:1,roleId:'ROLE-MIGRATE'};
  const bindingChanged={...binding,taskId:'TASK-MIGRATE-2'};
  const created=Date.now()-15_000;
  let turnStart=Date.now()-10_000;
  const filename=join(root,`${instanceId}.json`);
  const server=createServer((req,res)=>{
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:'2.6.7'}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:{[id]:{type:'running'}}}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    if(req.url===`/api/session/${id}`)return res.end(JSON.stringify({data:{id,title:'private migration title',
      time:{created,updated:turnStart,busy:turnStart}}}));
    res.statusCode=404;return res.end();
  });
  const writeMode=(auto:boolean,explicitBinding=binding)=>{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[auto?{...explicitSource,retention:'live'}:explicitSource]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify(auto?{schemaVersion:2,instanceId,discovery:'active'}:
      {instanceId,sessions:[{openCodeSessionId:id,agentId:'AGENT-MIGRATE',binding:explicitBinding}]}),{mode:0o600});
  };
  try{
    writeMode(false);
    initializeOpenCodeInterruptJournal(root);
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    let snapshot=new AgentRegistry(root).snapshot();
    assert.equal(snapshot.status,'ok');
    const explicitRow=snapshot.sessions[0];
    assert.equal(explicitRow.agentId,'AGENT-MIGRATE');assert.deepEqual(explicitRow.binding,binding);
    assert.equal(explicitRow.revision,2);assert.ok(explicitRow.executionRef);assert.ok(explicitRow.executionStartedAt);
    const journal=new OpenCodeInterruptJournal(root);
    assert(journal.canReserve({instanceId,sessionId:explicitRow.sessionId,executionRef:explicitRow.executionRef,
      executionStartedAt:explicitRow.executionStartedAt!,revision:explicitRow.revision,scope:'turn'}));
    journal.reserve({instanceId,sessionId:explicitRow.sessionId,executionRef:explicitRow.executionRef,
      executionStartedAt:explicitRow.executionStartedAt!,revision:explicitRow.revision,scope:'turn'});

    writeMode(true);
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    snapshot=new AgentRegistry(root).snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions.length,1);
    const autoRow=snapshot.sessions[0];
    assert.equal(autoRow.binding,null);assert.match(autoRow.agentId,/^AGENT-[A-F0-9]{40}$/);
    assert.match(autoRow.sessionId,/^SESSION-[A-F0-9]{40}$/);assert.notEqual(autoRow.sessionId,explicitRow.sessionId);
    const autoSnapshot=JSON.parse(readFileSync(filename,'utf8'));
    assert.equal(autoSnapshot.discovery,'active');
    assert.deepEqual(autoSnapshot.history.map((row:{sessionId:string})=>row.sessionId),[explicitRow.sessionId]);

    turnStart+=1000;
    writeMode(false);
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    snapshot=new AgentRegistry(root).snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions.length,1);
    const restored=snapshot.sessions[0];
    assert.equal(restored.sessionId,explicitRow.sessionId);assert.equal(restored.agentId,'AGENT-MIGRATE');
    assert.deepEqual(restored.binding,binding);assert.equal(restored.revision,explicitRow.revision+1);
    assert.equal(JSON.parse(readFileSync(filename,'utf8')).discovery,undefined);
    assert(journal.canReserve({instanceId,sessionId:restored.sessionId,executionRef:restored.executionRef!,
      executionStartedAt:restored.executionStartedAt!,revision:restored.revision,scope:'turn'}));

    writeMode(true);
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const beforeRejected=readFileSync(filename,'utf8');
    writeMode(false,bindingChanged);
    await assert.rejects(observeOpenCode(root,address.port,credential));
    assert.equal(readFileSync(filename,'utf8'),beforeRejected);
    writeMode(false,binding);
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    snapshot=new AgentRegistry(root).snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions[0].revision,explicitRow.revision+2);
    assert.deepEqual(snapshot.sessions[0].binding,binding);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('auto discovery isolates session failures into partial coverage and keeps global auth failures fail-closed', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-partial-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-PARTIAL',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const a='ses_partiala', b='ses_partialb', c='ses_partialc';
  const started=Date.now()-10_000;
  let activeData:Record<string,{type:string}>={[a]:{type:'running'},[b]:{type:'running'}};
  const faults=new Map<string,'http'|'malformed'|'auth'>();
  const server=createServer((req,res)=>{
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:'2.6.7'}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:activeData}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(![a,b,c].includes(id)){res.statusCode=404;return res.end();}
    const fault=faults.get(id);
    if(fault==='http'){res.statusCode=500;return res.end('{}');}
    if(fault==='malformed')return res.end('{');
    if(fault==='auth'){res.statusCode=401;return res.end();}
    res.end(JSON.stringify({data:{id,title:'private partial title',time:{created:started,updated:started,busy:started}}}));
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    assert.equal(await observeOpenCode(root,address.port,credential),2);
    let snapshot=registry.snapshot();
    assert.equal(snapshot.status,'ok');
    const sid=(id:string)=>'SESSION-'+createHash('sha256')
      .update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
    const bSessionId=sid(b);
    const beforeB=snapshot.sessions.find(row=>row.sessionId===bSessionId);
    assert.ok(beforeB);

    activeData={[a]:{type:'running'},[b]:{type:'running'},[c]:{type:'running'}};
    faults.set(c,'http');
    assert.equal(await observeOpenCode(root,address.port,credential),2);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'partial');assert.equal(snapshot.sessions.length,2);
    assert.equal(snapshot.sessions.some(row=>row.sessionId===sid(c)),false);
    assert.deepEqual(snapshot.sources[0].coverage,{selected:3,unavailable:1});
    const latestB=snapshot.sessions.find(row=>row.sessionId===bSessionId);
    assert.ok(latestB);
    const stableBRev=latestB.revision,stableBHeartbeat=latestB.heartbeatAt;

    faults.set(b,'malformed');
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'partial');assert.equal(snapshot.sessions.length,2);
    const staleB=snapshot.sessions.find(row=>row.sessionId===bSessionId);
    assert.ok(staleB);assert.equal(staleB.effectiveState,'stale');
    assert.equal(staleB.revision,stableBRev);assert.equal(staleB.heartbeatAt,stableBHeartbeat);
    assert.equal(snapshot.sessions.some(row=>row.sessionId===sid(c)),false);
    const recorded=JSON.parse(readFileSync(filename,'utf8'));
    assert.deepEqual(recorded.coverage,{selected:3,unavailable:2,omittedSessionIds:[bSessionId]});

    activeData={[a]:{type:'running'},[b]:{type:'invalid'}};
    faults.delete(b);faults.delete(c);
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'partial');
    assert.deepEqual(snapshot.sources[0].coverage,{selected:2,unavailable:1});
    assert.equal(snapshot.sessions.find(row=>row.sessionId===bSessionId)?.effectiveState,'stale');

    activeData={[a]:{type:'running'},[b]:{type:'running'}};
    faults.set(b,'auth');
    const before=readFileSync(filename,'utf8');
    await assert.rejects(observeOpenCode(root,address.port,credential));
    assert.equal(readFileSync(filename,'utf8'),before);

    activeData={[c]:{type:'running'}};faults.clear();faults.set(c,'http');
    await assert.rejects(observeOpenCode(root,address.port,credential),/observation unavailable/);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'unavailable');assert.deepEqual(snapshot.sessions,[]);
    assert.deepEqual(snapshot.sources[0].coverage,{selected:1,unavailable:1});
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('shared CLI observes selected sessions through a verified read-only peer and rejects changed identity', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-shared-cli-'));
  const key=randomUUID();
  const calls:string[]=[];
  const now=Date.now()-10000;
  const server=createServer((req,res)=>{
    calls.push(`${req.method} ${req.url}`);
    assert.equal(req.headers.authorization,`Basic ${Buffer.from(`opencode:${key}`).toString('base64')}`);
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info') return res.end(JSON.stringify({version:source.version,pid:process.pid}));
    if(req.url==='/api/session/active'||req.url==='/api/shell')return res.end(JSON.stringify({data:req.url==='/api/shell'?[]:{}}));
    res.end(JSON.stringify({data:{id:first,title:'private fixture',time:{created:now,updated:now}}}));
  });
  const apiRoot=resolve(__dirname,'..');
  const helper=createRequire(__filename)(resolve(apiRoot,'../../.github/scripts/di-opencode-service.mjs')) as {
    sharedOpenCodeIdentity(pid:number,port:number,binary:string):{started:string}|null
  };
  try {
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[source]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({instanceId:source.instanceId,sessions:[{openCodeSessionId:first,agentId:'AGENT-DEV',binding}]}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const identity=helper.sharedOpenCodeIdentity(process.pid,address.port,realpathSync(process.execPath));assert.ok(identity);
    const invoke=(peer:unknown)=>promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'opencode-observer-cli.ts'),'--execute','--port',String(address.port)],{
      cwd:apiRoot,timeout:12000,env:{PATH:process.env.PATH,HOME:process.env.HOME,DI_AGENT_REGISTRY_DIR:root,OPENCODE_SERVER_PASSWORD:key,DI_OPENCODE_OBSERVER_PEER:JSON.stringify(peer)}
    });
    const output=await invoke(identity);
    assert.deepEqual(JSON.parse(output.stdout),{status:'observed',sessions:1});
    assert.deepEqual(new Set(calls),new Set(['GET /api/info','GET /api/session/active','GET /api/shell',`GET /api/session/${first}`]));
    const before=readFileSync(join(root,`${source.instanceId}.json`),'utf8');
    assert.doesNotMatch(before,/private fixture|ses_fixture/);assert(!before.includes(key));
    calls.length=0;
    await assert.rejects(invoke({...identity,started:'0'}));
    assert.deepEqual(calls,[]);
    assert.equal(readFileSync(join(root,`${source.instanceId}.json`),'utf8'),before);
  } finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('authenticated exact interruption reserves before HTTP, isolates siblings and deduplicates lost replies across restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'di-opencode-interrupt-'));
  const credential = randomUUID();
  const auth = randomUUID().replaceAll('-', '').repeat(2);
  const started = Date.now() - 60_000;
  let turnStart=started;
  const active = new Set([first, second]);
  const shellTimes = new Map([['sh_foreign',started]]);
  let malformedAfterStop=false, lostReply=false, holdCompletionLock=false, changeRevision=false, revokeSelection=false, badVersion=false;
  const commands:string[]=[];
  const reservations:string[]=[];
  const filename=join(root,source.instanceId+'.json'), selectionPath=join(root,'opencode-observer.json');
  const selection={instanceId:source.instanceId,sessions:[
    {openCodeSessionId:first, agentId:'AGENT-DEV',binding,allowInterrupt:true},
    {openCodeSessionId:second,agentId:'AGENT-QA',binding:null}
  ]};
  const putSelection=(value:unknown)=>writeFileSync(selectionPath,JSON.stringify(value),{mode:0o600});
  // An HTTP fixture mutates the local observation during preflight to ensure
  // the controller checks selection/revision again immediately before reserve.
  const changed=()=>{
    const saved=JSON.parse(readFileSync(filename,'utf8'));
    const at=new Date().toISOString();
    const row=saved.sessions.find((r:{agentId:string})=>r.agentId==='AGENT-DEV');
    row.revision++;row.heartbeatAt=at;row.events.push({revision:row.revision,at,state:row.state,kind:'heartbeat',referenceId:null});
    saved.sequence++;saved.observedAt=at;
    writeFileSync(filename,JSON.stringify(saved),{mode:0o600});
  };
  const recordMutation=(url:string)=>{
    commands.push(url);
    // Real durable file, independently opened inside the synthetic server.
    const row=new OpenCodeInterruptJournal(root).snapshot().at(-1);
    reservations.push(row?.status??'missing');
  };
  const server=createServer((req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:badVersion?'unsupported':source.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:Object.fromEntries([...active].map(id=>[id,{type:'running'}]))}));
    if(req.url==='/api/shell'){
      if(changeRevision){changeRevision=false;changed();}
      if(revokeSelection){revokeSelection=false;putSelection({...selection,sessions:[{...selection.sessions[0],allowInterrupt:false},selection.sessions[1]]});}
      return res.end(JSON.stringify({data:malformedAfterStop?[{status:'running'}]:[...shellTimes].map(([id,started])=>({
        id,status:'running',metadata:{sessionID:id==='sh_demo'||id==='sh_demobad'?first:'ses_foreign'},time:{started},command:'private command'
      }))}));
    }
    const id=req.url?.split('/')[3]??'';
    if(req.method==='DELETE'){
      recordMutation(req.url??'');
      if(id==='sh_demobad')malformedAfterStop=true;else shellTimes.delete(id);
      res.statusCode=204;return res.end();
    }
    if(req.method==='POST'){
      recordMutation(req.url??'');
      if(lostReply){lostReply=false;req.socket.destroy();return;}
      if(holdCompletionLock){holdCompletionLock=false;mkdirSync(join(root,'opencode-interrupt-journal','journal.lock'),{mode:0o700});}
      return res.end(JSON.stringify({interrupted:active.delete(id)}));
    }
    return res.end(JSON.stringify({data:{id,time:{created:started,updated:id===first?turnStart:started,busy:id===first?turnStart:started}}}));
  });
  let app:Awaited<ReturnType<typeof NestFactory.create>>|undefined;
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[source]}),{mode:0o600});
    putSelection(selection);
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    await observeOpenCode(root,address.port,credential);
    // Valid but older than the interruption freshness limit; source TTL
    // still identifies active status, not authorization to target it.
    const old=JSON.parse(readFileSync(filename,'utf8')), oldAt=new Date(Date.now()-31_000).toISOString();
    old.observedAt=oldAt;for(const row of old.sessions){row.heartbeatAt=oldAt;row.events[0].at=oldAt;}
    writeFileSync(filename,JSON.stringify(old),{mode:0o600});
    const env:NodeJS.ProcessEnv={DI_AGENT_REGISTRY_DIR:root,RADAR_SOURCES:'none',DI_AUTH_MODE:'single-user',
      DI_OPENCODE_INTERRUPT_PORT:String(address.port)};
    env['DI_AUTH_PASSWORD']=auth;env['OPENCODE_SERVER_PASSWORD']=credential;
    let origin='';
    const restart=async()=>{
      await app?.close();
      app=await NestFactory.create(AppModule.register({pool:null,env}),{logger:false,bodyParser:false});
      await app.listen(0,'127.0.0.1');origin=await app.getUrl();
    };
    const authorization=`Basic ${Buffer.from(`operator:${auth}`).toString('base64')}`;
    const getFeed=async()=>(await fetch(`${origin}/api/agents`,{headers:{authorization}})).json();
    const send=(body:unknown,override:Record<string,string>={})=>fetch(`${origin}/api/agents/opencode/interrupt`,{
      method:'POST',headers:{authorization,origin,'sec-fetch-site':'same-origin','content-type':'application/json','x-di-operator-action':'1',...override},body:JSON.stringify(body)
    });
    const buildRequest=(row:{sessionId:string;executionRef:string;revision:number})=>({instanceId:source.instanceId,
      sessionId:row.sessionId,executionRef:row.executionRef,revision:row.revision,confirmed:true});
    await restart();
    let feed=await getFeed();assert.deepEqual(feed.interruptible,[]);
    assert.notEqual((await send(buildRequest(feed.sessions[0]))).status,200);
    assert.throws(()=>statSync(join(root,'opencode-interrupt-journal')));
    initializeOpenCodeInterruptJournal(root);
    await restart();
    feed=await getFeed();assert.equal(feed.sessions[0].effectiveState,'active');assert.deepEqual(feed.interruptible,[]);
    assert.equal((await send(buildRequest(feed.sessions[0]))).status,409);
    assert.deepEqual(new OpenCodeInterruptJournal(root).snapshot(),[]);
    await observeOpenCode(root,address.port,credential);
    feed=await getFeed();let dev=feed.sessions[0];const qa=feed.sessions[1];
    assert.deepEqual(feed.interruptible,[`${source.instanceId}:${dev.sessionId}`]);
    let request=buildRequest(dev);
    assert.equal((await send(request,{authorization:''})).status,401);
    assert.equal((await send(request,{origin:'https://example.invalid'})).status,403);
    assert.equal((await send({...request,sessionId:qa.sessionId})).status,409);
    assert.equal((await send({...request,executionRef:'REF-OLD'})).status,409);
    assert.equal((await send({...request,confirmed:false})).status,409);
    assert.equal((await send({...request,revision:undefined})).status,409);
    assert.equal((await send({...request,revision:request.revision+1})).status,409);
    const journalFile=join(root,'opencode-interrupt-journal','journal.json'), saved=readFileSync(journalFile);
    writeFileSync(journalFile,'{');assert.deepEqual((await getFeed()).interruptible,[]);
    assert.equal((await send(request)).status,409);writeFileSync(journalFile,saved); // fixture restores original bytes only
    badVersion=true;assert.equal((await send(request)).status,409);badVersion=false;
    turnStart=Date.now();assert.equal((await send(request)).status,409); // observed workload changed before live preflight
    await observeOpenCode(root,address.port,credential);
    [dev]=(await getFeed()).sessions;request=buildRequest(dev);
    changeRevision=true;
    assert.equal((await send(request)).status,409);
    assert.deepEqual(new OpenCodeInterruptJournal(root).snapshot(),[]);
    [dev]= (await getFeed()).sessions;request=buildRequest(dev);
    revokeSelection=true;
    assert.equal((await send(request)).status,409);
    assert.deepEqual((await getFeed()).interruptible,[]);
    assert.deepEqual(new OpenCodeInterruptJournal(root).snapshot(),[]);
    putSelection(selection);
    assert.deepEqual(commands,[]);
    const response=await send(request);
    assert.equal(response.status,200);assert.deepEqual(await response.json(),{status:'interrupted'});
    assert.equal((await send(request)).status,409);
    assert.deepEqual(commands,[`/api/session/${first}/interrupt`]);
    assert.deepEqual([...active],[second]);
    assert.equal(new OpenCodeInterruptJournal(root).snapshot()[0].status,'interrupted');
    await observeOpenCode(root,address.port,credential);
    assert.deepEqual((await getFeed()).sessions.map((s:{effectiveState:string})=>s.effectiveState),['idle','active']);

    shellTimes.set('sh_demo',Date.now());await observeOpenCode(root,address.port,credential);
    const shellFeed=await getFeed(),shell=shellFeed.sessions[0];
    assert.equal(shell.effectiveState,'active');assert.notEqual(shell.executionRef,request.executionRef);
    assert.doesNotMatch(JSON.stringify(shellFeed),/private command|sh_demo|sh_foreign/);
    assert.deepEqual(await (await send(buildRequest(shell))).json(),{status:'interrupted'});
    assert.deepEqual([...shellTimes.keys()],['sh_foreign']);
    assert.deepEqual([...active],[second]);

    // Lost reply leaves same execution active and permanently reserved; exact
    // API restart must not enable that reference even without memory state.
    await new Promise(resolve=>setTimeout(resolve,2));turnStart=Date.now();active.add(first);
    await observeOpenCode(root,address.port,credential);
    const lost=buildRequest((await getFeed()).sessions[0]);lostReply=true;
    assert.deepEqual(await (await send(lost)).json(),{status:'unconfirmed'});
    assert.equal(new OpenCodeInterruptJournal(root).snapshot().at(-1)?.status,'unconfirmed');
    await restart();
    feed=await getFeed();assert.equal(feed.sessions[0].effectiveState,'active');assert.deepEqual(feed.interruptible,[]);
    assert.equal((await send(lost)).status,409);assert.equal(commands.length,3);
    assert.deepEqual([...active],[second,first]);
    active.delete(first);await new Promise(resolve=>setTimeout(resolve,2));shellTimes.set('sh_demobad',Date.now());
    await observeOpenCode(root,address.port,credential);
    const uncertain=buildRequest((await getFeed()).sessions[0]);
    assert.deepEqual(await (await send(uncertain)).json(),{status:'unconfirmed'});
    assert.equal(new OpenCodeInterruptJournal(root).snapshot().at(-1)?.status,'unconfirmed');

    // Simulated failure to durably complete after successful provider ACK.
    // Journal record stays reserved and remains unknown across API restart.
    malformedAfterStop=false;shellTimes.delete('sh_demobad');await new Promise(resolve=>setTimeout(resolve,2));turnStart=Date.now();active.add(first);
    await observeOpenCode(root,address.port,credential);
    const uncertainCommit=buildRequest((await getFeed()).sessions[0]);holdCompletionLock=true;
    assert.deepEqual(await (await send(uncertainCommit)).json(),{status:'unconfirmed'});
    assert.equal(new OpenCodeInterruptJournal(root).snapshot().at(-1)?.status,'reserved');
    await restart();assert.deepEqual((await getFeed()).interruptible,[]);
    assert.equal((await send(uncertainCommit)).status,409);
    assert.equal(commands.length,5);
    assert.deepEqual(reservations,['reserved','reserved','reserved','reserved','reserved']);
    assert.deepEqual([...active],[second]);
    assert.doesNotMatch(readFileSync(join(root,'opencode-interrupt-journal','journal.json'),'utf8'),/ses_fixture|sh_demo|private command/);
  }finally{
    await app?.close();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(root,{recursive:true,force:true});
  }
});

test('selected-session omissions preserve siblings and recover monotonically across observer and reader restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'di-opencode-coverage-'));
  const credential = randomUUID();
  const filename = join(root, `${source.instanceId}.json`);
  const requests:string[] = [];
  const started = Date.now() - 10_000;
  type Fault = 'missing'|'malformed'|'bad-json'|'foreign'|'unauthorized'|'disconnect';
  const faults = new Map<string,Fault>([[first,'missing'],[second,'missing']]);
  let brokenWorkload = false;
  const server = createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`) {
      res.statusCode=401;return res.end();
    }
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:source.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:{
      [first]:{type:brokenWorkload?'invalid':'running'},[second]:{type:'running'}
    }}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    const fault=faults.get(id);
    if(fault==='missing'){res.statusCode=404;return res.end('ignored private error body');}
    if(fault==='unauthorized'){res.statusCode=401;return res.end();}
    if(fault==='disconnect'){req.socket.destroy();return;}
    if(fault==='malformed')return res.end(JSON.stringify({data:{id,private:'private malformed field'}}));
    if(fault==='bad-json')return res.end('private malformed JSON');
    return res.end(JSON.stringify({data:{id:fault==='foreign'?'ses_foreign':id,
      title:'private title',time:{created:started,updated:started,busy:started},tokens:{input:120,output:20}}}));
  });
  const readFile=()=>JSON.parse(readFileSync(filename,'utf8'));
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[source]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({instanceId:source.instanceId,sessions:[
      {openCodeSessionId:first,agentId:'AGENT-DEV',binding,allowInterrupt:true},
      {openCodeSessionId:second,agentId:'AGENT-QA',binding:null}
    ]}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const observe=()=>observeOpenCode(root,address.port,credential);
    const registry=new AgentRegistry(root);
    const row=(agentId:string,reader=registry)=>reader.snapshot().sessions.find(s=>s.agentId===agentId);
    initializeOpenCodeInterruptJournal(root);
    const interrupt=new OpenCodeInterrupt(root,address.port,credential);
    // All fail on the first observation: no invented identities or fresh state.
    await assert.rejects(observe(),/observation unavailable/);
    const empty=registry.snapshot();assert.equal(empty.status,'unavailable');
    assert.deepEqual(empty.sessions,[]);
    assert.deepEqual(empty.sources[0].coverage,{selected:2,unavailable:2});
    // Initial failure counts as unavailable but never fabricates a session.
    faults.delete(second);assert.equal(await observe(),1);
    let feed=registry.snapshot();
    assert.equal(feed.status,'partial');
    assert.equal(feed.sources[0].status,'observed');
    assert.deepEqual(feed.sources[0].coverage,{selected:2,unavailable:1});
    assert.equal(feed.sessions.length,1);
    assert.equal(row('AGENT-QA')?.effectiveState,'active');
    assert.equal(row('AGENT-DEV'),undefined);
    assert.deepEqual(readFile().coverage.omittedSessionIds,[]);

    faults.clear();assert.equal(await observe(),2);
    const firstObserved=row('AGENT-DEV')!;
    const original=readFile().sessions.find((s:{agentId:string})=>s.agentId==='AGENT-DEV');
    let siblingRev=row('AGENT-QA')!.revision;
    assert.equal(registry.snapshot().status,'ok');
    assert.deepEqual(interrupt.available(registry.snapshot().sessions),[`${source.instanceId}:${firstObserved.sessionId}`]);
    for(const fault of ['missing','malformed','bad-json','foreign'] as const){
      faults.set(first,fault);
      assert.equal(await observe(),1);
      feed=registry.snapshot();
      assert.equal(feed.status,'partial');
      assert.equal(row('AGENT-QA')?.revision,++siblingRev);
      assert.equal(row('AGENT-DEV')?.effectiveState,'stale');
      assert.deepEqual(interrupt.available(registry.snapshot().sessions),[]);
      assert.equal(row('AGENT-DEV')?.heartbeatAt,firstObserved.heartbeatAt);
      assert.equal(row('AGENT-DEV')?.revision,firstObserved.revision);
      assert.deepEqual(readFile().sessions.find((s:{agentId:string})=>s.agentId==='AGENT-DEV'),original);
      assert.deepEqual(readFile().coverage.omittedSessionIds,[firstObserved.sessionId]);
      // A new API reader and next observer invocation only have the on-disk snapshot.
      const reopened=new AgentRegistry(root);
      assert.equal(reopened.snapshot().status,'partial');
      assert.equal(row('AGENT-DEV',reopened)?.effectiveState,'stale');
      assert.equal(row('AGENT-DEV',reopened)?.revision,firstObserved.revision);
    }

    faults.set(second,'missing');
    await assert.rejects(observe(),/observation unavailable/);
    feed=registry.snapshot();assert.equal(feed.status,'unavailable');
    assert.equal(feed.sources[0].status,'unknown');
    assert.deepEqual(feed.sources[0].coverage,{selected:2,unavailable:2});
    assert.deepEqual(feed.sessions.map(s=>s.effectiveState),['unknown','unknown']);
    assert.equal(row('AGENT-QA')?.revision,siblingRev);
    assert.equal(row('AGENT-DEV')?.heartbeatAt,firstObserved.heartbeatAt);
    assert.equal(new AgentRegistry(root).snapshot().status,'unavailable');

    // Full recovery advances each prior revision and retains overlap in history.
    faults.clear();assert.equal(await observe(),2);
    assert.equal(registry.snapshot().status,'ok');
    assert.equal(row('AGENT-DEV')?.revision,firstObserved.revision+1);
    assert.equal(row('AGENT-QA')?.revision,siblingRev+1);
    assert.deepEqual(row('AGENT-DEV')?.events.slice(0,-1),firstObserved.events);
    assert.equal(row('AGENT-DEV')?.effectiveState,'active');
    const previous=readFileSync(filename,'utf8');

    // An auth failure on a selected read is not a local malformed/missing row.
    faults.set(first,'missing');faults.set(second,'unauthorized');
    await assert.rejects(observe());
    assert.equal(readFileSync(filename,'utf8'),previous);
    faults.set(second,'disconnect');await assert.rejects(observe());
    assert.equal(readFileSync(filename,'utf8'),previous);
    // The global workload must be validated even for an unavailable session.
    faults.delete(second);brokenWorkload=true;
    await assert.rejects(observe());
    assert.equal(readFileSync(filename,'utf8'),previous);
    assert.doesNotMatch(previous,/private|ses_fixture|ses_foreign/);
    assert.equal(previous.includes(credential),false);
    assert.ok(requests.every(request=>request.startsWith('GET ')));
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

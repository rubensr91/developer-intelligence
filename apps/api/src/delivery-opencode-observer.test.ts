import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { observeAgentWorkspace } from './delivery/agent-workspace';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { AGENT_SNAPSHOT_MAX_BYTES, AgentRegistry } from './delivery/agent-registry';
import { OpenCodeInterrupt, OpenCodeParentConflictError, OpenCodeSnapshotSizeLimitExceeded, OPENCODE_SNAPSHOT_BUDGET_BYTES, observeOpenCode } from './delivery/opencode-observer';
import { initializeOpenCodeInterruptJournal, OpenCodeInterruptJournal } from './delivery/opencode-interrupt-journal';

const source = {instanceId:'INSTANCE-OPENCODE', adapter:'opencode', version:'2.6.6', mode:'external'};
const first = 'ses_fixture1';
const second = 'ses_fixture2';
const binding = {projectId:'PROJECT-DEMO', taskId:'TASK-DEMO', runId:'RUN-DEMO', roleId:'ROLE-DEV', attempt:1};
const maxModel='P'.repeat(63)+'/'+'M'.repeat(63);
const maxTokens={input:4_000_000_000_000_000,output:4_000_000_000_000_000};
const maxUsage=[{id:'opencode-input-output',tokens:{knownSubtotal:8_000_000_000_000_000,knownObservations:1,missingObservations:0},
  estimatedCostUsd:{knownSubtotal:null,missingObservations:1,knownObservations:0},
  listPriceUsd:{knownSubtotal:null,missingObservations:1,knownObservations:0},
  balanceChargeUsd:{knownSubtotal:null,missingObservations:1,knownObservations:0},
  allowanceConsumptionUsd:{knownSubtotal:null,missingObservations:1,knownObservations:0}}];
const maxBinding={projectId:'PROJECT-'+'A'.repeat(63),taskId:'TASK-'+'B'.repeat(63),
  runId:'RUN-'+'C'.repeat(63),attempt:Number.MAX_SAFE_INTEGER,roleId:'ROLE-'+'D'.repeat(63)};
const maxUniqueId=(prefix:string,tag:string)=>{
  const unique=tag.toUpperCase().replace(/[^A-Z0-9_-]/g,'').slice(0,63);
  return `${prefix}-${unique}${'A'.repeat(63-unique.length)}`;
};

test('real loopback HTTP publishes only selected agent observations and preserves them on failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'di-opencode-observer-'));
  const credential = randomUUID();
  const filename = join(root, `${source.instanceId}.json`);
  const requests: string[] = [];
  const start = Date.now() - 10_000;
  let running = true;
  let broken = false;
  let oversized = false;
  let infoPayload:unknown = {version:source.version, paths:{home:'/private/example'}};
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`) {
      res.statusCode = 401;
      return res.end();
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/info') return res.end(JSON.stringify(infoPayload));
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
    res.end(JSON.stringify({data:{id, ...(id === second ? {parentID:first} : {}), title:'private prompt', agent:id === second ? 'qa-reviewer' : 'build', time:{created:start, updated:start},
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
    assert.equal(dev.observedRole, 'build');
    assert.equal(dev.model, 'fixture/model');
    assert.equal(dev.effectiveState, 'active');
    assert.equal(dev.usage?.[0].tokens.knownSubtotal, 140);
    assert.equal(dev.usage?.[0].balanceChargeUsd.knownSubtotal, null);
    assert.equal(dev.readOnly, true);
    assert.equal(qa.effectiveState, 'idle');
    assert.equal(qa.observedRole, 'qa-reviewer');
    assert.equal(qa.usage, null);
    assert.equal(qa.binding, null);
    assert.equal(qa.parentSessionId, dev.sessionId);
    assert.equal(dev.parentSessionId, undefined);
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
    infoPayload = {version:'unsupported'};
    await assert.rejects(observeOpenCode(root, address.port, credential));
    assert.deepEqual(requests, ['GET /api/info']);
    assert.equal(readFileSync(filename, 'utf8'), previous);
    infoPayload = {version:source.version, paths:{home:'/private/example'}};
    await assert.rejects(observeOpenCode(root, address.port, 'invalid'));
    assert.equal(readFileSync(filename, 'utf8'), previous);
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

test('OpenCode version upgrade migrates snapshot preserving history and fails closed on incompatible contract, auth or malformed data', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-version-upgrade-'));
  const credential=randomUUID();
  const sourceUpgrade={instanceId:'INSTANCE-UPGRADE',adapter:'opencode',version:'2.6.7',mode:'external'};
  const filename=join(root,`${sourceUpgrade.instanceId}.json`);
  const started=Date.now()-10_000;
  let version='2.6.7';
  let malformed=false;
  let badUsage=false;
  let badModel=false;
  let activeContract='valid';
  let interrupted=false;
  let rejectAuth=false;
  const server=createServer((req,res)=>{
    if(rejectAuth||req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version,paths:{home:'/private/example'}}));
    if(req.method==='POST'&&req.url===`/api/session/${first}/interrupt`){interrupted=true;return res.end(JSON.stringify({interrupted:true}));}
    if(req.url==='/api/session/active')return res.end(JSON.stringify(activeContract==='valid'?{data:interrupted?{}:{[first]:{type:'running'}}}:{data:null}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    if(req.url===`/api/session/${first}`)return res.end(JSON.stringify({
      data: malformed?{id:first}:{id:first,title:'private upgrade title',time:{created:started,updated:started,busy:started},
        ...(badUsage?{tokens:{input:'invalid',output:1}}:{tokens:{input:120,output:20}}),
        ...(badModel?{model:{providerID:42,id:'bad'}}:{model:{providerID:'fixture',id:'model'}})}
    }));
    res.statusCode=404;return res.end();
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceUpgrade]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({instanceId:sourceUpgrade.instanceId,sessions:[
      {openCodeSessionId:first,agentId:'AGENT-UPGRADE',binding,allowInterrupt:true}
    ]}),{mode:0o600});
    initializeOpenCodeInterruptJournal(root);
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    let registry=new AgentRegistry(root);
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const beforeUpgrade=JSON.parse(readFileSync(filename,'utf8'));
    assert.equal(beforeUpgrade.version,'2.6.7');
    assert.equal(beforeUpgrade.observedVersion,'2.6.7');
    assert.equal(beforeUpgrade.sessions[0].revision,2);
    assert.equal(beforeUpgrade.sessions[0].events.length,2);
    assert.equal(beforeUpgrade.sessions[0].binding.taskId,binding.taskId);
    assert.equal(beforeUpgrade.sessions[0].model,'fixture/model');
    assert.equal(beforeUpgrade.sessions[0].usage?.[0].tokens.knownSubtotal,140);

    const legacy=JSON.parse(JSON.stringify(beforeUpgrade));
    for(const row of legacy.sessions) delete row.observedVersion;
    writeFileSync(filename,JSON.stringify(legacy),{mode:0o600});
    version='2.7.0';
    registry=new AgentRegistry(root);
    const legacyFeed=registry.snapshot();
    assert.equal(legacyFeed.sessions[0].observedVersion,undefined);
    const legacyTarget=legacyFeed.sessions[0];
    await assert.rejects(new OpenCodeInterrupt(root,address.port,credential).interrupt({
      instanceId:sourceUpgrade.instanceId,sessionId:legacyTarget.sessionId,executionRef:legacyTarget.executionRef,
      revision:legacyTarget.revision,confirmed:true
    },registry),/OpenCode version changed/);
    assert.deepEqual(new OpenCodeInterruptJournal(root).snapshot(),[]);

    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const migrated=JSON.parse(readFileSync(filename,'utf8'));
    assert.equal(migrated.version,'2.6.7');
    assert.equal(migrated.observedVersion,'2.7.0');
    assert.equal(migrated.sequence,beforeUpgrade.sequence+1);
    assert.equal(migrated.sessions[0].sessionId,beforeUpgrade.sessions[0].sessionId);
    assert.equal(migrated.sessions[0].agentId,'AGENT-UPGRADE');
    assert.deepEqual(migrated.sessions[0].binding,binding);
    assert.equal(migrated.sessions[0].revision,3);
    assert.deepEqual(migrated.sessions[0].events.slice(0,2),beforeUpgrade.sessions[0].events);
    const feed=registry.snapshot();
    assert.equal(feed.status,'ok');assert.equal(feed.sessions[0].adapterVersion,'2.6.7');
    assert.equal(feed.sessions[0].observedVersion,'2.7.0');
    assert.equal(feed.sources[0].observedVersion,'2.7.0');
    assert.equal(feed.sessions[0].revision,3);
    const target=feed.sessions[0];
    assert.deepEqual(await new OpenCodeInterrupt(root,address.port,credential).interrupt({
      instanceId:sourceUpgrade.instanceId,sessionId:target.sessionId,executionRef:target.executionRef,
      revision:target.revision,confirmed:true
    },registry),{status:'interrupted'});
    interrupted=false;
    const afterUpgrade=readFileSync(filename,'utf8');

    activeContract='malformed';
    await assert.rejects(observeOpenCode(root,address.port,credential));
    assert.equal(readFileSync(filename,'utf8'),afterUpgrade);
    activeContract='valid';
    malformed=true;
    await assert.rejects(observeOpenCode(root,address.port,credential));
    const partial=JSON.parse(readFileSync(filename,'utf8'));
    assert.deepEqual(partial.coverage,{selected:1,unavailable:1,
      omittedSessionIds:[beforeUpgrade.sessions[0].sessionId]});
    assert.equal(partial.sessions[0].sessionId,beforeUpgrade.sessions[0].sessionId);
    assert.equal(partial.sessions[0].revision,3);
    assert.equal(partial.sessions[0].binding.taskId,binding.taskId);
    malformed=false;
    const beforeAuth=readFileSync(filename,'utf8');
    badUsage=true;
    await assert.rejects(observeOpenCode(root,address.port,credential));
    assert.equal(readFileSync(filename,'utf8'),beforeAuth);
    badUsage=false;
    badModel=true;
    await assert.rejects(observeOpenCode(root,address.port,credential));
    assert.equal(readFileSync(filename,'utf8'),beforeAuth);
    badModel=false;
    rejectAuth=true;
    await assert.rejects(observeOpenCode(root,address.port,credential));
    assert.equal(readFileSync(filename,'utf8'),beforeAuth);
    rejectAuth=false;
    version='unsupported';
    await assert.rejects(observeOpenCode(root,address.port,credential));
    assert.equal(readFileSync(filename,'utf8'),beforeAuth);
    version='2.7.0';
    const nonSemver=JSON.parse(beforeAuth);nonSemver.version='2.7';nonSemver.observedVersion='2.7';
    writeFileSync(filename,JSON.stringify(nonSemver),{mode:0o600});
    await assert.rejects(observeOpenCode(root,address.port,credential),/snapshot source mismatch/);
    assert.equal(readFileSync(filename,'utf8'),JSON.stringify(nonSemver));
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('observer CLI reports unsupported OpenCode manifest version explicitly', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-cli-version-'));
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[
      {instanceId:'INSTANCE-BADVER',adapter:'opencode',version:'2.6',mode:'external'}
    ]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({instanceId:'INSTANCE-BADVER',sessions:[
      {openCodeSessionId:first,agentId:'AGENT-BADVER',binding:null}
    ]}),{mode:0o600});
    await assert.rejects(promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'opencode-observer-cli.ts'),
      '--execute','--port','9'],{cwd:resolve(__dirname,'..'),timeout:12000,
      env:{PATH:process.env.PATH,HOME:process.env.HOME,DI_AGENT_REGISTRY_DIR:root,OPENCODE_SERVER_PASSWORD:'fixture'}}),(error:unknown)=>{
      const e=error as {code?:number;stderr?:string};
      try{return e.code===1&&JSON.stringify(JSON.parse(e.stderr?.trim()??''))===JSON.stringify({status:'unavailable',reason:'unsupported-opencode-version'});}
      catch{return false;}
    });
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('explicit selection of a parent does not request or expose unselected child sessions', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-parent-'));
  const credential=randomUUID();
  const parent='ses_parent',child='ses_child';
  const requests:string[]=[];
  const start=Date.now()-10_000;
  const server=createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:source.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:{}}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1);
    if(id!==parent&&id!==child){res.statusCode=404;return res.end();}
    res.end(JSON.stringify({data:{id,parentID:id===child?parent:undefined,title:'private prompt',
      time:{created:start,updated:start}}}));
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[source]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({instanceId:source.instanceId,
      sessions:[{openCodeSessionId:parent,agentId:'AGENT-PARENT',binding:null}]}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const snapshot=JSON.parse(readFileSync(join(root,`${source.instanceId}.json`),'utf8'));
    assert.equal(snapshot.sessions.length,1);
    assert.deepEqual(new Set(requests),new Set(['GET /api/info','GET /api/session/active','GET /api/shell',`GET /api/session/${parent}`]));
    assert.equal(requests.includes(`GET /api/session/${child}`),false);
    assert.doesNotMatch(JSON.stringify(snapshot),/ses_parent|ses_child|private prompt|parentID/);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('observed role is optional, validated and never invented from missing or invalid agent data', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-role-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-ROLE',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const started=Date.now()-10_000;
  const ids={valid:'ses_rolevalid',missing:'ses_roleabsent',invalid:'ses_roleinvalid',number:'ses_rolenumber'};
  const requests:string[]=[];
  const server=createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:sourceAuto.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:Object.fromEntries(Object.values(ids).map(id=>[id,{type:'running'}]))}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(!Object.values(ids).includes(id)){res.statusCode=404;return res.end();}
    const role=id===ids.valid?'persistente-coder':id===ids.invalid?'<script>alert(1)</script>':id===ids.number?42:undefined;
    res.end(JSON.stringify({data:{id,time:{created:started,updated:started},...(role===undefined?{}:{agent:role})}}));
  });
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    assert.equal(await observeOpenCode(root,address.port,credential),4);
    const snapshot=new AgentRegistry(root).snapshot();
    const row=(id:string)=>snapshot.sessions.find(item=>item.sessionId===sid(id));
    assert.equal(snapshot.status,'ok');
    assert.equal(row(ids.valid)?.observedRole,'persistente-coder');
    assert.equal(row(ids.missing)?.observedRole,undefined);
    assert.equal(row(ids.invalid)?.observedRole,undefined);
    assert.equal(row(ids.number)?.observedRole,undefined);
    const published=readFileSync(filename,'utf8');
    assert.equal(published.includes('<script'),false);
    assert.deepEqual(new Set(requests),new Set(['GET /api/info','GET /api/session/active','GET /api/shell',
      ...Object.values(ids).map(id=>`GET /api/session/${id}`)]));
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('workspace lookup is exact, bounded and rejects symlinks', {skip:process.platform!=='linux'}, () => {
  const tmp=mkdtempSync(join(tmpdir(),'di-workspace-'));
  try {
    const root=realpathSync(tmp);
    const workspace=join(root,'workspace');
    const child=join(workspace,'child');
    const sibling=join(root,'sibling');
    const alias=join(root,'alias');
    mkdirSync(child,{recursive:true});
    mkdirSync(sibling);
    symlinkSync(sibling,alias);
    const roots=new Set([workspace,alias]);
    const manifest=join(workspace,'package.json');
    const outside=join(sibling,'package.json');
    writeFileSync(outside,'{"name":"unrelated","version":"1.0.0"}');
    const fallback={folder:'workspace'};
    assert.deepEqual(observeAgentWorkspace(workspace,roots),fallback);
    symlinkSync(outside,manifest);
    assert.deepEqual(observeAgentWorkspace(workspace,roots),fallback);
    rmSync(manifest);
    writeFileSync(manifest,' '.repeat(65537));
    assert.deepEqual(observeAgentWorkspace(workspace,roots),fallback);
    for (const directory of [child,sibling,alias,`${workspace}/../sibling`]) {
      assert.equal(observeAgentWorkspace(directory,roots),undefined);
    }
  } finally { rmSync(tmp,{recursive:true,force:true}); }
});

test('opt-in observed title is sanitized, mutable, cleared when absent and never inherited from the parent', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-title-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-TITLE',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const a='ses_titlea',b='ses_titleb',c='ses_titlec';
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const started=Date.now()-10_000;
  const firstWorkspace=join(realpathSync(root),'worktree-a');
  const secondWorkspace=join(realpathSync(root),'worktree-b');
  mkdirSync(firstWorkspace);
  mkdirSync(secondWorkspace);
  writeFileSync(join(firstWorkspace,'package.json'),'{"name":"@fixture/project","version":"1.2.3"}');
  writeFileSync(join(secondWorkspace,'package.json'),'{"name":"second-project"}');
  let phase=1;
  const server=createServer((req,res)=>{
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:sourceAuto.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:{[a]:{type:'running'},[b]:{type:'running'},[c]:{type:'running'}}}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(![a,b,c].includes(id)){res.statusCode=404;return res.end();}
    const titles=phase===1?
      {[a]:'  Buscador\u202e de sesión\tficticia e\u200B\u0301  ',[b]:undefined,[c]:'<img src=x onerror=alert(1)>'}:
      {[a]:'Título ficticio actualizado',[b]:'Sesión hija ficticia',[c]:42};
    res.end(JSON.stringify({data:{id,...(id===b?{parentID:a}:{}),...(titles[id as keyof typeof titles]===undefined?{}:{title:titles[id as keyof typeof titles]}),
      location:{directory:id===a?firstWorkspace:id===b&&phase===1?secondWorkspace:`${firstWorkspace}/../worktree-b`},
      agent:id===a?'parent-role':id===b?'child-role':'other-role',time:{created:started,updated:started}}}));
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active',includeTitle:true,
      workspaceRoots:[firstWorkspace,secondWorkspace]}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    assert.equal(await observeOpenCode(root,address.port,credential),3);
    let snapshot=registry.snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions.length,3);
    const row=(id:string)=>snapshot.sessions.find(item=>item.sessionId===sid(id));
    assert.equal(row(a)?.observedTitle,'Buscador de sesión ficticia é');
    assert.equal(row(a)?.observedRole,'parent-role');
    assert.equal(row(b)?.observedTitle,undefined);
    assert.equal(row(b)?.parentSessionId,row(a)?.sessionId);
    assert.equal(row(c)?.observedTitle,'<img src=x onerror=alert(1)>');
    if(process.platform==='linux'){
      assert.deepEqual(row(a)?.observedWorkspace,{folder:'worktree-a',name:'@fixture/project',version:'1.2.3'});
      assert.deepEqual(row(b)?.observedWorkspace,{folder:'worktree-b',name:'second-project'});
    }
    assert.equal(row(c)?.observedWorkspace,undefined);
    assert(snapshot.sessions.every(item=>item.binding===null));
    const first=readFileSync(filename,'utf8');
    assert.equal(first.includes('\u202e'),false);
    assert.equal(first.includes('\u200b'),false);
    assert(first.includes('"observedTitle":"Buscador de sesión ficticia é"'));
    assert.equal(first.includes('ses_title'),false);
    assert.equal(first.includes(firstWorkspace),false);

    phase=2;
    writeFileSync(join(firstWorkspace,'package.json'),'{broken');
    assert.equal(await observeOpenCode(root,address.port,credential),3);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions.length,3);
    assert.equal(row(a)?.observedTitle,'Título ficticio actualizado');
    assert.equal(row(a)?.revision,2);
    if(process.platform==='linux')assert.deepEqual(row(a)?.observedWorkspace,{folder:'worktree-a'});
    assert.equal(row(b)?.observedWorkspace,undefined);
    assert.equal(row(b)?.observedTitle,'Sesión hija ficticia');
    assert.equal(row(b)?.parentSessionId,row(a)?.sessionId);
    assert.equal(row(c)?.observedTitle,undefined);
    assert.equal(row(c)?.revision,2);
    assert(snapshot.sessions.every(item=>item.binding===null));
    const second=readFileSync(filename,'utf8');
    assert(second.includes('"observedTitle":"Título ficticio actualizado"'));
    assert(second.includes('"observedTitle":"Sesión hija ficticia"'));
    assert.equal(second.includes('<img'),false);
    assert.equal(second.includes('\u202e'),false);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('explicit selection observes a sanitized own title without altering binding or role', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-title-explicit-'));
  const credential=randomUUID();
  const filename=join(root,`${source.instanceId}.json`);
  const started=Date.now()-10_000;
  const server=createServer((req,res)=>{
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:source.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:{[first]:{type:'running'}}}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    if(req.url===`/api/session/${first}`)return res.end(JSON.stringify({data:{id:first,title:'Título ficticio explícito',
      agent:'build',time:{created:started,updated:started}}}));
    res.statusCode=404;return res.end();
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[source]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({instanceId:source.instanceId,includeTitle:true,
      sessions:[{openCodeSessionId:first,agentId:'AGENT-DEV',binding}]}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const row=new AgentRegistry(root).snapshot().sessions[0];
    assert.equal(row.observedTitle,'Título ficticio explícito');
    assert.deepEqual(row.binding,binding);assert.equal(row.observedRole,'build');
    assert.equal(readFileSync(filename,'utf8').includes('private'),false);
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({instanceId:source.instanceId,includeTitle:'yes',
      sessions:[{openCodeSessionId:first,agentId:'AGENT-DEV',binding}]}),{mode:0o600});
    await assert.rejects(observeOpenCode(root,address.port,credential));
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('auto discovery observes all active turns and running shells with opaque IDs and live-only retention', async () => {
  const root = mkdtempSync(join(tmpdir(), 'di-opencode-auto-'));
  const credential = randomUUID();
  const sourceAuto = {instanceId:'INSTANCE-AUTO', adapter:'opencode', version:'2.6.7', mode:'external', retention:'live'};
  const filename = join(root, `${sourceAuto.instanceId}.json`);
  const a='ses_auto1', b='ses_auto2', c='ses_auto3';
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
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
    res.end(JSON.stringify({data:{id,...(id===b?{parentID:a}:{}),title:'private auto title',agent:id===a?'main-role':id===b?'child-role':'other-role',time:{created:started-1000,updated:started,busy:id===a?started:undefined},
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
    const rowA=snapshot.sessions.find(row=>row.sessionId===sid(a)),rowB=snapshot.sessions.find(row=>row.sessionId===sid(b));
    const rowC=snapshot.sessions.find(row=>row.sessionId===sid(c));
    assert.ok(rowA&&rowB&&rowC);assert.equal(rowB.parentSessionId,rowA.sessionId);assert.equal(rowA.parentSessionId,undefined);
    assert.equal(rowA.observedRole,'main-role');assert.equal(rowB.observedRole,'child-role');assert.equal(rowC.observedRole,'other-role');
    assert.deepEqual(new Set(snapshot.sessions.map(row=>row.agentId)).size,3);
    assert(snapshot.sessions.some(row=>row.executionRef&&row.executionStartedAt));
    assert.deepEqual(new OpenCodeInterrupt(root,address.port,credential).available(snapshot.sessions),[]);
    const published=readFileSync(filename,'utf8');
    assert(published.includes('"observedRole":"main-role"'));
    for(const hidden of [a,b,c,'private auto title','private shell command','sh_shell1'])assert(!published.includes(hidden),hidden);
    assert(!published.includes(credential));
    assert.deepEqual(new Set(requests),new Set(['GET /api/info','GET /api/session/active','GET /api/shell',`GET /api/session/${a}`,`GET /api/session/${b}`,`GET /api/session/${c}`]));

    active={[b]:{type:'running'}};shellRunning=false;
    assert.equal(await observeOpenCode(root,address.port,credential),2);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions.length,2);
    const linkedParent=snapshot.sessions.find(row=>row.sessionId===sid(a)),activeChild=snapshot.sessions.find(row=>row.sessionId===sid(b));
    assert.ok(linkedParent&&activeChild);assert.equal(linkedParent.effectiveState,'idle');assert.equal(activeChild.effectiveState,'active');
    assert.equal(activeChild.parentSessionId,linkedParent.sessionId);assert.equal(linkedParent.revision,2);assert.equal(activeChild.revision,2);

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

test('auto discovery resolves only the immediate non-active parent without ancestors, model or usage', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-parent-link-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-PARENT-LINK',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const child='ses_child',parent='ses_parent',grandparent='ses_grandparent';
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const started=Date.now()-10_000;
  const requests:string[]=[];
  const server=createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:sourceAuto.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:{[child]:{type:'running'}}}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(id!==child&&id!==parent&&id!==grandparent){res.statusCode=404;return res.end();}
    const extra=id===child?{parentID:parent,agent:'child-role',model:{providerID:'fixture',id:'childmodel'},tokens:{input:5,output:7}}:
      id===parent?{parentID:grandparent,agent:'parent-role',model:{providerID:'fixture',id:'parentmodel'},tokens:{input:123456789,output:987654321}}:{};
    res.end(JSON.stringify({data:{id,...extra,time:{created:started,updated:started}}}));
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    assert.equal(await observeOpenCode(root,address.port,credential),2);
    const snapshot=new AgentRegistry(root).snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions.length,2);
    const parentRow=snapshot.sessions.find(row=>row.sessionId===sid(parent)),childRow=snapshot.sessions.find(row=>row.sessionId===sid(child));
    assert.ok(parentRow&&childRow);assert.equal(parentRow.effectiveState,'idle');assert.equal(childRow.effectiveState,'active');
    assert.equal(childRow.parentSessionId,parentRow.sessionId);assert.equal(parentRow.parentSessionId,undefined);
    assert.equal(parentRow.model,null);assert.equal(parentRow.usage,null);
    assert.equal(parentRow.observedRole,'parent-role');assert.equal(childRow.observedRole,'child-role');
    assert.equal(childRow.model,'fixture/childmodel');assert.equal(childRow.usage?.[0].tokens.knownSubtotal,12);
    assert.deepEqual(snapshot.sources[0].parentCoverage,{candidates:1,observed:1,unavailable:0,omitted:0});
    assert.deepEqual(new Set(requests),new Set(['GET /api/info','GET /api/session/active','GET /api/shell',
      `GET /api/session/${child}`,`GET /api/session/${parent}`]));
    const published=readFileSync(filename,'utf8');
    for(const hidden of [child,parent,grandparent,'parentmodel','123456789','987654321'])assert(!published.includes(hidden),hidden);
  }finally{
    await new Promise<void>((resolve)=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('parent omission keeps observed evidence and a conflicting parentID fails closed with typed reason', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-parent-conflict-'));
  const credential=randomUUID();
  const filename=join(root,`${source.instanceId}.json`);
  const started=Date.now()-10_000;
  let parentID:string|null|undefined='ses_parentA';
  const requests:string[]=[];
  const server=createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:source.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:{[first]:{type:'running'}}}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    if(req.url===`/api/session/${first}`)return res.end(JSON.stringify({data:{id:first,
      ...(parentID===undefined?{}:{parentID}),time:{created:started,updated:started}}}));
    res.statusCode=404;return res.end();
  });
  const explicitSid=(id:string)=>'SESSION-'+createHash('sha256').update(`${source.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[source]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({instanceId:source.instanceId,
      sessions:[{openCodeSessionId:first,agentId:'AGENT-DEV',binding:null}]}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    assert.equal(registry.snapshot().sessions[0].parentSessionId,explicitSid('ses_parentA'));
    assert.deepEqual(new Set(requests),new Set(['GET /api/info','GET /api/session/active','GET /api/shell',`GET /api/session/${first}`]));
    parentID=undefined;
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    let snapshot=registry.snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions[0].revision,2);
    assert.equal(snapshot.sessions[0].parentSessionId,explicitSid('ses_parentA'));
    const afterOmission=readFileSync(filename,'utf8');
    parentID='ses_parentB';
    await assert.rejects(observeOpenCode(root,address.port,credential),(error:unknown)=>
      error instanceof OpenCodeParentConflictError&&error.code==='parent-conflict');
    assert.equal(readFileSync(filename,'utf8'),afterOmission);
    await assert.rejects(promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'opencode-observer-cli.ts'),
      '--execute','--port',String(address.port)],{cwd:resolve(__dirname,'..'),timeout:12000,
      env:{PATH:process.env.PATH,HOME:process.env.HOME,DI_AGENT_REGISTRY_DIR:root,['OPENCODE_SERVER_PASSWORD']:credential}}),(error:unknown)=>{
      const e=error as {code?:number;stderr?:string};
      try{return e.code===1&&JSON.stringify(JSON.parse(e.stderr?.trim()??''))===JSON.stringify({status:'unavailable',reason:'parent-conflict'});}
      catch{return false;}
    });
    assert.equal(readFileSync(filename,'utf8'),afterOmission);
    parentID=null;
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions[0].parentSessionId,explicitSid('ses_parentA'));
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('auto discovery isolates self or malformed parentID and keeps a missing parent explicit', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-parent-faults-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-PARENT-FAULTS',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const good='ses_good',bad='ses_bad',child='ses_orphan',missing='ses_missingparent';
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const started=Date.now()-10_000;
  let badParent='ses_bad',activeIds={[good]:{type:'running'},[bad]:{type:'running'}} as Record<string,{type:string}>;
  let parentFault:'404'|'500'|'401'='404';
  const server=createServer((req,res)=>{
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:sourceAuto.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:activeIds}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(id===good)return res.end(JSON.stringify({data:{id,time:{created:started,updated:started}}}));
    if(id===bad)return res.end(JSON.stringify({data:{id,parentID:badParent,time:{created:started,updated:started}}}));
    if(id===child)return res.end(JSON.stringify({data:{id,parentID:missing,time:{created:started,updated:started}}}));
    if(id===missing){
      if(parentFault==='401'){res.statusCode=401;return res.end();}
      if(parentFault==='500'){res.statusCode=500;return res.end('{}');}
    }
    res.statusCode=404;return res.end();
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    let snapshot=registry.snapshot();
    assert.equal(snapshot.status,'partial');assert.deepEqual(snapshot.sessions.map(row=>row.sessionId),[sid(good)]);
    assert.deepEqual(snapshot.sources[0].coverage,{selected:2,unavailable:1});
    assert.equal(readFileSync(filename,'utf8').includes(bad),false);
    badParent='malformed-parent';
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    snapshot=registry.snapshot();assert.equal(snapshot.status,'partial');
    assert.equal(snapshot.sessions.some(row=>row.sessionId===sid(bad)),false);
    assert.equal(readFileSync(filename,'utf8').includes('malformed-parent'),false);

    activeIds={[child]:{type:'running'}};
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'partial');assert.equal(snapshot.sessions.length,1);
    assert.equal(snapshot.sessions[0].parentSessionId,sid(missing));
    assert.equal(snapshot.sources[0].coverage,undefined);
    assert.deepEqual(snapshot.sources[0].parentCoverage,{candidates:1,observed:0,unavailable:1,omitted:0});
    parentFault='500';
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'partial');assert.equal(snapshot.sessions.length,1);
    assert.deepEqual(snapshot.sources[0].parentCoverage,{candidates:1,observed:0,unavailable:1,omitted:0});
    const beforeAuth=readFileSync(filename,'utf8');
    parentFault='401';
    await assert.rejects(observeOpenCode(root,address.port,credential));
    assert.equal(readFileSync(filename,'utf8'),beforeAuth);
    const published=readFileSync(filename,'utf8');
    for(const hidden of [child,missing,'malformed-parent'])assert(!published.includes(hidden),hidden);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('auto discovery keeps linked parent rows outside active selection when an active session is unavailable and retained', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-parent-coverage-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-PARENT-COVERAGE',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const child='ses_pcchild',peer='ses_pcpeer',parent='ses_pcparent';
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const started=Date.now()-10_000;
  let peerMissing=false;
  const requests:string[]=[];
  const server=createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:sourceAuto.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:{[child]:{type:'running'},[peer]:{type:'running'}}}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(id===child)return res.end(JSON.stringify({data:{id,parentID:parent,title:'private child title',time:{created:started,updated:started}}}));
    if(id===peer){
      if(peerMissing){res.statusCode=404;return res.end();}
      return res.end(JSON.stringify({data:{id,title:'private peer title',time:{created:started,updated:started}}}));
    }
    if(id===parent)return res.end(JSON.stringify({data:{id,parentID:'ses_pcgrandparent',
      title:'private parent title',time:{created:started,updated:started}}}));
    res.statusCode=404;return res.end();
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    assert.equal(await observeOpenCode(root,address.port,credential),3);
    let snapshot=registry.snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions.length,3);
    assert.deepEqual(snapshot.sources[0].parentCoverage,{candidates:1,observed:1,unavailable:0,omitted:0});
    const peerBefore=snapshot.sessions.find(row=>row.sessionId===sid(peer));
    assert.ok(peerBefore);
    peerMissing=true;
    assert.equal(await observeOpenCode(root,address.port,credential),2);
    snapshot=registry.snapshot();
    assert.equal(snapshot.status,'partial');
    assert.equal(snapshot.sessions.length,3);
    assert.deepEqual(snapshot.sources[0].coverage,{selected:2,unavailable:1});
    assert.deepEqual(snapshot.sources[0].parentCoverage,{candidates:1,observed:1,unavailable:0,omitted:0});
    assert.equal(snapshot.sessions.find(row=>row.sessionId===sid(child))?.effectiveState,'active');
    assert.equal(snapshot.sessions.find(row=>row.sessionId===sid(parent))?.effectiveState,'idle');
    const peerRetained=snapshot.sessions.find(row=>row.sessionId===sid(peer));
    assert.ok(peerRetained);assert.equal(peerRetained.effectiveState,'stale');
    assert.equal(peerRetained.revision,peerBefore.revision);assert.equal(peerRetained.heartbeatAt,peerBefore.heartbeatAt);
    const recorded=JSON.parse(readFileSync(filename,'utf8'));
    assert.deepEqual(recorded.coverage,{selected:2,unavailable:1,omittedSessionIds:[sid(peer)]});
    assert.deepEqual(recorded.parentCoverage,{candidates:1,observed:1,unavailable:0,omitted:0});
    assert.equal(new AgentRegistry(root).snapshot().status,'partial');
    const published=readFileSync(filename,'utf8');
    for(const hidden of [child,peer,parent,'ses_pcgrandparent','private child title','private peer title','private parent title'])
      assert(!published.includes(hidden),hidden);
    assert.equal(requests.includes(`/api/session/ses_pcgrandparent`),false);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('parentOnly rows preserve prior relation without revalidating or following their own parentID', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-parent-only-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-PARENT-ONLY',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const parent='ses_poparent',child='ses_pochild',grandOne='ses_pog1',grandTwo='ses_pog2';
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const started=Date.now()-10_000;
  let phase:1|2=1;
  const requests:string[]=[];
  const server=createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:sourceAuto.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:phase===1?
      {[parent]:{type:'running'}}:{[child]:{type:'running'}}}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(id===parent)return res.end(JSON.stringify({data:{id,parentID:phase===1?grandOne:grandTwo,
      model:{providerID:'fixture',id:'parentmodel'},tokens:{input:123456789,output:987654321},
      time:{created:started,updated:started}}}));
    if(id===child)return res.end(JSON.stringify({data:{id,parentID:parent,
      model:{providerID:'fixture',id:'childmodel'},tokens:{input:5,output:7},time:{created:started,updated:started}}}));
    if(id===grandOne)return res.end(JSON.stringify({data:{id,time:{created:started,updated:started}}}));
    res.statusCode=404;return res.end();
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    assert.equal(await observeOpenCode(root,address.port,credential),2);
    let snapshot=new AgentRegistry(root).snapshot();
    assert.equal(snapshot.status,'ok');
    assert.equal(snapshot.sessions.find(row=>row.sessionId===sid(parent))?.parentSessionId,sid(grandOne));
    requests.length=0;
    phase=2;
    assert.equal(await observeOpenCode(root,address.port,credential),2);
    snapshot=new AgentRegistry(root).snapshot();
    assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions.length,2);
    const parentRow=snapshot.sessions.find(row=>row.sessionId===sid(parent));
    const childRow=snapshot.sessions.find(row=>row.sessionId===sid(child));
    assert.ok(parentRow&&childRow);
    assert.equal(parentRow.effectiveState,'idle');assert.equal(parentRow.parentSessionId,sid(grandOne));
    assert.equal(parentRow.model,null);assert.equal(parentRow.usage,null);
    assert.equal(childRow.parentSessionId,sid(parent));
    assert.deepEqual(snapshot.sources[0].parentCoverage,{candidates:1,observed:1,unavailable:0,omitted:0});
    assert.deepEqual(new Set(requests),new Set(['GET /api/info','GET /api/session/active','GET /api/shell',
      `GET /api/session/${child}`,`GET /api/session/${parent}`]));
    const published=readFileSync(filename,'utf8');
    for(const hidden of [parent,child,grandOne,grandTwo,'parentmodel','123456789','987654321'])
      assert(!published.includes(hidden),hidden);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('auto discovery isolates a conflicting parentID while siblings continue and keeps total conflict fail-closed', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-parent-isolate-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-PARENT-ISOLATE',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const a='ses_pia',b='ses_pib',p1='ses_pip1',p2='ses_pip2';
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const started=Date.now()-10_000;
  let conflict=false,onlyA=false;
  const requests:string[]=[];
  const server=createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:sourceAuto.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:onlyA?
      {[a]:{type:'running'}}:{[a]:{type:'running'},[b]:{type:'running'}}}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(id===a)return res.end(JSON.stringify({data:{id,parentID:conflict?p2:p1,time:{created:started,updated:started}}}));
    if(id===b)return res.end(JSON.stringify({data:{id,time:{created:started,updated:started}}}));
    if(id===p1)return res.end(JSON.stringify({data:{id,time:{created:started,updated:started}}}));
    res.statusCode=404;return res.end();
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    assert.equal(await observeOpenCode(root,address.port,credential),3);
    assert.equal(registry.snapshot().status,'ok');
    requests.length=0;
    conflict=true;
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const snapshot=registry.snapshot();
    assert.equal(snapshot.status,'partial');
    assert.equal(snapshot.sessions.find(row=>row.sessionId===sid(a))?.effectiveState,'stale');
    assert.equal(snapshot.sessions.find(row=>row.sessionId===sid(b))?.effectiveState,'active');
    assert.deepEqual(snapshot.sources[0].coverage,{selected:2,unavailable:1});
    const recorded=JSON.parse(readFileSync(filename,'utf8'));
    assert.deepEqual(recorded.coverage,{selected:2,unavailable:1,omittedSessionIds:[sid(a)]});
    assert.equal(requests.includes(`GET /api/session/${p2}`),false);
    const afterPartial=readFileSync(filename,'utf8');
    onlyA=true;
    await assert.rejects(observeOpenCode(root,address.port,credential),(error:unknown)=>
      error instanceof OpenCodeParentConflictError&&error.code==='parent-conflict');
    assert.equal(readFileSync(filename,'utf8'),afterPartial);
    assert.equal(requests.includes(`GET /api/session/${p2}`),false);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('auto discovery keeps active sessions first and omits surplus linked parents without failing', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-parent-quota-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-PARENT-QUOTA',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const children=Array.from({length:63},(_,i)=>`ses_c${String(i).padStart(2,'0')}`);
  const parentOne='ses_parent0',parentTwo='ses_parent1';
  const started=Date.now()-10_000;
  const requests:string[]=[];
  const server=createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:sourceAuto.version}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:Object.fromEntries(children.map(id=>[id,{type:'running'}]))}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(id===children[0])return res.end(JSON.stringify({data:{id,parentID:parentOne,time:{created:started,updated:started}}}));
    if(id===children[1])return res.end(JSON.stringify({data:{id,parentID:parentTwo,time:{created:started,updated:started}}}));
    if(children.includes(id)||id===parentOne||id===parentTwo)return res.end(JSON.stringify({data:{id,time:{created:started,updated:started}}}));
    res.statusCode=404;return res.end();
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    assert.equal(await observeOpenCode(root,address.port,credential),64);
    const snapshot=new AgentRegistry(root).snapshot();
    assert.equal(snapshot.sessions.length,64);
    assert.equal(snapshot.sessions.filter(row=>row.effectiveState==='active').length,63);
    assert.equal(snapshot.sessions.some(row=>row.effectiveState==='idle'),true);
    assert.deepEqual(snapshot.sources[0].parentCoverage,{candidates:2,observed:1,unavailable:0,omitted:1});
    assert.equal(snapshot.sources[0].coverage,undefined);
    assert.equal(snapshot.status,'partial');
    assert.equal(requests.includes(`GET /api/session/${parentOne}`),true);
    assert.equal(requests.includes(`GET /api/session/${parentTwo}`),false);
    const published=JSON.parse(readFileSync(filename,'utf8'));
    assert.deepEqual(published.parentCoverage,{candidates:2,observed:1,unavailable:0,omitted:1});
    for(const hidden of [...children,parentOne,parentTwo])assert(!JSON.stringify(published).includes(hidden),hidden);
  }finally{
    await new Promise<void>((resolve)=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('auto discovery accepts valid version changes and enforces live retention, deterministic rows and active-session limit', async () => {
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
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const downgraded=readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8');
    assert.equal(JSON.parse(downgraded).version,sourceAuto.version);
    assert.equal(JSON.parse(downgraded).observedVersion,'2.6.6');
    version='unsupported';
    await assert.rejects(observeOpenCode(root,address.port,credential));
    assert.equal(readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8'),downgraded);
    version='2.6.7';
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const beforeRetention=readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8');
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[{...sourceAuto,retention:undefined}]}),{mode:0o600});
    await assert.rejects(observeOpenCode(root,address.port,credential),/retention/);
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    write({instanceId:sourceAuto.instanceId,sessions:[{openCodeSessionId:'ses_one',agentId:'AGENT-LEGACY',binding:null}]});
    await assert.rejects(observeOpenCode(root,address.port,credential),/retention/);
    assert.equal(readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8'),beforeRetention);
    write();
    const beforeManifestChange=JSON.parse(readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8'));
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[{...sourceAuto,version:'2.6.8'}]}),{mode:0o600});
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    const migratedManifest=JSON.parse(readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8'));
    assert.equal(migratedManifest.version,'2.6.8');
    assert.equal(migratedManifest.observedVersion,'2.6.7');
    assert.equal(migratedManifest.sequence,beforeManifestChange.sequence+1);
    assert.equal(migratedManifest.sessions[0].sessionId,beforeManifestChange.sessions[0].sessionId);
    assert.equal(migratedManifest.sessions[0].observedVersion,'2.6.7');
    const beforeInvalidManifest=readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8');
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[{...sourceAuto,version:'unsupported'}]}),{mode:0o600});
    await assert.rejects(observeOpenCode(root,address.port,credential));
    assert.equal(readFileSync(join(root,`${sourceAuto.instanceId}.json`),'utf8'),beforeInvalidManifest);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('sustained 64-session auto discovery with maximum data and hidden history stays bounded, fresh and monotonic beyond 32 cycles', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-sustain-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-SUSTAIN',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const ids=Array.from({length:64},(_,i)=>`ses_s${String(i).padStart(2,'0')}`);
  const started=Date.now()-5_000;
  const baseTime=new Date(started).toISOString();
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const aid=(id:string)=>'AGENT-'+createHash('sha256').update(`di-opencode-auto-agent-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const event=(revision:number,at: string,kind:'registered'|'heartbeat'|'state-changed')=>({revision,at,state:'active',kind,referenceId:null});
  const oldEvents=Array.from({length:3},(_,i)=>event(1001+i,baseTime,'state-changed'));
  const historyEvents=Array.from({length:32},(_,i)=>event(1000+i,baseTime,'state-changed'));
  const executionRef='REF-'+'R'.repeat(40);
  const legacySid=(id:string)=>'SESSION-'+createHash('sha256').update(`${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const currentRow=(id:string)=>({sessionId:sid(id),agentId:aid(id),binding:null,model:maxModel,
    executionStartedAt:baseTime,executionRef,
    startedAt:baseTime,heartbeatAt:baseTime,lastActivityAt:baseTime,state:'active',revision:1003,
    declaredCapabilities:['observe'],probedCapabilities:['observe'],usage:maxUsage,events:oldEvents});
  const history=Array.from({length:8},(_,i)=>({sessionId:legacySid(ids[i]),
    agentId:maxUniqueId('AGENT',`g${i}`),binding:maxBinding,model:maxModel,
    executionStartedAt:baseTime,executionRef,
    startedAt:baseTime,heartbeatAt:baseTime,lastActivityAt:baseTime,state:'active',revision:1031,
    declaredCapabilities:['observe'],probedCapabilities:['observe'],usage:maxUsage,events:historyEvents}));
  const historyIdentity=(row:Record<string,unknown>)=>{const rest={...row};delete rest.events;return rest;};
  const seed=JSON.stringify({schemaVersion:1,instanceId:sourceAuto.instanceId,adapter:sourceAuto.adapter,
    version:sourceAuto.version,sequence:1,observedAt:baseTime,kind:'snapshot',discovery:'active',history,
    sessions:ids.map(currentRow)});
  assert.ok(Buffer.byteLength(seed)<=OPENCODE_SNAPSHOT_BUDGET_BYTES);
  const server=createServer((req,res)=>{
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:'2.6.7'}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:Object.fromEntries(ids.map(id=>[id,{type:'running'}]))}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(!ids.includes(id)){res.statusCode=404;return res.end();}
    res.end(JSON.stringify({data:{id,...(id===ids[0]?{}:{parentID:ids[0]}),title:'private sustain title',time:{created:started,updated:started,busy:started},
      model:{providerID:'P'.repeat(63),id:'M'.repeat(63)},tokens:maxTokens}}));
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active',includeTitle:true}),{mode:0o600});
    writeFileSync(filename,seed,{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    assert.equal(registry.snapshot().status,'ok');
    const expectedHistory=new Map(history.map(row=>[row.sessionId,historyIdentity(row)]));
    let previousObserved=baseTime,sawStateChanged=false,sawTruncated=false;
    for(let revision=1004;revision<=1038;revision++){
      assert.equal(await observeOpenCode(root,address.port,credential),64);
      const encoded=readFileSync(filename);
      assert.ok(encoded.length<=OPENCODE_SNAPSHOT_BUDGET_BYTES,`cycle ${revision}`);
      const recorded=JSON.parse(encoded.toString('utf8'));
      assert.equal(recorded.sequence,revision-1002);assert.equal(recorded.discovery,'active');
      assert.equal(recorded.sessions.length,64);assert.equal(recorded.history.length,8);
      assert(recorded.observedAt>previousObserved);previousObserved=recorded.observedAt;
      assert.ok(Date.now()-Date.parse(recorded.observedAt)<5_000);
      for(const row of recorded.history){
        assert.deepEqual(historyIdentity(row),expectedHistory.get(row.sessionId));
        assert.deepEqual(row.events,historyEvents);
        assert.equal(row.events.at(-1).revision,1031);
      }
      for(const row of recorded.sessions){
        assert.equal(row.revision,revision);
        assert(row.events.length>=1&&row.events.length<=32);
        assert.equal(row.events.at(-1).revision,row.revision);
        assert.equal(row.events.at(-1).state,'active');
        if(row.events.some((event:{kind:string})=>event.kind==='state-changed'))sawStateChanged=true;
        if(row.events[0].revision>1&&row.events.length<row.revision)sawTruncated=true;
        for(let i=1;i<row.events.length;i++)assert.equal(row.events[i].revision,row.events[i-1].revision+1);
        assert.equal(row.binding,null);assert.equal(row.model,maxModel);
        assert.equal(row.observedTitle,'private sustain title');
        assert.equal(row.parentSessionId,row.sessionId===sid(ids[0])?undefined:sid(ids[0]));
        assert(row.executionRef&&row.executionStartedAt);
      }
      const snapshot=registry.snapshot();
      assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions.length,64);
      assert.equal(snapshot.sources[0].observedAt,recorded.observedAt);
      assert(snapshot.sessions.every(row=>row.effectiveState==='active'));
    }
    assert.equal(sawStateChanged,true);assert.equal(sawTruncated,true);

    const sourceExplicit={...sourceAuto};
    delete (sourceExplicit as {retention?:string}).retention;
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceExplicit]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({instanceId:sourceAuto.instanceId,
      sessions:history.map((row,i)=>({openCodeSessionId:ids[i],agentId:row.agentId,binding:row.binding}))}),{mode:0o600});
    assert.equal(await observeOpenCode(root,address.port,credential),8);
    const explicitRaw=readFileSync(filename);
    assert.ok(explicitRaw.length<=OPENCODE_SNAPSHOT_BUDGET_BYTES);
    const explicit=JSON.parse(explicitRaw.toString('utf8'));
    assert.equal(explicit.history,undefined);assert.equal(explicit.discovery,undefined);
    assert.equal(explicit.sessions.length,8);
    for(const row of explicit.sessions){
      assert.equal(row.revision,1032);assert.deepEqual(row.binding,maxBinding);
      assert(row.events.length>=1&&row.events.length<=32);
      assert.equal(row.events.at(-1).revision,1032);
    }
    const roundtrip=new AgentRegistry(root).snapshot();
    assert.equal(roundtrip.status,'ok');assert.equal(roundtrip.sessions.length,8);
    assert(roundtrip.sessions.every(row=>row.effectiveState==='active'&&row.revision===1032));
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('minimum payload with 64 max sessions and 8 max explicit history rows fits the 99 percent budget', () => {
  const at='2026-12-28T00:00:00.000Z';
  const executionRef='REF-'+'R'.repeat(40);
  const event=(revision:number)=>({revision,at,state:'active',kind:'state-changed',referenceId:null});
  const parentSessionId=maxUniqueId('SESSION','root');
  const maxRole='R'.repeat(64);
  const row=(sessionId:string,agentId:string,binding:unknown,events:unknown[])=>({
    sessionId,agentId,binding,observedRole:maxRole,parentSessionId,model:maxModel,executionStartedAt:at,executionRef,
    startedAt:at,heartbeatAt:at,lastActivityAt:at,state:'active',revision:9999,
    declaredCapabilities:['observe'],probedCapabilities:['observe'],usage:maxUsage,events
  });
  const history=Array.from({length:8},(_,i)=>row(maxUniqueId('SESSION',`f${i}`),maxUniqueId('AGENT',`h${i}`),maxBinding,
    Array.from({length:32},(_,j)=>event(9968+j))));
  const sessions=Array.from({length:64},(_,i)=>row(maxUniqueId('SESSION',`s${i}`),maxUniqueId('AGENT',`a${i}`),null,[event(9999)]));
  const payload=JSON.stringify({schemaVersion:1,instanceId:'INSTANCE-FLOOR',adapter:'opencode',version:'2.6.7',
    sequence:1,observedAt:at,kind:'snapshot',discovery:'active',history,sessions});
  assert.ok(Buffer.byteLength(payload)<=OPENCODE_SNAPSHOT_BUDGET_BYTES);
  assert.ok(Buffer.byteLength(payload)<AGENT_SNAPSHOT_MAX_BYTES);
});

test('explicit mode keeps maximum data bounded and fresh beyond 32 cycles', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-explicit-sustain-'));
  const credential=randomUUID();
  const sourceExplicit={instanceId:'INSTANCE-EXPLICIT-SUSTAIN',adapter:'opencode',version:'2.6.7',mode:'external'};
  const filename=join(root,`${sourceExplicit.instanceId}.json`);
  const ids=Array.from({length:8},(_,i)=>`ses_e${i}`);
  const started=Date.now()-5_000;
  const selected=ids.map((id,i)=>({openCodeSessionId:id,agentId:maxUniqueId('AGENT',`e${i}`),binding:maxBinding}));
  const server=createServer((req,res)=>{
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:'2.6.7'}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:Object.fromEntries(ids.map(id=>[id,{type:'running'}]))}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(!ids.includes(id)){res.statusCode=404;return res.end();}
    res.end(JSON.stringify({data:{id,title:'private explicit title',time:{created:started,updated:started,busy:started},
      model:{providerID:'P'.repeat(63),id:'M'.repeat(63)},tokens:maxTokens}}));
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceExplicit]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({instanceId:sourceExplicit.instanceId,sessions:selected}),{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    for(let revision=1;revision<=35;revision++){
      assert.equal(await observeOpenCode(root,address.port,credential),8);
      const encoded=readFileSync(filename);
      assert.ok(encoded.length<=OPENCODE_SNAPSHOT_BUDGET_BYTES);
      const recorded=JSON.parse(encoded.toString('utf8'));
      assert.equal(recorded.sessions.length,8);assert.equal(recorded.history,undefined);
      for(const row of recorded.sessions){
        assert.equal(row.revision,revision);assert.deepEqual(row.binding,maxBinding);
        assert(row.events.length>=1&&row.events.length<=32);
        assert.equal(row.events.at(-1).revision,revision);
        assert(row.executionRef&&row.executionStartedAt);
      }
      const snapshot=registry.snapshot();
      assert.equal(snapshot.status,'ok');assert.equal(snapshot.sessions.length,8);
      assert(snapshot.sessions.every(row=>row.effectiveState==='active'&&row.binding!==null));
      assert.ok(Date.now()-Date.parse(snapshot.sources[0].observedAt!)<5_000);
    }
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('snapshot minimal payload over limit fails with typed reason, preserves last valid observation and recovers when active set shrinks', async () => {
  const root=mkdtempSync(join(tmpdir(),'di-opencode-typed-limit-'));
  const credential=randomUUID();
  const sourceAuto={instanceId:'INSTANCE-TYPED-LIMIT',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
  const filename=join(root,`${sourceAuto.instanceId}.json`);
  const ids=Array.from({length:64},(_,i)=>`ses_l${String(i).padStart(2,'0')}`);
  const started=Date.now()-5_000;
  const baseTime=new Date(started).toISOString();
  let activeIds=ids;
  const sid=(id:string)=>'SESSION-'+createHash('sha256').update(`di-opencode-auto-session-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const aid=(id:string)=>'AGENT-'+createHash('sha256').update(`di-opencode-auto-agent-v1\0${sourceAuto.instanceId}:${id}`).digest('hex').slice(0,40).toUpperCase();
  const question=(row:number,index:number)=>({id:maxUniqueId('QUESTION',`${row}-${index}`),revision:1,kind:'ordinary',
    prompt:'p'.repeat(280),options:Array.from({length:6},(_,option)=>({id:maxUniqueId('OPTION',`${row}-${index}-${option}`),label:'l'.repeat(80)})),
    allowText:true,createdAt:baseTime,expiresAt:new Date(Date.parse(baseTime)+600_000).toISOString(),state:'pending'});
  const historyRow=(i:number)=>({sessionId:maxUniqueId('SESSION',`q${i}`),agentId:maxUniqueId('AGENT',`r${i}`),
    binding:maxBinding,model:maxModel,startedAt:baseTime,heartbeatAt:baseTime,lastActivityAt:baseTime,
    state:'active',revision:1,declaredCapabilities:['observe','questions'],probedCapabilities:['observe'],
    usage:maxUsage,questions:Array.from({length:8},(_,q)=>question(i,q)),
    events:[{revision:1,at:baseTime,state:'active',kind:'registered',referenceId:null}]});
  const currentRow=(id:string,events:number)=>({sessionId:sid(id),agentId:aid(id),binding:null,model:maxModel,
    startedAt:baseTime,heartbeatAt:baseTime,lastActivityAt:baseTime,state:'active',revision:events,
    declaredCapabilities:['observe'],probedCapabilities:['observe'],usage:maxUsage,
    events:Array.from({length:events},(_,index)=>({revision:index+1,at:baseTime,state:'active',
      kind:index===0?'registered':'heartbeat',referenceId:null}))});
  const previousFor=(count:number)=>JSON.stringify({schemaVersion:1,instanceId:sourceAuto.instanceId,adapter:sourceAuto.adapter,
    version:sourceAuto.version,sequence:1,observedAt:baseTime,kind:'snapshot',discovery:'active',
    history:Array.from({length:count},(_,i)=>historyRow(i)),sessions:[currentRow(ids[0],1)]});
  let historyCount=0;
  for(let count=1;count<=64;count++){
    if(Buffer.byteLength(previousFor(count))<=AGENT_SNAPSHOT_MAX_BYTES-8_000) historyCount=count;
  }
  assert.ok(historyCount>=1);
  const previous=previousFor(historyCount);
  assert.ok(Buffer.byteLength(previous)+64*1_200>AGENT_SNAPSHOT_MAX_BYTES);
  const server=createServer((req,res)=>{
    if(req.headers.authorization!==`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`){res.statusCode=401;return res.end();}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info')return res.end(JSON.stringify({version:'2.6.7'}));
    if(req.url==='/api/session/active')return res.end(JSON.stringify({data:Object.fromEntries(activeIds.map(id=>[id,{type:'running'}]))}));
    if(req.url==='/api/shell')return res.end(JSON.stringify({data:[]}));
    const id=req.url?.split('/').at(-1)??'';
    if(!ids.includes(id)){res.statusCode=404;return res.end();}
    res.end(JSON.stringify({data:{id,title:'private typed title',time:{created:started,updated:started,busy:started},
      model:{providerID:'P'.repeat(63),id:'M'.repeat(63)},tokens:maxTokens}}));
  });
  try{
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[sourceAuto]}),{mode:0o600});
    writeFileSync(join(root,'opencode-observer.json'),JSON.stringify({schemaVersion:2,instanceId:sourceAuto.instanceId,discovery:'active'}),{mode:0o600});
    writeFileSync(filename,previous,{mode:0o600});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const registry=new AgentRegistry(root);
    assert.equal(registry.snapshot().status,'ok');assert.equal(registry.snapshot().sessions.length,1);
    await assert.rejects(observeOpenCode(root,address.port,credential),(error:unknown)=>
      error instanceof OpenCodeSnapshotSizeLimitExceeded&&error.code==='snapshot-size-limit'&&
      error.reason==='minimal-payload-exceeds-limit');
    await assert.rejects(promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'opencode-observer-cli.ts'),
      '--execute','--port',String(address.port)],{cwd:resolve(__dirname,'..'),timeout:12000,
      env:{PATH:process.env.PATH,HOME:process.env.HOME,DI_AGENT_REGISTRY_DIR:root,['OPENCODE_SERVER_PASSWORD']:credential}}),(error:unknown)=>{
      const e=error as {code?:number;stderr?:string};
      try{return e.code===1&&JSON.stringify(JSON.parse(e.stderr?.trim()??''))===JSON.stringify({status:'unavailable',reason:'snapshot-size-limit'});}
      catch{return false;}
    });
    assert.equal(readFileSync(filename,'utf8'),previous);
    assert.equal(registry.snapshot().status,'ok');assert.equal(registry.snapshot().sessions.length,1);
    activeIds=[ids[0]];
    assert.equal(await observeOpenCode(root,address.port,credential),1);
    assert(Buffer.byteLength(readFileSync(filename))<=OPENCODE_SNAPSHOT_BUDGET_BYTES);
    const recovered=new AgentRegistry(root).snapshot();
    assert.equal(recovered.status,'ok');assert.equal(recovered.sessions.length,1);
    assert.equal(recovered.sessions[0].effectiveState,'active');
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
  let version=source.version;
  const server=createServer((req,res)=>{
    calls.push(`${req.method} ${req.url}`);
    assert.equal(req.headers.authorization,`Basic ${Buffer.from(`opencode:${key}`).toString('base64')}`);
    res.setHeader('content-type','application/json');
    if(req.url==='/api/info') return res.end(JSON.stringify({version,pid:process.pid}));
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
    assert.equal(JSON.parse(before).version,source.version);
    assert.doesNotMatch(before,/private fixture|ses_fixture/);assert(!before.includes(key));
    calls.length=0;
    version='2.7.0';
    const upgraded=await invoke(identity);
    assert.deepEqual(JSON.parse(upgraded.stdout),{status:'observed',sessions:1});
    const afterUpgrade=readFileSync(join(root,`${source.instanceId}.json`),'utf8');
    assert.equal(JSON.parse(afterUpgrade).version,source.version);
    assert.equal(JSON.parse(afterUpgrade).observedVersion,'2.7.0');
    assert.equal(JSON.parse(afterUpgrade).sequence,2);
    assert.doesNotMatch(afterUpgrade,/private fixture|ses_fixture/);assert(!afterUpgrade.includes(key));
    calls.length=0;
    await assert.rejects(invoke({...identity,started:'0'}));
    assert.deepEqual(calls,[]);
    assert.equal(readFileSync(join(root,`${source.instanceId}.json`),'utf8'),afterUpgrade);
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
  let malformedAfterStop=false, lostReply=false, holdCompletionLock=false, changeRevision=false, revokeSelection=false, badVersion=false, changedServiceVersion=false;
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
    if(req.url==='/api/info')return res.end(JSON.stringify({version:badVersion?'unsupported':changedServiceVersion?'2.7.0':source.version}));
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
    changedServiceVersion=true;assert.equal((await send(request)).status,409);changedServiceVersion=false;
    assert.deepEqual(new OpenCodeInterruptJournal(root).snapshot(),[]);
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

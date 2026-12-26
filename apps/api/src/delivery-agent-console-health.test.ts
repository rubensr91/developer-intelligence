import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { AgentConsoleHealth } from './delivery/agent-console-health';
import { receiveRelayFixture, startRelayFixture } from './delivery/relay';
import { projectRelayConversationHistory } from './delivery/relay-conversation-history';
import { writeRelayConversationHistory } from './delivery/relay-conversation-history-store';

const baseEnv={RADAR_SOURCES:'none',JOBS_LEVER_SOURCES:'none',JOBS_PUBLIC_SOURCES:'none',AI_PROVIDER:'none',DATABASE_URL:''};
const exampleCredential=createHash('sha256').update('synthetic console health test').digest('hex');
const auth='Basic '+Buffer.from('operator:'+exampleCredential).toString('base64');
const authEnv={DI_AUTH_MODE:'single-user',DI_AUTH_PASSWORD:exampleCredential};
const external={instanceId:'INSTANCE-PRIVATE-TEST',adapter:'opencode',version:'2.6.6',mode:'external'};
const fixture={instanceId:'INSTANCE-FIXTURE-TEST',adapter:'fixture',version:'1',mode:'fixture'};
const binding={schemaVersion:1,mailboxId:'MAILBOX-TEST',repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1};
const nowISO=()=>new Date().toISOString();
const oldISO=()=>new Date(Date.now()-240000).toISOString();
function session(id:string,state:'active'|'idle',at:string) {
  return {sessionId:'SESSION-'+id,agentId:'AGENT-'+id,binding:null,model:'fixture-model',
    startedAt:at,heartbeatAt:at,lastActivityAt:at,state,revision:1,declaredCapabilities:['observe'],probedCapabilities:['observe'],
    usage:null,events:[{revision:1,at,state,kind:'registered',referenceId:null}]};
}
function storeSource(dir:string,source:typeof external,at:string,sessions:unknown[]) {
  writeFileSync(join(dir,source.instanceId+'.json'),JSON.stringify({
    schemaVersion:1,instanceId:source.instanceId,adapter:source.adapter,version:source.version,sequence:1,observedAt:at,kind:'snapshot',sessions
  }),{mode:0o600});
}
function storeHistory(dir:string,at:string) {
  const message={schemaVersion:1,mailboxId:binding.mailboxId,sessionId:binding.sessionId,taskId:binding.taskId,runId:binding.runId,attempt:1,
    messageId:'MSG-PRIVATE-FIXTURE',sender:'dot',receiver:'agent',kind:'question',text:'fixture private text',
    createdAt:at,expiresAt:new Date(Date.parse(at)+60000).toISOString()};
  const ledger=receiveRelayFixture(startRelayFixture(binding),{source:'synthetic-fixture',repositoryId:binding.repositoryId,
    visibility:'private',pullRequestNumber:2,pullRequestState:'open',commentId:'1',principalId:'11',createdAt:at,updatedAt:at,body:JSON.stringify(message)},at).state;
  writeRelayConversationHistory(dir,process.cwd(),{schemaVersion:1,kind:'relay-conversation-history-snapshot',state:'observed',
    checkedAt:at,reportedSource:'synthetic-http-fixture',history:projectRelayConversationHistory(ledger,at,0),readOnly:true,executionAuthorized:false});
}

test('actual AppModule summary is local and distinguishes missing configuration from a healthy empty source',async()=>{
  const app=await NestFactory.create(AppModule.register({pool:null,env:baseEnv}),{logger:false,bodyParser:false});
  try {
    await app.listen(0,'127.0.0.1');
    const url=await app.getUrl()+'/api/agents/health';
    const response=await fetch(url);assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    const body=await response.json();assert.equal(body.status,'local');assert.equal(body.registry.status,'not-configured');
    assert.equal(body.registry.sources.total,0);assert.equal(body.history.status,'not-configured');assert.equal(body.history.messageCount,null);
    assert.equal(body.executionAuthorized,false);assert.equal(body.readOnly,true);
    assert.equal((await fetch(url,{headers:{Origin:'https://outside.invalid'}})).status,403);
    assert.notEqual((await fetch(url,{method:'POST'})).status,200);
  } finally {await app.close();}
  const registryDir=mkdtempSync(join(tmpdir(),'di-console-empty-'));
  const historyDir=mkdtempSync(join(tmpdir(),'di-console-empty-history-'));
  writeFileSync(join(registryDir,'registry.json'),JSON.stringify({schemaVersion:1,sources:[]}),{mode:0o600});
  const empty=await NestFactory.create(AppModule.register({pool:null,env:{...baseEnv,DI_AGENT_REGISTRY_DIR:registryDir,DI_RELAY_HISTORY_DIR:historyDir}}),{logger:false,bodyParser:false});
  try {
    await empty.listen(0,'127.0.0.1');
    const body=await fetch(await empty.getUrl()+'/api/agents/health').then(r=>r.json());
    assert.equal(body.registry.status,'ok');assert.equal(body.registry.external.total,0);
    assert.equal(body.history.status,'not-recorded');assert.equal(body.history.messageCount,null);
  }finally{await empty.close();rmSync(registryDir,{recursive:true,force:true});rmSync(historyDir,{recursive:true,force:true});}
});

test('guarded summary counts actual reader states, not stale activity, and never returns private records',async()=>{
  const registryDir=mkdtempSync(join(tmpdir(),'di-console-registry-'));
  const historyDir=mkdtempSync(join(tmpdir(),'di-console-history-'));
  let app:Awaited<ReturnType<typeof NestFactory.create>>|undefined;
  try {
    writeFileSync(join(registryDir,'registry.json'),JSON.stringify({schemaVersion:1,sources:[external,fixture]}),{mode:0o600});
    const fresh=nowISO(),old=oldISO();
    storeSource(registryDir,external,fresh,[session('PRIVATE-A','active',fresh),session('PRIVATE-B','idle',fresh)]);
    storeSource(registryDir,fixture,old,[session('PRIVATE-FIXTURE','active',old)]);
    storeHistory(historyDir,fresh);
    app=await NestFactory.create(AppModule.register({pool:null,env:{...baseEnv,...authEnv,
      DI_AGENT_REGISTRY_DIR:registryDir,DI_RELAY_HISTORY_DIR:historyDir}}),{logger:false,bodyParser:false});
    await app.listen(0,'127.0.0.1');const url=await app.getUrl()+'/api/agents/health';
    assert.equal((await fetch(url)).status,401);
    const ok=await fetch(url+'?path=private-file',{headers:{Authorization:auth}});
    assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store');
    const body=await ok.json();
    assert.equal(body.registry.status,'partial');assert.deepEqual(body.registry.sources,{total:2,observed:1,stale:1,unknown:0});
    assert.equal(body.registry.external.total,2);assert.equal(body.registry.external.byState.active,1);assert.equal(body.registry.external.byState.idle,1);
    assert.equal(body.registry.fixture.total,1);assert.equal(body.registry.fixture.byState.active,0);assert.equal(body.registry.fixture.byState.stale,1);
    assert.equal(body.history.status,'fresh');assert.equal(body.history.source,'synthetic-http-fixture');assert.equal(body.history.messageCount,1);
    const serialized=JSON.stringify(body);
    for(const secret of [registryDir,historyDir,'PRIVATE-A','PRIVATE-B','PRIVATE-FIXTURE','fixture private text','MSG-PRIVATE-FIXTURE','fixture-model','private-file'])
      assert(!serialized.includes(secret));
    assert.equal((await fetch(url,{headers:{Authorization:auth,Origin:'https://outside.invalid'}})).status,403);
    assert.notEqual((await fetch(url,{method:'POST',headers:{Authorization:auth}})).status,200);
    rmSync(join(registryDir,external.instanceId+'.json'));
    storeHistory(historyDir,old);
    const degraded=await fetch(url,{headers:{Authorization:auth}}).then(r=>r.json());
    assert.equal(degraded.registry.status,'unavailable');assert.equal(degraded.registry.external.byState.active,0);assert.equal(degraded.registry.external.byState.unknown,2);
    assert.equal(degraded.history.status,'stale');assert.equal(degraded.history.messageCount,1);
    rmSync(join(historyDir,'di-relay-conversation-history.json'));
    const missing=await fetch(url,{headers:{Authorization:auth}}).then(r=>r.json());
    assert.equal(missing.history.status,'not-recorded');assert.equal(missing.history.messageCount,null);assert.equal(missing.history.source,null);
    writeFileSync(join(historyDir,'di-relay-conversation-history.json'),'{"bad":"fixture private text"}',{mode:0o600});
    const invalid=await fetch(url,{headers:{Authorization:auth}}).then(r=>r.json());
    assert.equal(invalid.history.status,'unavailable');assert.equal(invalid.history.messageCount,null);
    assert(!JSON.stringify(invalid).includes('fixture private text'));
  }finally{if(app)await app.close();rmSync(registryDir,{recursive:true,force:true});rmSync(historyDir,{recursive:true,force:true});}
});

test('remote deployment returns disabled without invoking readers, even when authenticated',async()=>{
  const fail=()=>{throw Error('must not inspect local registry or history');};
  assert.deepEqual(new AgentConsoleHealth({snapshot:fail},{snapshot:fail},false).snapshot(),{
    schemaVersion:1,readOnly:true,executionAuthorized:false,status:'remote-disabled',registry:null,history:null
  });
  const app=await NestFactory.create(AppModule.register({pool:null,env:{...baseEnv,...authEnv,DI_HTTPS_ORIGIN:'https://di.example.invalid'}}),{logger:false,bodyParser:false});
  try {
    await app.listen(0,'127.0.0.1');const url=await app.getUrl()+'/api/agents/health';
    assert.equal((await fetch(url)).status,401);
    const ok=await fetch(url,{headers:{Authorization:auth}});assert.equal(ok.status,200);
    assert.deepEqual(await ok.json(),{schemaVersion:1,readOnly:true,executionAuthorized:false,status:'remote-disabled',registry:null,history:null});
  }finally{await app.close();}
});

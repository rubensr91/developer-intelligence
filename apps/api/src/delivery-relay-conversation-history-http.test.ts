import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { NestFactory } from '@nestjs/core';
import { RelayConversationHistoryModule,createRelayHistoryReader } from './delivery/relay-conversation-history-http';
import { writeRelayConversationHistory } from './delivery/relay-conversation-history-store';
import { projectRelayConversationHistory } from './delivery/relay-conversation-history';
import { startRelayFixture } from './delivery/relay';
const now=new Date('2026-01-01T10:00:00.000Z'),clock=()=>now;
const binding={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const exampleCredential=createHash('sha256').update('synthetic private history HTTP test').digest('hex');
const auth='Basic '+Buffer.from('operator:'+exampleCredential).toString('base64');
const snapshot={schemaVersion:1,kind:'relay-conversation-history-snapshot',state:'observed',checkedAt:now.toISOString(),reportedSource:'synthetic-http-fixture',
 history:projectRelayConversationHistory(startRelayFixture(binding),now.toISOString(),0),readOnly:true,executionAuthorized:false};
test('real guarded loopback HTTP exposes only private fixture snapshot, no-store, no writes or query path',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'di-history-http-')),root=mkdtempSync(join(tmpdir(),'di-history-http-root-'));t.after(()=>{rmSync(dir,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});});
 writeRelayConversationHistory(dir,root,snapshot);
 const app=await NestFactory.create(RelayConversationHistoryModule.register({DI_RELAY_HISTORY_DIR:dir},root,clock),{logger:false,bodyParser:false});
 try{
  await app.listen(0,'127.0.0.1');const url=await app.getUrl()+'/api/agents/relay-history';
  const ok=await fetch(url+'?path=private-file');assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store');
  const body=await ok.json();assert.equal(body.status,'fresh');assert.equal(body.snapshot.reportedSource,'synthetic-http-fixture');assert.equal(body.readOnly,true);assert.equal(body.executionAuthorized,false);assert.equal(body.checkedAt,now.toISOString());
  assert(!JSON.stringify(body).includes(dir));assert(!JSON.stringify(body).includes('private-file'));
  assert.equal((await fetch(url,{headers:{Origin:'https://outside.example'}})).status,403);
  assert.notEqual((await fetch(url,{method:'POST'})).status,200);
 }finally{await app.close();}
});
test('single-user HTTP still requires authentication; configured HTTPS origin disables private history',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'di-history-auth-')),root=mkdtempSync(join(tmpdir(),'di-history-auth-root-'));t.after(()=>{rmSync(dir,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});});
 writeRelayConversationHistory(dir,root,snapshot);const env={DI_RELAY_HISTORY_DIR:dir,DI_AUTH_MODE:'single-user',DI_AUTH_PASSWORD:exampleCredential};
 const app=await NestFactory.create(RelayConversationHistoryModule.register(env,root,clock),{logger:false,bodyParser:false});
 try{
  await app.listen(0,'127.0.0.1');const url=await app.getUrl()+'/api/agents/relay-history';
  assert.equal((await fetch(url)).status,401);const success=await fetch(url,{headers:{Authorization:auth}});assert.equal(success.status,200);assert.equal((await success.json()).status,'fresh');
 }finally{await app.close();}
 const remote=createRelayHistoryReader({...env,DI_HTTPS_ORIGIN:'https://di.example.invalid'},root,clock);
 assert.equal(remote.snapshot().status,'not-configured');assert.equal(remote.snapshot().snapshot,null);
 const absent=createRelayHistoryReader({},root,clock);assert.equal(absent.snapshot().status,'not-configured');
});

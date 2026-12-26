import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRelayConversationObserver,collectRelayConversationHistory } from './delivery/relay-conversation-history-observer';
import { readRelayConversationHistory } from './delivery/relay-conversation-history-store';
import { GitHubRelayTransientError,type GitHubRelayWire } from './delivery/relay-github';
const pem=Buffer.from(generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'}));
const now='2026-01-03T10:00:00.000Z',expires='2026-01-03T11:00:00.000Z',historical='2026-01-01T10:00:00.000Z',end='2026-01-01T10:10:00.000Z';
const clock=()=>new Date(now);
const binding={schemaVersion:1,mailboxId:'MAILBOX-TEST',repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1};
const cfg={schemaVersion:1,repository:'fixture/private-mailbox',appId:'55',appSlug:'fixture-agent',installationId:'77',binding};
const refs={baseRef:'relay/base',headRef:'relay/history'};
const base={schemaVersion:1,mailboxId:binding.mailboxId,sessionId:binding.sessionId,taskId:binding.taskId,runId:binding.runId,attempt:1,createdAt:historical,expiresAt:end};
const q={...base,kind:'question',messageId:'MSG-Q',sender:'dot',receiver:'agent',text:'¿Lista la revisión?'};
const a={...base,kind:'response',messageId:'MSG-A',sender:'agent',receiver:'dot',replyTo:'MSG-Q',text:'Lista.'};
function harness(overrides:{publicRepo?:boolean;wrongBot?:boolean;broaderToken?:boolean;wrongRef?:boolean;notDraft?:boolean;morePages?:boolean;privacyChanges?:boolean}={}){
 const repo={id:101,private:!overrides.publicRepo,visibility:overrides.publicRepo?'public':'private',full_name:'fixture/private-mailbox'};
 const dot={id:11,login:'fixture-dot',type:'User'},bot={id:22,login:'fixture-agent[bot]',type:'Bot'};
 const comments=[{id:1,user:dot,created_at:historical,updated_at:historical,body:JSON.stringify(q)},{id:2,user:bot,created_at:historical,updated_at:historical,body:JSON.stringify(a)}];
 const calls:string[]=[];let readComments=false;
 const wire:GitHubRelayWire=async req=>{
  calls.push(req.method+' '+req.path);let response:unknown;
  if(req.path==='/app')response={id:55,slug:'fixture-agent'};
  else if(req.path==='/app/installations/77/access_tokens'){
   assert.deepEqual(req.body,{repository_ids:[101],permissions:{pull_requests:'read'}});
   response={token:['synthetic','read','credential'].join('-'),expires_at:expires,
    permissions:{pull_requests:overrides.broaderToken?'write':'read',metadata:'read'}};
  }else if(req.path==='/installation/repositories?per_page=100&page=1')response={total_count:1,repositories:[repo]};
  else if(req.path==='/users/fixture-agent%5Bbot%5D')response={...bot,id:overrides.wrongBot?11:22};
  else if(req.path==='/repos/fixture/private-mailbox')response=readComments&&overrides.privacyChanges?{...repo,private:false,visibility:'public'}:repo;
  else if(req.path==='/repos/fixture/private-mailbox/pulls/2')response={number:2,state:'open',merged:false,draft:!overrides.notDraft,base:{repo,ref:refs.baseRef},head:{repo,ref:overrides.wrongRef?'wrong/ref':refs.headRef}};
  else if(req.path==='/repos/fixture/private-mailbox/issues/2/comments?per_page=100&page=1'){readComments=true;return {body:[...comments],hasMore:!!overrides.morePages};}
  else throw Error('unexpected fixture request');
  return {body:response,hasMore:false};
 };
 return{observer:createRelayConversationObserver(cfg,refs,pem,{wire,clock}),calls,comments};
}
test('downscoped real-wire contract reads bidirectional historical records, only auth POST and no delivery',async()=>{
 const h=harness(),snapshot=await h.observer.read();
 assert(snapshot.state==='observed');assert.equal(snapshot.reportedSource,'synthetic-http-fixture');
 assert.equal(snapshot.history.entries.length,2);assert.equal(snapshot.history.entries[0].freshness,'expired');assert.equal(snapshot.history.entries[0].answeredBy,'MSG-A');
 assert.equal(snapshot.history.providerIdentityVerified,false);assert.equal(snapshot.executionAuthorized,false);
 await h.observer.read();
 assert.deepEqual(h.calls.filter(c=>c.startsWith('POST')),['POST /app/installations/77/access_tokens']);
 assert(!h.calls.some(c=>c.startsWith('POST /repos/')));
});
test('refuse public or changed mailbox, wrong bot, draft/ref mismatch, broader token and pagination',async()=>{
 for(const flags of [{publicRepo:true},{wrongBot:true},{broaderToken:true},{wrongRef:true},{notDraft:true},{morePages:true},{privacyChanges:true}]){
  const h=harness(flags);await assert.rejects(h.observer.read(),/unverified/);
  assert(!h.calls.some(c=>c.startsWith('POST /repos/')));
 }
 assert.throws(()=>createRelayConversationObserver(cfg,{baseRef:refs.baseRef,headRef:'../outside'},pem));
});
test('edited or mismatched principal ignored; duplicate bound message invalidates history',async()=>{
 const h=harness();h.comments[1].updated_at='2026-01-01T10:00:01.000Z';
 let snapshot=await h.observer.read();assert(snapshot.state==='observed');assert.equal(snapshot.history.entries.length,1);assert.equal(snapshot.history.ignored,1);
 h.comments[1].updated_at=historical;h.comments[1].user={id:11,login:'fixture-dot',type:'User'};
 snapshot=await h.observer.read();assert(snapshot.state==='observed');assert.equal(snapshot.history.entries.length,1);
 h.comments.push({...h.comments[0],id:99});await assert.rejects(h.observer.read(),/unverified/);
});
test('watch keeps last historical snapshot on clean stop, clears it on verification failure; retry bounded',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'di-observer-')),root=mkdtempSync(join(tmpdir(),'di-observer-root-'));t.after(()=>{rmSync(dir,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});});
 const good=await harness().observer.read();const controller=new AbortController();
 const result=await collectRelayConversationHistory(dir,root,{read:async()=>good},controller.signal,{clock,watch:true,delay:async()=>controller.abort()});
 assert.equal(result.state,'stopped');const retained=readRelayConversationHistory(dir,root,clock());assert.equal(retained.status,'stopped');assert.equal(retained.snapshot?.history?.entries.length,2);
 const controller2=new AbortController();let calls=0;
 await assert.rejects(collectRelayConversationHistory(dir,root,{read:async()=>{calls++;throw Error('wrong scope');}},controller2.signal,{clock,watch:true,delay:async()=>{throw Error('must not retry');}}));assert.equal(calls,1);assert.equal(readRelayConversationHistory(dir,root,clock()).snapshot?.history,null);
 const delays:number[]=[];calls=0;
 await assert.rejects(collectRelayConversationHistory(dir,root,{read:async()=>{calls++;throw new GitHubRelayTransientError();}},controller2.signal,{clock,watch:true,delay:async(_sig,ms)=>{delays.push(ms);}}));
 assert.deepEqual(delays,[60000,120000,240000]);assert.equal(calls,4);
});
test('local observer CLI is preview-only by default and needs scope + execute',()=>{
 const cli=(args:string[])=>spawnSync(process.execPath,['--import','tsx','src/relay-conversation-history-cli.ts',...args],{cwd:process.cwd(),encoding:'utf8'});
 const help=cli([]);assert.equal(help.status,0);assert.equal(JSON.parse(help.stdout).readOnly,true);
 assert.equal(cli(['--config','/not-present','--history-dir','/not-present','--execute']).status,1);
 assert.equal(cli(['--config','/not-present','--history-dir','/not-present','--base-ref',refs.baseRef,'--head-ref',refs.headRef]).status,1);
});

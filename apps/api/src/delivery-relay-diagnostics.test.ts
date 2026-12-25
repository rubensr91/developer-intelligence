import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRelayEnvelope, receiveRelayFixture, startRelayFixture } from './delivery/relay';
import { parseDiagnosticReport, diagnosticStatusProjection } from './delivery/relay-diagnostics';
const createdAt='2026-01-01T10:00:00.000Z',expiresAt='2026-01-01T10:10:00.000Z';
const b={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const report={schemaVersion:1,mode:'di-local-diagnostics',observedAt:createdAt,node:'24.24.0',nodeCompatible:true,checkout:{sha:null,trackedChanges:'unknown'},dependencies:{managerExpected:'10.28.0',managerInstalled:null,lock:'missing',files:{pdfjs:'missing',angular:'missing',angularCli:'missing',nest:'missing',tsx:'missing'}},configurationPresence:{privateConfigSelected:false,authModeConfigured:false,databaseConfigured:false},loopback:{api:'not-listening',web:'not-listening',proxy:'not-listening'},logs:{api:{status:'not-recorded'},web:{status:'not-recorded'}},executionAuthorized:false,externalNetworkUsed:false,rawLogsIncluded:false};
const common={schemaVersion:2,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:1,createdAt,expiresAt};
const q={...common,kind:'diagnostic-request',sender:'dot',receiver:'agent',messageId:'MSG-REQ',request:'di-health'};
const r={...common,kind:'diagnostic-result',sender:'agent',receiver:'dot',messageId:'MSG-RESULT',replyTo:'MSG-REQ',report,expectedServices:['api','web']};
const s={...common,kind:'diagnostic-status',sender:'agent',receiver:'dot',messageId:'MSG-STATUS',report,expectedServices:['api','web']};
const obs=(m:typeof q|typeof r|typeof s,commentId='1')=>({source:'synthetic-fixture',repositoryId:'101',visibility:'private',pullRequestNumber:2,pullRequestState:'open',commentId,principalId:m.sender==='dot'?'11':'22',createdAt,updatedAt:createdAt,body:JSON.stringify(m)});
test('closed typed diagnostic request/result and status; no command or text, correlated identity and replay',()=>{
 let ledger=startRelayFixture(b);assert.throws(()=>receiveRelayFixture(ledger,obs(r),createdAt));ledger=receiveRelayFixture(ledger,obs(q),createdAt).state;ledger=receiveRelayFixture(ledger,obs(r,'2'),createdAt).state;ledger=receiveRelayFixture(ledger,obs(s,'3'),createdAt).state;assert.equal(ledger.records.length,3);assert.throws(()=>receiveRelayFixture(ledger,obs({...r,messageId:'MSG-REPLAY'},'4'),createdAt));
 for(const x of [{...q,command:'arbitrary'},{...q,schemaVersion:1},{...q,request:'filesystem'},{...q,expiresAt:'2026-01-01T11:00:00.000Z'},{...r,report:{...report,rawLogs:'private fixture'}},{...r,report:{...report,checkout:{...report.checkout,sha:'a/path'}}},{...s,sender:'dot',receiver:'agent'}])assert.throws(()=>parseRelayEnvelope(JSON.stringify(x)));
 assert.throws(()=>receiveRelayFixture(startRelayFixture(b),{...obs(q),principalId:'22'},createdAt));assert.throws(()=>receiveRelayFixture(startRelayFixture(b),obs(q),expiresAt));
 assert.equal(parseDiagnosticReport(report).rawLogsIncluded,false);assert.deepEqual(diagnosticStatusProjection(report,['web','api']),diagnosticStatusProjection({...report,observedAt:'2026-01-01T10:01:00.000Z'},['api','web']));
});

test('provider transport separates diagnostic opt-in from ordinary MCP and verifies exact reply scope',async()=>{
 const {generateKeyPairSync}=await import('node:crypto');const {createGitHubRelayTransport,relayEnvelopeConfirmation}=await import('./delivery/relay-github');
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});const pem=Buffer.from(privateKey.export({format:'pem',type:'pkcs8'}));const repository={id:101,private:true,visibility:'private',full_name:'fixture/mailbox'};
 const cfg={schemaVersion:1,repository:'fixture/mailbox',appId:'55',appSlug:'fixture-agent',installationId:'77',binding:b};
 const comments=[{id:1,user:{id:11},created_at:createdAt,updated_at:createdAt,body:JSON.stringify(q)}];let posts=0;
 const wire:import('./delivery/relay-github').GitHubRelayWire=async req=>{let body:unknown;
  if(req.path==='/app')body={id:55,slug:'fixture-agent'};
  else if(req.path==='/app/installations/77/access_tokens')body={token:['synthetic','fixture'].join('-'),expires_at:'2026-01-01T11:00:00.000Z',permissions:{pull_requests:'write',metadata:'read'}};
  else if(req.path==='/installation/repositories?per_page=100&page=1')body={total_count:1,repositories:[repository]};
  else if(req.path==='/users/fixture-agent%5Bbot%5D')body={id:22,type:'Bot',login:'fixture-agent[bot]'};
  else if(req.path==='/repos/fixture/mailbox')body=repository;
  else if(req.path==='/repos/fixture/mailbox/pulls/2')body={number:2,state:'open',merged:false,base:{repo:repository},head:{repo:repository}};
  else if(req.path.endsWith('comments?per_page=100&page=1'))body=[...comments];
  else if(req.path.endsWith('/comments')&&req.method==='POST'){posts++;const comment={id:posts+1,user:{id:22},created_at:createdAt,updated_at:createdAt,body:(req.body as {body:string}).body};comments.push(comment);body=comment;}
  else throw Error('unexpected fixture');return{body,hasMore:false};};
 try{const ordinary=createGitHubRelayTransport(cfg,pem,{wire,clock:()=>new Date(createdAt)}),diag=createGitHubRelayTransport(cfg,pem,{wire,clock:()=>new Date(createdAt),diagnosticsEnabled:true});
  assert.equal((await ordinary.inbox()).messages.length,0);const body=JSON.stringify(r),confirm=relayEnvelopeConfirmation(body);await assert.rejects(ordinary.send(body,confirm));assert.equal(posts,0);
  assert.equal((await diag.inbox()).messages[0].envelope.kind,'diagnostic-request');assert.equal((await diag.send(body,confirm)).outcome,'posted-awaiting-ack');assert.equal(posts,1);assert.equal((await diag.send(body,confirm)).outcome,'already-recorded');assert.equal(posts,1);
 }finally{pem.fill(0);}
});

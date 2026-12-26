import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { diagnosticTick,diagnosticCapacity,openDiagnosticJournal } from './di-diagnostic-relay.mjs';
import { relayEnvelopeConfirmation } from '../../apps/api/src/delivery/relay-github.ts';
const b={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
let time=new Date('2026-01-01T10:00:00.000Z');const now=()=>time;
function report(health='not-listening'){return {schemaVersion:1,mode:'di-local-diagnostics',observedAt:now().toISOString(),node:'24.24.0',nodeCompatible:true,checkout:{sha:null,trackedChanges:'unknown'},dependencies:{managerExpected:'10.28.0',managerInstalled:null,lock:'missing',files:{pdfjs:'missing',angular:'missing',angularCli:'missing',nest:'missing',tsx:'missing'}},configurationPresence:{privateConfigSelected:false,authModeConfigured:false,databaseConfigured:false},loopback:{api:health,web:health,proxy:health},logs:{api:{status:'not-recorded'},web:{status:'not-recorded'}},executionAuthorized:false,externalNetworkUsed:false,rawLogsIncluded:false};}
function inbox(envelope,mailboxCount=envelope?1:0){return {mode:'synthetic-http-fixture',privateMailboxVerified:true,executionAuthorized:false,mailboxLimit:100,mailboxCount,messages:envelope?[{messageId:envelope.messageId,commentId:'1',digest:relayEnvelopeConfirmation(JSON.stringify(envelope)),envelope}]:[]};}
function request(id='MSG-Q'){return {schemaVersion:2,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:1,createdAt:now().toISOString(),expiresAt:new Date(+now()+600000).toISOString(),sender:'dot',receiver:'agent',kind:'diagnostic-request',messageId:id,request:'di-health'};}
const temp=()=>realpathSync(mkdtempSync(join(tmpdir(),'di-diagnostics-relay-')));
test('typed diagnostic response, changed-only initial/transition status, persistent replay reservation and rate limit',async()=>{
 const root=temp(),dir=temp();try{time=new Date('2026-01-01T10:00:00.000Z');let journal=openDiagnosticJournal(dir,root,b);const sent=[];const q=request();let health='not-listening';
 const tick=async(i,e=['api','web'],sender=async(body,d)=>{assert.equal(relayEnvelopeConfirmation(body),d);sent.push(JSON.parse(body));})=>diagnosticTick({binding:b,expectedServices:e,journal,inbox:i,clock:now,collect:async()=>report(health),send:sender});
 assert.equal((await tick(inbox(q))).sent,true);assert.equal(sent[0].kind,'diagnostic-result');assert.equal(sent[0].replyTo,q.messageId);assert.equal((await tick(inbox(q))).state,'cooldown');
 time=new Date(+time+300001);journal=openDiagnosticJournal(dir,root,b);assert.equal((await tick(inbox(q))).state,'unchanged');
 health='healthy';assert.equal((await tick(inbox())).sent,true);assert.equal(sent[1].kind,'diagnostic-status');assert.equal(sent[1].report.loopback.api,'healthy');
 time=new Date(+time+60001);const q2=request('MSG-Q2');await assert.rejects(tick(inbox(q2),[],async()=>{throw Error('uncertain');}),/uncertain/);time=new Date(+time+60001);journal=openDiagnosticJournal(dir,root,b);assert.equal((await tick(inbox(q2),[])).sent,false);assert.equal(journal.read().posts,3);
 assert.throws(()=>openDiagnosticJournal(dir,root,{...b,attempt:2}));chmodSync(join(dir,'di-relay-diagnostic-journal.json'),0o644);assert.throws(()=>openDiagnosticJournal(dir,root,b));
 }finally{rmSync(root,{recursive:true,force:true});rmSync(dir,{recursive:true,force:true});}
});
test('unverified mailbox or foreign binding rejected; no collector or send on wrong scope and ordinary question',async()=>{
 const root=temp(),dir=temp();try{const journal=openDiagnosticJournal(dir,root,b);let collected=0;const tick=i=>diagnosticTick({binding:b,expectedServices:[],journal,inbox:i,clock:now,collect:async()=>{collected++;return report();},send:async()=>{throw Error('unexpected');}});
 await assert.rejects(tick({...inbox(request()),privateMailboxVerified:false}));await assert.rejects(tick(inbox({...request(),sessionId:'SESSION-OTHER'})));const q=request();delete q.request;q.schemaVersion=1;q.kind='question';q.text='arbitrary instruction';await assert.rejects(tick(inbox(q)));assert.equal(collected,0);
 }finally{rmSync(root,{recursive:true,force:true});rmSync(dir,{recursive:true,force:true});}
});

test('stop while collecting does not reserve or publish diagnostic evidence',async()=>{
 const root=temp(),dir=temp(),control=new AbortController();try{const journal=openDiagnosticJournal(dir,root,b);const result=await diagnosticTick({binding:b,expectedServices:['api'],journal,inbox:inbox(request()),clock:now,signal:control.signal,collect:async()=>{control.abort();return report();},send:async()=>{throw Error('must not send');}});assert.deepEqual(result,{state:'stopped',sent:false});assert.equal(journal.read().posts,0);}finally{rmSync(root,{recursive:true,force:true});rmSync(dir,{recursive:true,force:true});}
});


test('existing twenty-report ledger continues without reset or replay; complete mailbox capacity governs new reservations',async()=>{
 const root=temp(),dir=temp();try{
  time=new Date('2026-01-01T10:00:00.000Z');let journal=openDiagnosticJournal(dir,root,b);let collected=0,sent=0;
  const tick=i=>diagnosticTick({binding:b,expectedServices:[],journal,inbox:i,clock:now,collect:async()=>{collected++;return report();},send:async()=>{sent++;}});
  // Recreate the legacy journal shape through genuine reservations, then reopen
  // at the exact old pilot limit. No deleting/truncating the journal.
  for(let n=0;n<20;n++){time=new Date(+time+60001);assert.equal((await tick(inbox(request('MSG-Q'+n),n*2+1))).sent,true);}
  const before=journal.read();assert.equal(before.posts,20);assert.equal(before.requests.length,20);
  journal=openDiagnosticJournal(dir,root,b);assert.deepEqual(journal.read(),before);
  time=new Date(+time+60001);const twentyFirst=request('MSG-Q20');
  assert.equal((await tick(inbox(twentyFirst,41))).sent,true);assert.equal(journal.read().posts,21);
  assert.deepEqual(journal.read().requests.slice(0,20),before.requests);assert.equal(sent,21);
  time=new Date(+time+60001);journal=openDiagnosticJournal(dir,root,b);
  assert.equal((await tick(inbox(twentyFirst,42))).sent,false);assert.equal(sent,21);
  assert.deepEqual(diagnosticCapacity(inbox(undefined,80),journal.read()),{remaining:20,nearCapacity:true,full:false});
  assert.deepEqual(await tick(inbox(request('MSG-FULL'),100)),{state:'limit-reached',sent:false});assert.equal(collected,21);assert.equal(sent,21);
  await assert.rejects(tick({...inbox(request('MSG-BAD')),mailboxCount:0}));
  await assert.rejects(tick({...inbox(request('MSG-BAD')),mailboxLimit:101}));
  await assert.rejects(tick({...inbox(request('MSG-BAD')),mailboxCount:101}));
  assert.throws(()=>journal.reserve({...journal.read(),posts:0,requests:[],lastPostAt:null,lastFingerprint:null}));
  assert.deepEqual(diagnosticCapacity(inbox(undefined,1),{posts:100}),{remaining:0,nearCapacity:true,full:true});
 }finally{rmSync(root,{recursive:true,force:true});rmSync(dir,{recursive:true,force:true});}
});

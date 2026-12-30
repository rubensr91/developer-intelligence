import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,chmodSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {armPilot,readArmedPilot,revokePilot,executePilot,pilotTick,PILOT_TASK} from './di-remote-agent-pilot.mjs';
import {diagnosticCapacity,openDiagnosticJournal} from './di-diagnostic-relay.mjs';
import {relayEnvelopeConfirmation} from '../../apps/api/src/delivery/relay-github.ts';
import {parseRelayEnvelope} from '../../apps/api/src/delivery/relay.ts';
const b={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const refs={baseRef:'relay/base',headRef:'relay/head'};
const fixedTime=new Date('2026-01-01T10:00:00.000Z'),clock=()=>fixedTime;
function setup(){
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'di-pilot-test-'))),dirs={};
 for(const name of ['repo','diag','relay','engine','work']){dirs[name]=join(dir,name);mkdirSync(dirs[name],{mode:0o700});}
 const config=join(dirs.relay,'relay.json'),key=join(dirs.relay,'test.pem'),binary=join(dirs.engine,'binary'),descriptor=join(dirs.engine,'service.json');
 writeFileSync(config,JSON.stringify({github:{schemaVersion:1,repository:'test/private',appId:'1',appSlug:'test',installationId:'2',binding:b},privateKeyPath:key}),{mode:0o600});
 writeFileSync(binary,'fixture',{mode:0o500});chmodSync(binary,0o500);writeFileSync(descriptor,'fixture',{mode:0o600});
 const target={pid:123,port:19999,id:'fixture-service',credential:'fixture-only',public:{version:'2.6.7'},identity:{pid:123,port:19999,binary,started:'1',boot:'fixture',listener:'2'}};
 const readService=async()=>target,opts={root:dirs.repo,dir:dirs.diag,config,workspace:join(dirs.work,'new-project'),descriptor,binary,refs,clock,readService};
 return {dir,opts,target,clean:()=>rmSync(dir,{recursive:true,force:true})};
}
function inbox(q,count=1){return{mode:'synthetic-http-fixture',privateMailboxVerified:true,executionAuthorized:false,mailboxLimit:200,mailboxCount:count,messages:q?[{messageId:q.messageId,digest:relayEnvelopeConfirmation(JSON.stringify(q)),commentId:'1',envelope:q}]:[]};}
function req(grant){return {schemaVersion:4,grantId:grant.grantId,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:1,messageId:grant.requestId,createdAt:clock().toISOString(),expiresAt:new Date(+clock()+600000).toISOString(),sender:'dot',receiver:'agent',kind:'agent-pilot-request',request:'di-agent-create-queue-pilot'};}
function mockWire({fault,clock:now=clock}={}){let created;const calls=[];return{calls,wire:async(_t,method,path,body)=>{
 calls.push({method,path,body});if(method==='GET'&&!created)return fault==='collision'?{data:{id:'foreign'}}:null;
 if(path==='/api/session'&&method==='POST'){if(fault==='timeout-create')throw Error('uncertain');created={...body,time:{created:+now()},projectID:'private',cost:0,tokens:{}};return {data:created};}
 if(method==='GET')return {data:fault==='wrong-location'?{...created,location:{directory:'/foreign'}}:created};
 assert.equal(path,`/api/session/${created.id}/prompt`);if(fault==='timeout-queue')throw Error('uncertain');return {data:{id:body.id,sessionID:created.id,time:{created:+now()},type:'user',payload:{text:body.text},delivery:body.delivery}};
}};}

test('local grant creates fresh fixture, one new session and fixed queue without model, and consumes permanently',async()=>{
 const f=setup();try{assert.equal(readArmedPilot(f.opts),null);const grant=await armPilot(f.opts),armed=readArmedPilot(f.opts);assert.equal(grant.modelStartAuthorized,false);assert.equal(grant.requestId,armed.grant.requestId);const m=mockWire();
 const report=await executePilot({armed,target: f.target,clock,wire:m.wire});assert.equal(report.status,'queued');assert.equal(report.modelStartRequested,false);assert.equal(report.developmentResult,null);assert.equal(m.calls.length,4);assert.deepEqual(m.calls[1].body.permissions,[{action:'*',resource:'*',effect:'deny'}]);assert.equal(m.calls[1].body.location.directory,f.opts.workspace);assert.equal(m.calls[3].body.resume,false);assert.equal(m.calls[3].body.text,PILOT_TASK);assert.equal(readArmedPilot(f.opts),null);assert(!JSON.stringify(report).includes('ses_'));assert(!JSON.stringify(report).includes(f.opts.workspace));
 await assert.rejects(armPilot({...f.opts,workspace:f.opts.workspace+'-second'}));
 }finally{f.clean();}
});
test('grant refuses wrong version, altered fixture, revoked or replaced server; no writes',async()=>{
 const f=setup();try{await assert.rejects(armPilot({...f.opts,readService:async()=>({...f.target,public:{version:'2.6.6'}})}));await armPilot(f.opts);
 const armed=readArmedPilot(f.opts),m=mockWire();f.target.identity={...f.target.identity,started:'99'};assert.equal((await executePilot({armed,target:f.target,clock,wire:m.wire})).status,'blocked');assert.equal(m.calls.length,0);
 const file=join(f.opts.workspace,'README.md');writeFileSync(file,'modified');await assert.rejects(armed.target());assert.equal(revokePilot(f.opts.dir).state,'revoked');assert.equal(readArmedPilot(f.opts),null);
 }finally{f.clean();}
});
for(const [fault,expected,writes] of [['collision','blocked',0],['timeout-create','creation-unknown',1],['wrong-location','creation-unknown',1],['timeout-queue','created-queue-unknown',2]])test(`uncertain or conflicting ${fault} never retries or targets another session`,async()=>{
 const f=setup();try{await armPilot(f.opts);const a=readArmedPilot(f.opts),m=mockWire({fault});const r=await executePilot({armed:a,target:f.target,clock,wire:m.wire});assert.equal(r.status,expected);assert.equal(m.calls.filter(c=>c.method==='POST').length,writes);if(writes)assert.equal(readArmedPilot(f.opts),null);}finally{f.clean();}
});
test('remote tick binds a private exact request and durably reserves before mutation; near capacity preserves diagnostics',async()=>{
 const f=setup();try{const grant=await armPilot(f.opts),armed=readArmedPilot(f.opts),journal=openDiagnosticJournal(f.opts.dir,f.opts.root,b),q=req(grant),m=mockWire(),sent=[];let checks=0;
 const tick=(i)=>pilotTick({armed,binding:b,journal,inbox:i,capacity:diagnosticCapacity(i,journal.read()),clock,verifyMailbox:async()=>{checks++;},send:async(body)=>{sent.push(parseRelayEnvelope(body));},run:args=>{assert.equal(journal.read().requests[0].id,q.messageId);return executePilot({...args,wire:m.wire});}});
  assert.equal(await tick(inbox(q,180)),false);assert.equal(m.calls.length,0);assert.equal(journal.read().posts,0);
 assert.equal(await tick(inbox(q)),true);assert.equal(sent[0].replyTo,q.messageId);assert.equal(sent[0].report.status,'queued');assert.equal(journal.read().posts,1);assert(checks>=3);assert.equal(await tick(inbox(q)),false);assert.equal(sent.length,1);
 }finally{f.clean();}
});
test('expired or edited request, unavailable mailbox, and foreign binding cannot dispatch',async()=>{
 const f=setup();try{const grant=await armPilot(f.opts),armed=readArmedPilot(f.opts),journal=openDiagnosticJournal(f.opts.dir,f.opts.root,b),q=req(grant),m=mockWire();const tick=(i,check=async()=>{})=>pilotTick({armed,binding:b,journal,inbox:i,capacity:diagnosticCapacity(i,journal.read()),clock,verifyMailbox:check,send:()=>{throw Error('no send');},run:args=>executePilot({...args,wire:m.wire})});
 await assert.rejects(tick(inbox({...q,sessionId:'SESSION-OTHER'})));await assert.rejects(tick(inbox({...q,expiresAt:new Date(+clock()+30000).toISOString()})));await assert.rejects(tick(inbox(q),async()=>{throw Error('mailbox changed');}));assert.equal(m.calls.length,0);assert.equal(journal.read().posts,0);assert.equal(readFileSync(join(f.opts.workspace,'README.md'),'utf8').startsWith('# DI'),true);
 }finally{f.clean();}
});

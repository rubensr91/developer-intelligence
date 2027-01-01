import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,chmodSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {armPilot,readArmedPilot,revokePilot,executePilot,pilotTick,pilotHttp,PILOT_TASK} from './di-remote-agent-pilot.mjs';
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
function mockWire({fault,clock:now=clock}={}){let created,queued;const calls=[];return{calls,wire:async(_t,method,path,body)=>{
 calls.push({method,path,body});if(method==='GET'&&!created)return fault==='collision'?{data:{id:'foreign'}}:null;
 if(path==='/api/session'&&method==='POST'){if(fault==='timeout-create')throw Error('uncertain');created={...body,time:{created:+now()},projectID:'private',cost:0,tokens:{}};return {data:created};}
 if(method==='GET'&&path===`/api/session/${created.id}/inbox`){
  if(fault==='timeout-inbox')throw Error('uncertain');
  if(fault==='empty-inbox')return {data:[]};
  if(fault==='extra-inbox')return {data:[queued,{...queued,id:'msg_foreign'}]};
  if(fault==='wrong-inbox')return {data:[{...queued,delivery:'steer'}]};
  return {data:[queued]};
 }
 if(method==='GET')return {data:fault==='wrong-location'?{...created,location:{directory:'/foreign'}}:
  fault==='busy-after-queue'&&queued?{...created,time:{...created.time,busy:+now()}}:created};
 assert.equal(path,`/api/session/${created.id}/prompt`);if(fault==='timeout-queue')throw Error('uncertain');
 queued={id:body.id,sessionID:created.id,time:{created:+now()},type:'user',payload:{text:body.text},delivery:body.delivery};
 if(fault==='version-after-queue')_t.public={version:'2.6.7'};
 if(fault==='unexpected-attachment')queued.payload.files=[{data:'fixture-only',mime:'text/plain'}];
 return {data:queued};
}};}

test('local grant creates fresh fixture, one new session and fixed queue without model, and consumes permanently',async()=>{
 const f=setup();try{assert.equal(readArmedPilot(f.opts),null);const grant=await armPilot(f.opts),armed=readArmedPilot(f.opts);assert.equal(grant.modelStartAuthorized,false);assert.equal(grant.requestId,armed.grant.requestId);const m=mockWire();
 const report=await executePilot({armed,target: f.target,clock,wire:m.wire});assert.equal(report.status,'queued');assert.equal(report.modelStartRequested,false);assert.equal(report.developmentResult,null);assert.equal(m.calls.length,4);assert.deepEqual(m.calls[1].body.permissions,[{action:'*',resource:'*',effect:'deny'}]);assert.equal(m.calls[1].body.location.directory,f.opts.workspace);assert.equal(m.calls[3].body.resume,false);assert.equal(m.calls[3].body.text,PILOT_TASK);assert.equal(readArmedPilot(f.opts),null);assert(!JSON.stringify(report).includes('ses_'));assert(!JSON.stringify(report).includes(f.opts.workspace));
 await assert.rejects(armPilot({...f.opts,workspace:f.opts.workspace+'-second'}));
 }finally{f.clean();}
});
test('2.7.0 requires explicit version-bound grant, checks own queue and leaves model stopped',async()=>{
 const f=setup();try{
  f.target.public={version:'2.7.0'};
  await assert.rejects(armPilot(f.opts));
  await assert.rejects(armPilot({...f.opts,engineVersion:'2.7.1'}));
  await assert.rejects(armPilot({...f.opts,engineVersion:'2.6.7'}));
  const grant=await armPilot({...f.opts,engineVersion:'2.7.0'}),armed=readArmedPilot(f.opts);
  assert.equal(armed.grant.schemaVersion,2);
  assert.equal(armed.grant.engineVersion,'2.7.0');
  assert.equal(armed.grant.contractRevision,'0bca64a044e2313bc4120aabb9b7eef995dcee1c');
  assert.equal(grant.modelStartAuthorized,false);
  const m=mockWire(),result=await executePilot({armed,target:f.target,clock,wire:m.wire});
  assert.equal(result.status,'queued');assert.equal(result.modelStartRequested,false);assert.equal(result.executionAuthorized,false);
  assert.equal(result.developmentResult,null);assert.equal(m.calls.length,6);
  assert.deepEqual(m.calls[1].body.permissions,[{action:'*',resource:'*',effect:'deny'}]);
  assert.equal(m.calls[3].body.resume,false);assert.equal(m.calls[3].body.delivery,'queue');
  assert.equal(m.calls[4].path,`/api/session/${m.calls[1].body.id}/inbox`);
  assert.equal(m.calls[5].path,`/api/session/${m.calls[1].body.id}`);
  assert.equal(m.calls.filter(c=>c.method==='POST').length,2);assert.equal(readArmedPilot(f.opts),null);
  assert(!JSON.stringify(result).includes(f.opts.workspace));assert(!JSON.stringify(result).includes('ses_'));
 }finally{f.clean();}
});
test('2.7.0 cannot reuse a legacy grant or change exact version with the same service identity',async()=>{
 const old=setup(),fresh=setup();try{
  await armPilot(old.opts);const a=readArmedPilot(old.opts);old.target.public={version:'2.7.0'};
  const aWire=mockWire();assert.equal((await executePilot({armed:a,target:old.target,clock,wire:aWire.wire})).status,'blocked');assert.equal(aWire.calls.length,0);
  fresh.target.public={version:'2.7.0'};await armPilot({...fresh.opts,engineVersion:'2.7.0'});const newer=readArmedPilot(fresh.opts);fresh.target.public={version:'2.6.7'};
  const bWire=mockWire();assert.equal((await executePilot({armed:newer,target:fresh.target,clock,wire:bWire.wire})).status,'blocked');assert.equal(bWire.calls.length,0);
 }finally{old.clean();fresh.clean();}
});
test('2.7.0 grant rejects altered contract and cannot be downgraded by rewriting the version fields',async()=>{
 const f=setup();try{
  f.target.public={version:'2.7.0'};
  await armPilot({...f.opts,engineVersion:'2.7.0'});
  const path=join(f.opts.dir,'di-remote-agent-pilot-grant.json'),raw=readFileSync(path,'utf8'),grant=JSON.parse(raw);
  writeFileSync(path,JSON.stringify({...grant,contractRevision:'a'.repeat(40)}));
  assert.throws(()=>readArmedPilot(f.opts));
  const {engineVersion,contractRevision,...rest}=grant;
  assert.equal(engineVersion,'2.7.0');assert.equal(contractRevision.length,40);
  writeFileSync(path,JSON.stringify({...rest,schemaVersion:1}));
  f.target.public={version:'2.6.7'};
  const armed=readArmedPilot(f.opts),wire=mockWire();
  assert.equal((await executePilot({armed,target:f.target,clock,wire:wire.wire})).status,'blocked');
  assert.equal(wire.calls.length,0);
 }finally{f.clean();}
});
test('pilot HTTP allowlist never permits mutation of inbox or queue lookup on legacy version',async()=>{
 // These inputs must fail before constructing an HTTP agent or opening a socket.
 await assert.rejects(pilotHttp({public:{version:'2.7.0'}},'POST','/api/session/ses_abc/inbox',{}),/blocked or unverified/);
 await assert.rejects(pilotHttp({public:{version:'2.7.0'}},'PATCH','/api/session/ses_abc/inbox',{}),/blocked or unverified/);
 await assert.rejects(pilotHttp({public:{version:'2.6.7'}},'GET','/api/session/ses_abc/inbox'),/blocked or unverified/);
 await assert.rejects(pilotHttp({public:{version:'2.7.0'}},'GET','/api/session/ses_abc/inbox?limit=1'),/blocked or unverified/);
 await assert.rejects(pilotHttp({public:{version:'2.7.0'}},'GET','/api/session/ses_abc/inbox',{}),/blocked or unverified/);
});
for(const fault of ['empty-inbox','extra-inbox','wrong-inbox','timeout-inbox','busy-after-queue','version-after-queue','unexpected-attachment'])test(`2.7.0 ${fault} leaves outcome unknown, no retry or model start`,async()=>{
 const f=setup();try{
  f.target.public={version:'2.7.0'};await armPilot({...f.opts,engineVersion:'2.7.0'});
  const armed=readArmedPilot(f.opts),m=mockWire({fault}),result=await executePilot({armed,target:f.target,clock,wire:m.wire});
  assert.equal(result.status,'created-queue-unknown');assert.equal(result.modelStartRequested,false);assert.equal(result.developmentResult,null);
  assert.equal(m.calls.filter(c=>c.method==='POST').length,2);assert.equal(readArmedPilot(f.opts),null);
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
for(const version of ['2.6.7','2.7.0'])test(`remote tick ${version} binds a private exact request and durably reserves before mutation; near capacity preserves diagnostics`,async()=>{
 const f=setup();try{f.target.public={version};
 const grant=await armPilot({...f.opts,engineVersion:version}),armed=readArmedPilot(f.opts),journal=openDiagnosticJournal(f.opts.dir,f.opts.root,b),q=req(grant),m=mockWire(),sent=[];let checks=0;
 const tick=(i)=>pilotTick({armed,binding:b,journal,inbox:i,capacity:diagnosticCapacity(i,journal.read()),clock,verifyMailbox:async()=>{checks++;},send:async(body)=>{sent.push(parseRelayEnvelope(body));},run:args=>{assert.equal(journal.read().requests[0].id,q.messageId);return executePilot({...args,wire:m.wire});}});
  assert.equal(await tick(inbox(q,180)),false);assert.equal(m.calls.length,0);assert.equal(journal.read().posts,0);
 assert.equal(await tick(inbox(q)),true);assert.equal(sent[0].replyTo,q.messageId);assert.equal(sent[0].report.status,'queued');assert.equal(journal.read().posts,1);assert(checks>=3);assert.equal(m.calls.length,version==='2.7.0'?6:4);assert.equal(await tick(inbox(q)),false);assert.equal(sent.length,1);
 }finally{f.clean();}
});
test('expired or edited request, unavailable mailbox, and foreign binding cannot dispatch',async()=>{
 const f=setup();try{const grant=await armPilot(f.opts),armed=readArmedPilot(f.opts),journal=openDiagnosticJournal(f.opts.dir,f.opts.root,b),q=req(grant),m=mockWire();const tick=(i,check=async()=>{})=>pilotTick({armed,binding:b,journal,inbox:i,capacity:diagnosticCapacity(i,journal.read()),clock,verifyMailbox:check,send:()=>{throw Error('no send');},run:args=>executePilot({...args,wire:m.wire})});
 await assert.rejects(tick(inbox({...q,sessionId:'SESSION-OTHER'})));await assert.rejects(tick(inbox({...q,expiresAt:new Date(+clock()+30000).toISOString()})));await assert.rejects(tick(inbox(q),async()=>{throw Error('mailbox changed');}));assert.equal(m.calls.length,0);assert.equal(journal.read().posts,0);assert.equal(readFileSync(join(f.opts.workspace,'README.md'),'utf8').startsWith('# DI'),true);
 }finally{f.clean();}
});

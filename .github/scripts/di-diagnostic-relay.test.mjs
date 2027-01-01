import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync, chmodSync, mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync, linkSync, lstatSync, chownSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAgentObservationState, lockDiagnosticState, revokeStoppedAgentObservation } from './di-agent-observation-grant.mjs';
import { localRelayConfig, tryAcquireLocalRelaySendGate, withLocalRelaySendLock } from '../../apps/api/src/delivery/relay-local-config.ts';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { diagnosticTick,diagnosticCapacity,openDiagnosticJournal,previewAgentObservation,openPinnedAgentObservation,revokeManagedMailboxMismatch,pollDiagnosticInbox,parseRelayArgs,doctorCollector } from './di-diagnostic-relay.mjs';
import { writeDiagnosticRecord,readDiagnosticRecord,logProjector,collectDoctor } from './di-doctor.mjs';
import { relayEnvelopeConfirmation, GitHubRelayMailboxMismatchError, GitHubRelayTransientError } from '../../apps/api/src/delivery/relay-github.ts';
import { parseRelayBinding } from '../../apps/api/src/delivery/relay.ts';
import { planDiagnosticRotation, verifyDiagnosticRotationPlan, checkDiagnosticRotationRequest } from './di-diagnostic-rotation.mjs';
import { appendDiagnosticRotationRecord } from '../../apps/api/src/delivery/diagnostic-rotation-transaction.ts';
import { activateDiagnosticRotation, previewDiagnosticRotationActivation } from '../../apps/api/src/delivery/diagnostic-rotation-activation.ts';
import { acquireDirectoryLocks } from '../../apps/api/src/delivery/directory-lock.js';
import { rotationCompletedPath, rotationCompletedRaw, rotationPendingPath, rotationPendingRaw } from '../../apps/api/src/delivery/diagnostic-rotation-markers.ts';
import { beginRotationStartupGuard } from './di-rotation-startup-guard.mjs';
import { linuxMonotonicMs, provisionRotationAnchor, spawnRotationBootstrapped } from './di-rotation-startup-bootstrap.mjs';
const b={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
let time=new Date('2026-01-01T10:00:00.000Z');const now=()=>time;
function report(health='not-listening'){return {schemaVersion:1,mode:'di-local-diagnostics',observedAt:now().toISOString(),node:'24.24.0',nodeCompatible:true,checkout:{sha:null,trackedChanges:'unknown'},dependencies:{managerExpected:'10.28.0',managerInstalled:null,lock:'missing',files:{pdfjs:'missing',angular:'missing',angularCli:'missing',nest:'missing',tsx:'missing'}},configurationPresence:{privateConfigSelected:false,authModeConfigured:false,databaseConfigured:false},loopback:{api:health,web:health,proxy:health},logs:{api:{status:'not-recorded'},web:{status:'not-recorded'}},executionAuthorized:false,externalNetworkUsed:false,rawLogsIncluded:false};}
function inbox(envelope,mailboxCount=envelope?1:0){return {mode:'synthetic-http-fixture',privateMailboxVerified:true,executionAuthorized:false,mailboxLimit:200,mailboxCount,messages:envelope?[{messageId:envelope.messageId,commentId:'1',digest:relayEnvelopeConfirmation(JSON.stringify(envelope)),envelope}]:[]};}
function request(id='MSG-Q'){return {schemaVersion:2,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:1,createdAt:now().toISOString(),expiresAt:new Date(+now()+600000).toISOString(),sender:'dot',receiver:'agent',kind:'diagnostic-request',messageId:id,request:'di-health'};}
const temp=()=>realpathSync(mkdtempSync(join(tmpdir(),'di-diagnostics-relay-')));

test('supervised worker rejects late control markers before opening config, key or journal and never reacquires the lock', async t=>{
 const worker=fileURLToPath(new URL('./di-diagnostic-relay.mjs',import.meta.url));
 const cwd=fileURLToPath(new URL('../../apps/api/',import.meta.url));
 for(const phase of ['validated','ack','ack-timeout']){
  const base=temp();
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const stateDir=join(base,'state'),diagnosticDir=join(base,'diagnostics'),controlDir=join(base,'control'),
   relayDir=join(base,'relay'),doctorDir=join(base,'doctor');
  for(const path of [stateDir,diagnosticDir,controlDir,relayDir,doctorDir])mkdirSync(path,{mode:0o700});
  const relayConfig=join(relayDir,'relay.json'),key=join(relayDir,'fixture.pem'),journal=join(diagnosticDir,'di-relay-diagnostic-journal.json');
  const rotationAnchor=provisionRotationAnchor(join(base,'anchor'));
  const input={stateDir,diagnosticDir,controlDir,relayConfig,rotationAnchor};
  writeFileSync(relayConfig,JSON.stringify({github:{schemaVersion:1,repository:'fixture/private',appId:'51',appSlug:'fixture-app',installationId:'61',binding:b},privateKeyPath:key}),{mode:0o600});
  writeFileSync(key,'fixture only',{mode:0o600});
  const marker=join(controlDir,phase==='validated'?'di-relay-diagnostic-retired.json':'diagnostic-epoch.json');
  const accesses=join(base,'accesses'),preload=join(base,'observe.mjs');
  writeFileSync(preload,`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const open=fs.openSync;
fs.openSync=(path,...args)=>{
 if(${JSON.stringify([relayConfig,key,journal])}.includes(path))fs.appendFileSync(${JSON.stringify(accesses)},'file\\n');
 return open(path,...args);
};
syncBuiltinESMExports();
globalThis.fetch=()=>{fs.appendFileSync(${JSON.stringify(accesses)},'network\\n');throw new Error('fixture network denied');};
const send=process.send?.bind(process);
if(send&&${JSON.stringify(phase)}==='ack')process.send=(message,...args)=>{
 if(message.type==='ACK')fs.writeFileSync(${JSON.stringify(marker)},'{}',{mode:0o600});
 return send(message,...args);
};
`);
  const gate=beginRotationStartupGuard(input);
  assert.equal(gate.decision.state,'clear');
  try{
   const state=openAgentObservationState(diagnosticDir);
   assert.throws(()=>lockDiagnosticState(diagnosticDir,state),{code:'DI_EXCLUSION_BUSY'});
   const args=['--import','tsx','--import',preload,worker,'--config',relayConfig,'--state-dir',diagnosticDir,
    '--doctor-state-dir',doctorDir,'--execute','--supervised-diagnostics'];
   const noChannel=spawnSync(process.execPath,args,{cwd,encoding:'utf8',timeout:10000});
   assert.equal(noChannel.status,1);
   assert.equal(existsSync(accesses),false);
   let clockReads=0;
   const time=linuxMonotonicMs();
   function monotonicMs(){
    clockReads++;
    return phase==='ack-timeout'&&clockReads===3?time+20000:linuxMonotonicMs();
   }
   const launched=await spawnRotationBootstrapped({input,gate,cwd,args,confirmAck:true,
    monotonicMs,onValidated(){
    assert.equal(existsSync(accesses),false);
    assert.equal(beginRotationStartupGuard(input).decision.reason,'rotation-state-busy');
    if(phase==='validated')writeFileSync(marker,'{}',{mode:0o600});
   }});
   assert.equal(launched.stopUnconfirmed??false,false);
   if(phase==='validated'){
    assert.equal(launched.started,false);
    assert.equal(launched.decision.reason,'rotation-retired');
   }else if(phase==='ack'){
    assert.equal(launched.started,true);
    launched.child.stdout.resume();
    launched.child.stderr.resume();
    const code=launched.isClosed()?launched.child.exitCode:await new Promise(resolve=>launched.child.once('close',resolve));
    assert.equal(code,1);
   }else{
    assert.equal(launched.started,false);
    assert.equal(launched.decision.reason,'rotation-state-unverified');
   }
   assert.equal(existsSync(accesses),false);
   assert.equal(existsSync(journal),false);
   if(phase!=='ack-timeout')assert.equal(readFileSync(marker,'utf8'),'{}');
   assert.throws(()=>lockDiagnosticState(diagnosticDir,state),{code:'DI_EXCLUSION_BUSY'});
  }finally{gate.release();}
 }
});

test('relay accepts optional doctor-state dir while preserving legacy default and journal state dir',()=>{
 const legacy=parseRelayArgs(['--config','/private/relay.json','--state-dir','/private/di-diagnostics','--expect','api,web','--execute']);
 assert.equal(legacy.dir,'/private/di-diagnostics');assert.equal(legacy.doctorDir,'/private/di-diagnostics');
 const split=parseRelayArgs(['--config','/private/relay.json','--state-dir','/private/di-diagnostics','--doctor-state-dir','/private/di-doctor-state','--execute']);
 assert.equal(split.dir,'/private/di-diagnostics');assert.equal(split.doctorDir,'/private/di-doctor-state');
 assert.throws(()=>parseRelayArgs(['--config','/private/relay.json','--state-dir','/private/di-diagnostics','--doctor-state-dir']));
 assert.throws(()=>parseRelayArgs(['--config','/private/relay.json','--state-dir','/private/di-diagnostics','--doctor-state-dir','--execute']));
});

test('supervised observation rejects manual grants without a persistent pin',()=>{
 const args=['--config','/private/relay.json','--state-dir','/private/di-diagnostics',
  '--doctor-state-dir','/private/di-doctor-state','--execute','--agent-observation-dir','/private/registry',
  '--agent-observation-base-ref','relay/base','--agent-observation-head-ref','relay/head'];
 assert.equal(parseRelayArgs(args).agentGrant.pin,null);
 assert.throws(()=>parseRelayArgs([...args,'--supervised-diagnostics']));
});

test('relay main rejects overlapping, symlink, noncanonical or nonprivate doctor-state dirs before lock or writes',()=>{
 const f=rotationFixture();
 try{
  const control=join(f.parent,'control'),doctor=join(f.parent,'doctor'),alias=join(f.parent,'doctor-alias'),
   loose=join(f.parent,'doctor-loose'),nested=join(f.prior,'nested'),registry=join(f.parent,'registry'),
   keyDir=join(f.parent,'keys');
  for(const dir of [doctor,loose,nested,registry,keyDir])mkdirSync(dir,{mode:0o700});
  chmodSync(loose,0o755);symlinkSync(doctor,alias);
  const keyConfig=join(control,'key-config.json');
  writeFileSync(keyConfig,JSON.stringify({...f.oldConfig,privateKeyPath:join(keyDir,'not-opened.pem')}),{mode:0o600});
  const before=readdirSync(f.prior).sort();
  const path=fileURLToPath(new URL('./di-diagnostic-relay.mjs',import.meta.url));
  const cwd=fileURLToPath(new URL('../../apps/api/',import.meta.url));
  const run=args=>spawnSync(process.execPath,['--import','tsx',path,...args],{cwd,encoding:'utf8',timeout:10000});
  const base=['--config',f.priorConfig,'--state-dir',f.prior,'--execute'];
  for(const bad of [f.prior,nested,f.parent,alias,doctor+'/../doctor',loose,control]){
   const result=run([...base,'--doctor-state-dir',bad]);
   assert.notEqual(result.status,0);assert(!result.stdout.includes(f.parent));assert(!result.stderr.includes(f.parent));
  }
  const keyResult=run(['--config',keyConfig,'--state-dir',f.prior,'--doctor-state-dir',keyDir,'--execute']);
  assert.notEqual(keyResult.status,0);assert(!keyResult.stderr.includes(f.parent));
  const grantResult=run([...base,'--doctor-state-dir',registry,'--agent-observation-dir',registry,
   '--agent-observation-base-ref','develop','--agent-observation-head-ref','relay/private']);
  assert.notEqual(grantResult.status,0);assert(!grantResult.stderr.includes(f.parent));
  assert.deepEqual(readdirSync(f.prior).sort(),before);
  assert.equal(existsSync(join(f.prior,'di-relay-diagnostic-journal.lock')),false);
 }finally{f.cleanup();}
});

test('journal dir 0500 fails closed for worker and revocation without fallback writes in doctor state',()=>{
 const f=rotationFixture(),doctor=join(f.parent,'doctor-state');
 try{
  mkdirSync(doctor,{mode:0o700});
  const at=new Date('2026-01-01T10:00:00.000Z'),l=logProjector();
  l.push('stdout',Buffer.from('Application bundle generation complete\n'));l.finish();
  const rec={schemaVersion:1,service:'web',attempt:'00000000-0000-4000-8000-000000000001',checkoutSha:'0'.repeat(40),startedAt:at.toISOString(),observedAt:at.toISOString(),stage:'running',exitCode:null,signal:null,logs:l.snapshot()};
  writeDiagnosticRecord(doctor,f.root,rec);
  const stateBefore=readdirSync(f.prior).sort(),doctorBefore=readdirSync(doctor).sort();
  const state=openAgentObservationState(f.prior);
  const grant={grantId:'11111111-2222-4333-8444-555555555555',stateDigest:state.stateDigest};
  chmodSync(f.prior,0o500);
  try{
   const path=fileURLToPath(new URL('./di-diagnostic-relay.mjs',import.meta.url));
   const cwd=fileURLToPath(new URL('../../apps/api/',import.meta.url));
   const result=spawnSync(process.execPath,['--import','tsx',path,'--config',f.priorConfig,
    '--state-dir',f.prior,'--doctor-state-dir',doctor,'--execute'],{cwd,encoding:'utf8',timeout:10000});
   assert.notEqual(result.status,0);
   assert.deepEqual(readdirSync(doctor).sort(),doctorBefore);
   assert.equal(readDiagnosticRecord(doctor,f.root,'web',at).status,'observed');
   assert.throws(()=>revokeStoppedAgentObservation(f.prior,grant),/unverified/);
   assert.deepEqual(readdirSync(doctor).sort(),doctorBefore);
   assert.equal(readdirSync(f.prior).includes('di-relay-diagnostic-journal.lock'),false);
  }finally{chmodSync(f.prior,0o700);}
  assert.deepEqual(readdirSync(f.prior).sort(),stateBefore);
  assert.equal(existsSync(join(doctor,'di-relay-diagnostic-journal.json')),false);
 }finally{f.cleanup();}
});

test('worker reads doctor records from doctor state while journal, markers and grant remain in state dir',async()=>{
 const root=temp(),state=temp(),doctor=temp();
 try{
  const at=new Date('2026-01-01T10:00:00.000Z');
  const l=logProjector();l.push('stdout',Buffer.from('Developer Intelligence API listening on loopback\n'));l.finish();
  const rec={schemaVersion:1,service:'api',attempt:'00000000-0000-4000-8000-000000000001',checkoutSha:'0'.repeat(40),startedAt:at.toISOString(),observedAt:at.toISOString(),stage:'running',exitCode:null,signal:null,logs:l.snapshot()};
  writeDiagnosticRecord(doctor,root,rec);
  const opts=parseRelayArgs(['--config',join(root,'relay.json'),'--state-dir',state,'--doctor-state-dir',doctor,'--execute']);
  const report=await doctorCollector(root,opts,{node:'24.24.0',probe:async()=> 'not-listening',now:at,git:()=>({sha:null,trackedChanges:'unknown'})})();
  assert.equal(report.logs.api.status,'observed');
  const journal=openDiagnosticJournal(state,root,b);
  const next={...journal.read(),posts:1,lastPostAt:at.toISOString(),lastFingerprint:'a'.repeat(64),requests:[]};
  journal.reserve(next);
  assert.equal(existsSync(join(state,'di-relay-diagnostic-journal.json')),true);
  assert.equal(existsSync(join(doctor,'di-relay-diagnostic-journal.json')),false);
  const observation=openAgentObservationState(state);
  const grantId='11111111-2222-4333-8444-555555555555';
  observation.revoke(grantId);
  assert.equal(readdirSync(state).includes('di-agent-observation-revoked-'+grantId),true);
  assert.equal(readdirSync(doctor).some(n=>n.startsWith('di-agent-observation-revoked-')),false);
  assert.equal(readdirSync(doctor).includes('di-api-diagnostics.json'),true);
 }finally{for(const dir of [root,state,doctor])rmSync(dir,{recursive:true,force:true});}
});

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
   assert.deepEqual(diagnosticCapacity(inbox(undefined,180),journal.read()),{remaining:20,nearCapacity:true,full:false});
   assert.deepEqual(await tick(inbox(request('MSG-FULL'),200)),{state:'limit-reached',sent:false});assert.equal(collected,21);assert.equal(sent,21);
  await assert.rejects(tick({...inbox(request('MSG-BAD')),mailboxCount:0}));
   await assert.rejects(tick({...inbox(request('MSG-BAD')),mailboxLimit:201}));
   await assert.rejects(tick({...inbox(request('MSG-BAD')),mailboxCount:201}));
  assert.throws(()=>journal.reserve({...journal.read(),posts:0,requests:[],lastPostAt:null,lastFingerprint:null}));
  assert.deepEqual(diagnosticCapacity(inbox(undefined,1),{...journal.read(),posts:100}),{remaining:0,nearCapacity:true,full:true});
 }finally{rmSync(root,{recursive:true,force:true});rmSync(dir,{recursive:true,force:true});}
});

test('last twenty mailbox slots are reserved for validated diagnostic requests, without resetting or replaying',async()=>{
 const root=temp(),dir=temp();try{
  time=new Date('2026-01-01T10:00:00.000Z');
  let journal=openDiagnosticJournal(dir,root,b),sent=0,collected=0;
  const tick=i=>diagnosticTick({binding:b,expectedServices:['api'],journal,inbox:i,clock:now,
   collect:async()=>{collected++;return report();},send:async()=>{sent++;}});
   assert.equal((await tick(inbox(undefined,179))).state,'posted');
  const before=journal.read();time=new Date(+time+300001);
   assert.equal((await tick(inbox(undefined,180))).state,'capacity-reserved');
  assert.deepEqual(journal.read(),before);
  assert.equal(collected,1);
  const q=request('MSG-LOW-CAPACITY');
   assert.equal((await tick(inbox(q,199))).state,'posted');
  const reserved=journal.read();
  assert.equal(reserved.posts,before.posts+1);
  time=new Date(+time+60001);
  journal=openDiagnosticJournal(dir,root,b);
   assert.equal((await tick(inbox(q,199))).state,'capacity-reserved');
  assert.deepEqual(journal.read(),reserved);
   assert.equal((await tick(inbox(request('MSG-FULL'),200))).state,'limit-reached');
  assert.equal(sent,2);
 }finally{rmSync(root,{recursive:true,force:true});rmSync(dir,{recursive:true,force:true});}
});

function rotationFixture({legacy=false,reserve=true}={}){
 const parent=temp(),root=join(parent,'checkout'),state=join(parent,'logs'),prior=legacy?state:join(parent,'epoch-a'),next=join(parent,'epoch-b'),control=join(parent,'control');
 for(const dir of new Set([root,state,prior,next,control]))mkdirSync(dir,{mode:0o700});
 const priorConfig=join(control,'prior.json'),nextConfig=join(control,'next.json');
 // The key file is deliberately absent: planning must not read signing keys.
 const privateKeyPath=join(control,'not-opened.pem');
 const github={schemaVersion:1,repository:'fixture/private',appId:'51',appSlug:'fixture-app',installationId:'61',binding:b};
 const nextBinding={...b,mailboxId:'MAILBOX-NEW',pullRequestNumber:3};
 const oldConfig={github,privateKeyPath},newConfig={github:{...github,binding:nextBinding},privateKeyPath};
 const config=(path,data)=>writeFileSync(path,JSON.stringify(data),{mode:0o600});
 config(priorConfig,oldConfig);config(nextConfig,newConfig);
 time=new Date('2026-01-01T10:00:00.000Z');
 const journal=openDiagnosticJournal(prior,root,b);
 if(reserve){const old=request();journal.reserve({...journal.read(),posts:1,lastPostAt:time.toISOString(),lastFingerprint:'a'.repeat(64),
   requests:[{id:old.messageId,digest:relayEnvelopeConfirmation(JSON.stringify(old))}]});}
 const input={stateDir:state,priorConfig,priorJournalDir:prior,nextConfig,nextJournalDir:next};
 return {parent,root,state,prior,next,priorConfig,nextConfig,oldConfig,newConfig,nextBinding,journal,input,config,
   cleanup:()=>rmSync(parent,{recursive:true,force:true})};
}
test('first rotation previews real legacy journal, exact config/digest and empty disjoint directory without writes',()=>{
 for(const legacy of [true,false]){
  const f=rotationFixture({legacy});try{
   const path=join(f.prior,'di-relay-diagnostic-journal.json'),priorBytes=readFileSync(path),priorConfigBytes=readFileSync(f.priorConfig);
   const before=[readdirSync(f.prior),readdirSync(f.next),readdirSync(f.state)];
   const plan=planDiagnosticRotation(f.input,f.root);
   assert.equal(plan.mode,'offline-first-rotation-plan');assert.equal(plan.priorPosts,1);assert.equal(plan.priorReservedRequests,1);
   assert.equal(plan.executionAuthorized,false);assert.equal(plan.providerVerified,false);assert.equal(plan.externalNetworkUsed,false);
   assert.equal(plan.priorJournalRetained,true);assert.match(plan.planDigest,/^[a-f0-9]{64}$/);
   assert.notEqual(plan.priorBindingDigest,plan.nextBindingDigest);
   assert.deepEqual(verifyDiagnosticRotationPlan(f.input,f.root,plan.planDigest),plan);
   assert.equal(JSON.stringify(plan).includes(f.parent),false);assert.equal(JSON.stringify(plan).includes('MSG-Q'),false);
   assert.deepEqual(readFileSync(path),priorBytes);assert.deepEqual(readFileSync(f.priorConfig),priorConfigBytes);
   assert.deepEqual([readdirSync(f.prior),readdirSync(f.next),readdirSync(f.state)],before);
   assert.equal(lstatSync(f.prior).uid,process.getuid());
   assert.equal(lstatSync(f.next).mode&0o777,0o700);
  }finally{f.cleanup();}
 }
});
test('new epoch proposal remains within old repository/App/installation/principals, session and key path, with distinct PR+mailbox',()=>{
 const f=rotationFixture();try{
  const variants=[
   {...f.newConfig,github:{...f.newConfig.github,binding:{...f.nextBinding,mailboxId:b.mailboxId}}},
   {...f.newConfig,github:{...f.newConfig.github,binding:{...f.nextBinding,pullRequestNumber:b.pullRequestNumber}}},
   {...f.newConfig,github:{...f.newConfig.github,binding:{...f.nextBinding,dotPrincipalId:'23'}}},
   {...f.newConfig,github:{...f.newConfig.github,binding:{...f.nextBinding,agentPrincipalId:'23'}}},
   {...f.newConfig,github:{...f.newConfig.github,binding:{...f.nextBinding,sessionId:'SESSION-OTHER'}}},
   {...f.newConfig,github:{...f.newConfig.github,binding:{...f.nextBinding,repositoryId:'202'}}},
   {...f.newConfig,github:{...f.newConfig.github,repository:'fixture/elsewhere'}},
   {...f.newConfig,github:{...f.newConfig.github,appId:'52'}},
   {...f.newConfig,github:{...f.newConfig.github,appSlug:'other-app'}},
   {...f.newConfig,github:{...f.newConfig.github,installationId:'62'}},
   {...f.newConfig,privateKeyPath:join(f.parent,'different.pem')},
  ];
  for(const candidate of variants){
   f.config(f.nextConfig,candidate);
   assert.throws(()=>planDiagnosticRotation(f.input,f.root),/proposal blocked/);
  }
  f.config(f.nextConfig,f.newConfig);
  assert.throws(()=>planDiagnosticRotation({...f.input,nextConfig:f.priorConfig},f.root));
 }finally{f.cleanup();}
});
test('rotation fingerprint is invalidated by exact prior journal/config byte changes and new directory replacement',()=>{
 const f=rotationFixture();try{
  const plan=planDiagnosticRotation(f.input,f.root);
  const old=readFileSync(f.priorConfig,'utf8');
  writeFileSync(f.priorConfig,old+'\n');
  assert.throws(()=>verifyDiagnosticRotationPlan(f.input,f.root,plan.planDigest));
  writeFileSync(f.priorConfig,old);
  assert.deepEqual(verifyDiagnosticRotationPlan(f.input,f.root,plan.planDigest),plan);
  const replacement=join(f.parent,'epoch-c');mkdirSync(replacement,{mode:0o700});
  assert.throws(()=>verifyDiagnosticRotationPlan({...f.input,nextJournalDir:replacement},f.root,plan.planDigest));
  time=new Date(+time+60001);f.journal.reserve({...f.journal.read(),posts:2,lastPostAt:time.toISOString()});
  assert.throws(()=>verifyDiagnosticRotationPlan(f.input,f.root,plan.planDigest));
  assert.equal(planDiagnosticRotation(f.input,f.root).priorPosts,2);
  const latest=planDiagnosticRotation(f.input,f.root);
  renameSync(f.next,join(f.parent,'old-empty-epoch'));mkdirSync(f.next,{mode:0o700});
  assert.throws(()=>verifyDiagnosticRotationPlan(f.input,f.root,latest.planDigest));
 }finally{f.cleanup();}
});
test('active or unknown prior worker lock, occupied or overlapping destination, and absent prior journal all block',()=>{
 const f=rotationFixture();try{
  for(const lock of [join(f.prior,'di-relay-diagnostic-journal.lock'),join(f.state,'di-relay-diagnostic-journal.lock'),f.priorConfig+'.send.lock',f.nextConfig+'.send.lock']){
   writeFileSync(lock,'',{mode:0o600});
   assert.throws(()=>planDiagnosticRotation(f.input,f.root));rmSync(lock);
  }
  const held=acquireDirectoryLocks([f.prior]);
  try{assert.throws(()=>planDiagnosticRotation(f.input,f.root));}finally{held.releaseAll();}
  writeFileSync(f.priorConfig+'.rotation-pending.json','{}',{mode:0o600});
  assert.throws(()=>planDiagnosticRotation(f.input,f.root));rmSync(f.priorConfig+'.rotation-pending.json');
  writeFileSync(join(f.next,'existing'),'',{mode:0o600});
  assert.throws(()=>planDiagnosticRotation(f.input,f.root));rmSync(join(f.next,'existing'));
  for(const d of [f.prior,f.state,f.root]){
   assert.throws(()=>planDiagnosticRotation({...f.input,nextJournalDir:d},f.root));
  }
  const nested=join(f.prior,'nested');mkdirSync(nested,{mode:0o700});
  assert.throws(()=>planDiagnosticRotation({...f.input,nextJournalDir:nested},f.root));
  writeFileSync(join(f.prior,'di-relay-diagnostic-epoch.json'),'{}',{mode:0o600});
  assert.throws(()=>planDiagnosticRotation(f.input,f.root));
 }finally{f.cleanup();}
 const absent=rotationFixture({reserve:false});try{
  assert.throws(()=>planDiagnosticRotation(absent.input,absent.root));
 }finally{absent.cleanup();}
});
test('rotation checks private canonical paths, exact modes, owner and existing journal identity',()=>{
 const f=rotationFixture();try{
  chmodSync(f.next,0o755);assert.throws(()=>planDiagnosticRotation(f.input,f.root));chmodSync(f.next,0o700);
  chmodSync(f.prior,0o750);assert.throws(()=>planDiagnosticRotation(f.input,f.root));chmodSync(f.prior,0o700);
  chmodSync(f.nextConfig,0o644);assert.throws(()=>planDiagnosticRotation(f.input,f.root));chmodSync(f.nextConfig,0o600);
  const journal=join(f.prior,'di-relay-diagnostic-journal.json');
  chmodSync(journal,0o644);assert.throws(()=>planDiagnosticRotation(f.input,f.root));chmodSync(journal,0o600);
  const alias=join(f.parent,'alias');symlinkSync(f.next,alias);
  assert.throws(()=>planDiagnosticRotation({...f.input,nextJournalDir:alias},f.root));
  assert.throws(()=>planDiagnosticRotation({...f.input,nextJournalDir:f.next+'/../epoch-b'},f.root));
  const hard=join(f.parent,'hard');linkSync(journal,hard);
  assert.throws(()=>planDiagnosticRotation(f.input,f.root));rmSync(hard);
  if(process.getuid()===0){
   chownSync(f.next,65534,65534);assert.throws(()=>planDiagnosticRotation(f.input,f.root));chownSync(f.next,0,0);
  }
  assert.equal(planDiagnosticRotation(f.input,f.root).priorPosts,1);
  const before=readFileSync(journal);const corrupt=JSON.parse(before.toString('utf8'));corrupt.bindingDigest='f'.repeat(64);
  writeFileSync(journal,JSON.stringify(corrupt));assert.throws(()=>planDiagnosticRotation(f.input,f.root));
  writeFileSync(journal,before);assert.equal(planDiagnosticRotation(f.input,f.root).priorPosts,1);
 }finally{f.cleanup();}
});
test('previously reserved request identity is blocked even when reused in a new binding; no new acknowledgment granted',()=>{
 const f=rotationFixture();try{
  const plan=planDiagnosticRotation(f.input,f.root);
  const sameId={...request(),mailboxId:f.nextBinding.mailboxId};
  assert.deepEqual(checkDiagnosticRotationRequest(f.input,f.root,plan.planDigest,JSON.stringify(sameId)),
   {state:'blocked-previous-request',executionAuthorized:false,providerVerified:false});
  assert.deepEqual(checkDiagnosticRotationRequest(f.input,f.root,plan.planDigest,JSON.stringify({...sameId,messageId:'MSG-FRESH'})),
   {state:'unverified-candidate',executionAuthorized:false,providerVerified:false});
  assert.throws(()=>checkDiagnosticRotationRequest(f.input,f.root,plan.planDigest,JSON.stringify(request())));
  assert.throws(()=>checkDiagnosticRotationRequest(f.input,f.root,plan.planDigest,JSON.stringify({...sameId,sessionId:'SESSION-OTHER'})));
  assert.throws(()=>checkDiagnosticRotationRequest(f.input,f.root,'a'.repeat(64),JSON.stringify(sameId)));
  assert.equal(f.journal.read().posts,1);assert.deepEqual(readdirSync(f.next),[]);
 }finally{f.cleanup();}
});
test('rotation CLI is preview-only, requires explicit plan flag, prints no path or raw IDs and rejects execute',()=>{
 const f=rotationFixture();try{
  const cli=new URL('./di-diagnostic-rotation.mjs',import.meta.url);
  const run=args=>spawnSync(process.execPath,['--import','tsx',cli.pathname,...args],{encoding:'utf8'});
  const args=['--prior-config',f.priorConfig,'--prior-journal-dir',f.prior,
    '--next-config',f.nextConfig,'--next-journal-dir',f.next,'--state-dir',f.state];
  const preview=run([]);assert.equal(preview.status,0);assert.equal(JSON.parse(preview.stdout).executionAuthorized,false);
  const result=run([...args,'--plan']);assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).mode,'offline-first-rotation-plan');
  assert.equal(result.stdout.includes(f.parent),false);assert.equal(result.stdout.includes('MSG-Q'),false);
  assert.equal(run(args).status,1);assert.equal(run([...args,'--plan','--execute']).status,1);
  assert.deepEqual(readdirSync(f.next),[]);assert.equal(f.journal.read().posts,1);
 }finally{f.cleanup();}
});

test('B.2 protocol consumes exact B.1 plan and journal bytes without modifying private files',()=>{
 const f=rotationFixture();try{
  const path=join(f.prior,'di-relay-diagnostic-journal.json'),prior=readFileSync(path),plan=planDiagnosticRotation(f.input,f.root);
  const github=f.oldConfig.github;
  const r=appendDiagnosticRotationRecord([],null,{kind:'intent',observedAt:new Date(+time+1000).toISOString(),
   operatorConsentDigest:'e'.repeat(64),provider:{repository:github.repository,appId:github.appId,appSlug:github.appSlug,installationId:github.installationId},
   plan,priorBinding:github.binding,nextBinding:f.nextBinding,priorJournalRaw:prior.toString('utf8')});
  assert.equal(r.recovery.state,'intent-recorded');assert.equal(r.recovery.executionAuthorized,false);
  assert.deepEqual(readFileSync(path),prior);assert.deepEqual(readdirSync(f.next),[]);
 }finally{f.cleanup();}
});

test('V3 read uses same durable journal and reserve, never reads or posts spontaneously, fails without grant and preserves diagnostic fingerprint',async()=>{
 const root=temp(),dir=temp();try{
  time=new Date('2026-01-01T10:00:00.000Z');let journal=openDiagnosticJournal(dir,root,b);
  let collected=0,diagnosed=0,sent=[];
  const observe=()=>{collected++;return {schemaVersion:1,mode:'di-agent-observations',observedAt:now().toISOString(),status:'unavailable',sources:{observed:0,unknown:0,stale:0,incomplete:0},items:[],knownTotal:null,omittedKnown:null,readOnly:true,executionAuthorized:false,rawDataIncluded:false};};
  const q=(id='MSG-OBS-Q')=>({...request(id),schemaVersion:3,kind:'agent-observation-request',request:'di-agent-observations'});
  const tick=(i,grant=observe,send=async body=>sent.push(JSON.parse(body)),expected=['api'])=>diagnosticTick({binding:b,expectedServices:expected,journal,inbox:i,clock:now,collect:()=>{diagnosed++;return report();},collectAgentObservations:grant,send});
  // New read grant does not add unsolicited agent reports. Existing safe
  // diagnostic status remains independent of the grant.
   assert.equal((await tick(inbox(undefined,179))).state,'posted');assert.equal(collected,0);assert.equal(diagnosed,1);
  const fingerprint=journal.read().lastFingerprint;time=new Date(+time+300001);
   assert.equal((await tick(inbox(undefined,180))).state,'capacity-reserved');assert.equal(collected,0);
   await assert.rejects(tick(inbox(q(),199),null));assert.equal(collected,0);assert.equal(journal.read().posts,1);
   const pending=q();assert.equal((await tick(inbox(pending,199))).state,'posted');assert.equal(collected,1);assert.equal(diagnosed,1);
  assert.equal(sent[1].kind,'agent-observation-result');assert.equal(sent[1].schemaVersion,3);assert.equal(sent[1].replyTo,pending.messageId);assert.equal(sent[1].report.knownTotal,null);assert.equal(journal.read().lastFingerprint,fingerprint);
   time=new Date(+time+60001);journal=openDiagnosticJournal(dir,root,b);assert.equal((await tick(inbox(pending,199))).state,'capacity-reserved');assert.equal(collected,1);
   assert.equal((await tick(inbox(q('MSG-OBS-FULL'),200))).state,'limit-reached');assert.equal(collected,1);
   const uncertain=q('MSG-OBS-UNCERTAIN');await assert.rejects(tick(inbox(uncertain,180),observe,async()=>{throw Error('uncertain');}),/uncertain/);
   time=new Date(+time+60001);journal=openDiagnosticJournal(dir,root,b);assert.equal((await tick(inbox(uncertain,180))).state,'capacity-reserved');assert.equal(collected,2);assert.equal(journal.read().requests.length,2);
   await assert.rejects(tick(inbox({...uncertain,expiresAt:new Date(+now()+600000).toISOString()},180)));assert.equal(collected,2);
 }finally{rmSync(root,{recursive:true,force:true});rmSync(dir,{recursive:true,force:true});}
});

test('V3 rotation preview never grants execution and blocks a prior reserved ID across binding',()=>{
 const f=rotationFixture();try{
  const plan=planDiagnosticRotation(f.input,f.root);const old={...request(),schemaVersion:3,kind:'agent-observation-request',request:'di-agent-observations',mailboxId:f.nextBinding.mailboxId};
  assert.deepEqual(checkDiagnosticRotationRequest(f.input,f.root,plan.planDigest,JSON.stringify(old)),{state:'blocked-previous-request',executionAuthorized:false,providerVerified:false});
  assert.deepEqual(checkDiagnosticRotationRequest(f.input,f.root,plan.planDigest,JSON.stringify({...old,messageId:'MSG-OBS-FRESH'})),{state:'unverified-candidate',executionAuthorized:false,providerVerified:false});
 }finally{f.cleanup();}
});

test('agent observation CLI preview is offline; incomplete or overlapping local grant blocks before lock and signing key',()=>{
 const f=rotationFixture();try{
  const cli=values=>spawnSync(process.execPath,['--import','tsx',join(process.cwd(),'../../.github/scripts/di-diagnostic-relay.mjs'),...values],{encoding:'utf8',timeout:10000});
  const preview=cli([]);assert.equal(preview.status,0);assert.equal(JSON.parse(preview.stdout).externalNetworkUsed,false);
  const base=['--config',f.priorConfig,'--state-dir',f.prior,'--execute'];
  for(const flags of [['--agent-observation-dir',f.next],['--agent-observation-dir',f.prior,'--agent-observation-base-ref','relay/base','--agent-observation-head-ref','relay/head'],
    ['--agent-observation-dir',f.next,'--agent-observation-base-ref','relay/base','--agent-observation-head-ref','relay/base']]){
   const rejected=cli([...base,...flags]);assert.equal(rejected.status,1);assert(!rejected.stdout.includes(f.parent));assert(!rejected.stderr.includes(f.parent));
   assert(!readdirSync(f.prior).includes('di-relay-diagnostic-journal.lock'));
  }
 }finally{f.cleanup();}
});

function pinnedFixture(){
 const f=rotationFixture(),registry=join(f.parent,'registry');mkdirSync(registry,{mode:0o700});
 const source={instanceId:'INSTANCE-DEMO',adapter:'opencode',version:'2.6.6',mode:'external'};
 const selection={instanceId:source.instanceId,sessions:[{openCodeSessionId:'ses_example',agentId:'AGENT-DEMO',binding:null}]};
 const select=value=>writeFileSync(join(registry,'opencode-observer.json'),JSON.stringify(value),{mode:0o600});
 writeFileSync(join(registry,'registry.json'),JSON.stringify({schemaVersion:1,sources:[source]}),{mode:0o600});select(selection);
 const opts={config:f.priorConfig,dir:f.prior,agentGrant:{directory:registry,refs:{baseRef:'develop',headRef:'relay/private'}}};
 const cfg=()=>localRelayConfig(opts.config);
 const preview=()=>previewAgentObservation(opts,f.root,cfg()).agentObservation;
 const pinned=pin=>({...opts,agentGrant:{...opts.agentGrant,pin:{grantId:pin.grantId,grantDigest:pin.grantDigest,stateDigest:pin.stateDigest}}});
 return {...f,registry,selection,select,opts,cfg,preview,pinned};
}

test('operator preview through actual CLI is offline, no key read, no journal or lock write',()=>{
 const f=pinnedFixture();
 try{
  const path=fileURLToPath(new URL('./di-diagnostic-relay.mjs',import.meta.url));
  const cwd=fileURLToPath(new URL('../../apps/api/',import.meta.url));
  const before=readFileSync(join(f.prior,'di-relay-diagnostic-journal.json'));
  const flags=['--config',f.priorConfig,'--state-dir',f.prior,'--agent-observation-dir',f.registry,
   '--agent-observation-base-ref','develop','--agent-observation-head-ref','relay/private'];
  const invoke=args=>spawnSync(process.execPath,['--import','tsx',path,...args],{cwd,encoding:'utf8',timeout:10000});
  const help=invoke(['--help']);assert.equal(help.status,0);assert.equal(JSON.parse(help.stdout).capabilities.persistentAgentObservation,1);
  const preview=invoke([...flags,'--preview-agent-observation']);assert.equal(preview.status,0,preview.stderr);
  const output=JSON.parse(preview.stdout);
  assert.equal(output.mode,'local-agent-observation-grant-preview');assert.equal(output.externalNetworkUsed,false);assert.equal(output.executionAuthorized,false);
  assert(!preview.stdout.includes(f.parent));assert(!preview.stdout.includes('ses_example'));assert.match(output.agentObservation.grantDigest,/^[a-f0-9]{64}$/);
  assert.deepEqual(readFileSync(join(f.prior,'di-relay-diagnostic-journal.json')),before);
  assert.deepEqual(readdirSync(f.prior),['di-relay-diagnostic-journal.json']);
  for(const args of [[...flags,'--execute','--preview-agent-observation'],[...flags,'--preview-agent-observation','--agent-observation-grant-id',output.agentObservation.grantId],
   ['--config',f.priorConfig,'--state-dir',f.prior,'--preview-agent-observation']])assert.notEqual(invoke(args).status,0);
  // The actual managed execution path checks the expected pin before
  // opening the (deliberately absent) signing key. That absence prevents
  // even a matching grant from doing network I/O in this test.
  const grantArgs=['--agent-observation-grant-id',output.agentObservation.grantId,'--agent-observation-expected-digest',output.agentObservation.grantDigest,'--agent-observation-state-digest',output.agentObservation.stateDigest];
  const matched=invoke([...flags,...grantArgs,'--execute']);assert.notEqual(matched.status,0);
  assert(!matched.stdout.includes('agent-observation-revoked'));
  f.select({...f.selection,sessions:[{...f.selection.sessions[0],agentId:'AGENT-OTHER'}]});
  const mismatch=invoke([...flags,...grantArgs,'--execute']);assert.notEqual(mismatch.status,0);
  assert.deepEqual(JSON.parse(mismatch.stdout),{state:'agent-observation-revoked',executionAuthorized:false});
  f.select(f.selection);
  const restored=invoke([...flags,...grantArgs,'--execute']);assert.notEqual(restored.status,0);
  assert.deepEqual(JSON.parse(restored.stdout),{state:'agent-observation-revoked',executionAuthorized:false});
  assert.deepEqual(readFileSync(join(f.prior,'di-relay-diagnostic-journal.json')),before);
  assert(!readdirSync(f.prior).includes('di-relay-diagnostic-journal.lock'));
 }finally{f.cleanup();}
});

test('pinned startup authorizes only exact selected scope and mailbox, revocation survives restore and explicit new preview uses same journal',()=>{
 const f=pinnedFixture();
 try{
  const initial=f.preview(),opts=f.pinned(initial);
  const before=readFileSync(join(f.prior,'di-relay-diagnostic-journal.json'));
  const open=()=>openPinnedAgentObservation(opts,f.root,f.cfg());
  assert(open());assert(open());
  f.select({...f.selection,sessions:[...f.selection.sessions,{openCodeSessionId:'ses_other',agentId:'AGENT-OTHER',binding:null}]});
  assert.equal(open(),null);
  f.select(f.selection);assert.equal(open(),null);
  const renewal=f.preview();assert.notEqual(renewal.grantId,initial.grantId);assert.notEqual(renewal.grantDigest,initial.grantDigest);
  const fresh=f.pinned(renewal);assert(openPinnedAgentObservation(fresh,f.root,f.cfg()));
  f.config(f.priorConfig,{...f.oldConfig,github:{...f.oldConfig.github,binding:{...b,pullRequestNumber:3}}});
  assert.equal(openPinnedAgentObservation(fresh,f.root,f.cfg()),null);
  f.config(f.priorConfig,f.oldConfig);assert.equal(openPinnedAgentObservation(fresh,f.root,f.cfg()),null);
  const newPin=f.preview(),changed=f.pinned(newPin);changed.agentGrant.refs={...changed.agentGrant.refs,headRef:'relay/other'};
  assert.equal(openPinnedAgentObservation(changed,f.root,f.cfg()),null);
  const current=f.preview(),granted=f.pinned(current),live=openPinnedAgentObservation(granted,f.root,f.cfg());assert(live);
  f.select({...f.selection,sessions:[{...f.selection.sessions[0],agentId:'AGENT-OTHER'}]});
  assert.equal(live.read().status,'unavailable');assert.equal(live.read.isRevoked(),true);live.revoke();
  f.select(f.selection);assert.equal(openPinnedAgentObservation(granted,f.root,f.cfg()),null);
  const directoryPin=f.preview(),directoryOpts=f.pinned(directoryPin);
  renameSync(f.registry,f.registry+'-old');mkdirSync(f.registry,{mode:0o700});
  for(const name of ['registry.json','opencode-observer.json'])writeFileSync(join(f.registry,name),readFileSync(join(f.registry+'-old',name)),{mode:0o600});
  assert.equal(openPinnedAgentObservation(directoryOpts,f.root,f.cfg()),null);
  assert.deepEqual(readFileSync(join(f.prior,'di-relay-diagnostic-journal.json')),before);
  assert.equal(openDiagnosticJournal(f.prior,f.root,b).read().posts,1);
  for(const name of readdirSync(f.prior).filter(n=>n.startsWith('di-agent-observation-revoked-')))assert.equal(lstatSync(join(f.prior,name)).mode&0o777,0o600);
 }finally{f.cleanup();}
});

test('scope revocation storage is bounded and fails closed without deleting markers or journal',()=>{
 const f=pinnedFixture();
 try{
  const pin=f.preview(),opts=f.pinned(pin);
  for(let n=0;n<100;n++)writeFileSync(join(f.prior,'di-agent-observation-revoked-'+n),'',{mode:0o600});
  assert.equal(openPinnedAgentObservation(opts,f.root,f.cfg()),null);
  assert.equal(readdirSync(f.prior).length,101);
  assert.equal(openDiagnosticJournal(f.prior,f.root,b).read().posts,1);
 }finally{f.cleanup();}
});

test('explicit stopped removal needs exact original state and exclusive existing journal lock',()=>{
 const f=pinnedFixture();
 try{
  const pin=f.preview(),opts=f.pinned(pin),before=readFileSync(join(f.prior,'di-relay-diagnostic-journal.json'));
  const state=openAgentObservationState(f.prior);
  const release=lockDiagnosticState(f.prior,state);
  assert.throws(()=>revokeStoppedAgentObservation(f.prior,pin));
  assert(openPinnedAgentObservation(opts,f.root,f.cfg(),state));
  release();
  revokeStoppedAgentObservation(f.prior,pin);
  assert.equal(openPinnedAgentObservation(opts,f.root,f.cfg(),state),null);
  const fresh=f.preview(),freshOpts=f.pinned(fresh);
  assert(openPinnedAgentObservation(freshOpts,f.root,f.cfg(),state));
  renameSync(f.prior,f.prior+'-old');mkdirSync(f.prior,{mode:0o700});
  assert.throws(()=>state.assertCurrent());
  assert.throws(()=>state.revoke(fresh.grantId));
  assert.throws(()=>revokeStoppedAgentObservation(f.prior,fresh));
  assert.throws(()=>openPinnedAgentObservation(freshOpts,f.root,f.cfg()));
  assert.deepEqual(readdirSync(f.prior),[]);
  assert.deepEqual(readFileSync(join(f.prior+'-old','di-relay-diagnostic-journal.json')),before);
 }finally{f.cleanup();}
});

test('production poll preserves definitive mailbox mismatch for durable revocation, not transient/unknown failure',async()=>{
 const f=pinnedFixture();
 try{
  const pin=f.preview(),opts=f.pinned(pin),events=[];
  const grant=openPinnedAgentObservation(opts,f.root,f.cfg());assert(grant);
  const poll=error=>pollDiagnosticInbox({inbox:async()=>{throw error;}},0);
  assert.deepEqual(await poll(new GitHubRelayTransientError()),{inbox:undefined,delay:120000,retries:1});
  assert(openPinnedAgentObservation(opts,f.root,f.cfg()));
  await assert.rejects(poll(new Error('unverified response')),error=>{
   revokeManagedMailboxMismatch(error,grant,event=>events.push(event));return !(error instanceof GitHubRelayMailboxMismatchError);
  });
  assert(openPinnedAgentObservation(opts,f.root,f.cfg()));assert.deepEqual(events,[]);
  await assert.rejects(poll(new GitHubRelayMailboxMismatchError()),error=>{
   revokeManagedMailboxMismatch(error,grant,event=>events.push(event));return error instanceof GitHubRelayMailboxMismatchError;
  });
  assert.deepEqual(events,['agent-observation-revoked']);
  assert.equal(openPinnedAgentObservation(opts,f.root,f.cfg()),null);
  assert.equal(openDiagnosticJournal(f.prior,f.root,b).read().posts,1);
 }finally{f.cleanup();}
});
test('directory gate release never unlinks a foreign lock in a replaced diagnostic directory',()=>{
 const f=pinnedFixture();
 try{
  const state=openAgentObservationState(f.prior),release=lockDiagnosticState(f.prior,state);
  assert.throws(()=>lockDiagnosticState(f.prior,state));
  renameSync(f.prior,f.prior+'-old');mkdirSync(f.prior,{mode:0o700});
  const lock='di-relay-diagnostic-journal.lock';
  writeFileSync(join(f.prior,lock),'foreign',{mode:0o600});
  assert.throws(release);assert.equal(readFileSync(join(f.prior,lock),'utf8'),'foreign');
  assert.equal(readdirSync(join(f.prior+'-old')).includes(lock),false);
 }finally{f.cleanup();}
});

test('worker directory gate reuse in same config/journal directory preserves exclusion, markers and legacy locks',async()=>{
 const f=rotationFixture();try{
  const configInside=join(f.prior,'config.json');
  writeFileSync(configInside,JSON.stringify(f.oldConfig),{mode:0o600});
  const state=openAgentObservationState(f.prior);
  const release=lockDiagnosticState(f.prior,state);
  assert.equal(typeof release.directoryLock?.assertHeld,'function');
  let sent=0;
  await withLocalRelaySendLock(configInside,async()=>{sent++;},release.directoryLock);
  assert.equal(sent,1);
  await assert.rejects(withLocalRelaySendLock(configInside,async()=>{}));
  writeFileSync(configInside+'.send.lock','foreign-send',{mode:0o600});
  await assert.rejects(withLocalRelaySendLock(configInside,async()=>{},release.directoryLock));
  assert.equal(readFileSync(configInside+'.send.lock','utf8'),'foreign-send');
  rmSync(configInside+'.send.lock');
  const legacyJournal=join(f.prior,'di-relay-diagnostic-journal.lock');
  writeFileSync(legacyJournal,'foreign-journal',{mode:0o600});
  await assert.rejects(withLocalRelaySendLock(configInside,async()=>{},release.directoryLock));
  assert.equal(readFileSync(legacyJournal,'utf8'),'foreign-journal');
  rmSync(legacyJournal);
  const pendingRaw=rotationPendingRaw({schemaVersion:1,mode:'offline-diagnostic-rotation-pending',
   transitionId:'123e4567-e89b-42d3-a456-426614174000',planDigest:'a'.repeat(64),consentDigest:'b'.repeat(64),
   role:'destination',configSha256:createHash('sha256').update(readFileSync(configInside)).digest('hex')});
  writeFileSync(rotationPendingPath(configInside),pendingRaw,{mode:0o600});
  await assert.rejects(withLocalRelaySendLock(configInside,async()=>{},release.directoryLock));
  rmSync(rotationPendingPath(configInside));
  release();
  await withLocalRelaySendLock(configInside,async()=>{sent++;});
  assert.equal(sent,2);
  assert.equal(existsSync(join(f.prior,'di-relay-diagnostic-journal.lock')),false);
 }finally{f.cleanup();}
});

test('diagnostic send gate is acquired before durable reservation; sibling-config contention leaves journal intact and retry posts once',async()=>{
 const f=rotationFixture();try{
  time=new Date('2026-01-01T10:01:01.000Z');
  const clockTime=new Date(time);
  const env=request('MSG-SEND-GATE'),box=inbox(env),journalPath=join(f.prior,'di-relay-diagnostic-journal.json');
  const rawBefore=readFileSync(journalPath),stateBefore=f.journal.read();
  let release=()=>{};
  const held=withLocalRelaySendLock(f.nextConfig,()=>new Promise(resolve=>{release=resolve;}));
  const sent=[];
  let reservedBeforePost=false;
  const tick=()=>diagnosticTick({binding:b,expectedServices:['api','web'],journal:f.journal,inbox:box,
   clock:()=>clockTime,collect:async()=>report(),
   withSendGate:async run=>{
    const gate=tryAcquireLocalRelaySendGate(f.priorConfig);
    if(!gate)return {state:'send-gate-busy',sent:false};
    try{return await run();}finally{gate.release();}
   },
   send:async(body,confirm)=>{
    reservedBeforePost=f.journal.read().posts===stateBefore.posts+1&&
     JSON.parse(readFileSync(journalPath,'utf8')).requests.length===stateBefore.requests.length+1;
    sent.push({body,confirm});
   }});
  const busy=await tick();
  assert.deepEqual(busy,{state:'send-gate-busy',sent:false});
  assert.deepEqual(f.journal.read(),stateBefore);
  assert.deepEqual(readFileSync(journalPath),rawBefore);
  assert.equal(sent.length,0);
  release();await held;
  const posted=await tick();
  assert.equal(posted.state,'posted');assert.equal(posted.sent,true);assert.equal(sent.length,1);
  assert.equal(reservedBeforePost,true);
  assert.equal(f.journal.read().posts,stateBefore.posts+1);
  assert.equal(f.journal.read().requests.length,stateBefore.requests.length+1);
  const rawAfter=readFileSync(journalPath);
  time=new Date('2026-01-01T10:07:00.000Z');
  const clockLater=new Date(time);
  const replay=await diagnosticTick({binding:b,expectedServices:['api','web'],journal:f.journal,inbox:box,
   clock:()=>clockLater,collect:async()=>report(),
   withSendGate:async run=>{
    const gate=tryAcquireLocalRelaySendGate(f.priorConfig);
    if(!gate)return {state:'send-gate-busy',sent:false};
    try{return await run();}finally{gate.release();}
   },
   send:async()=>{sent.push({replay:true});}});
  assert.equal(replay.sent,false);assert.equal(sent.length,1);
  assert.deepEqual(readFileSync(journalPath),rawAfter);
 }finally{f.cleanup();}
});

test('planner B.1 and B.4 contract reject the same config layouts before mutation',()=>{
 const f=rotationFixture();try{
  const priorInside=join(f.state,'prior.json'),nextInside=join(f.prior,'next.json');
  writeFileSync(priorInside,readFileSync(f.priorConfig),{mode:0o600});
  writeFileSync(nextInside,readFileSync(f.nextConfig),{mode:0o600});
  assert.throws(()=>planDiagnosticRotation({...f.input,priorConfig:priorInside},f.root));
  assert.throws(()=>planDiagnosticRotation({...f.input,nextConfig:nextInside},f.root));
  const loose=join(f.parent,'loose');mkdirSync(loose,{mode:0o755});
  const looseConfig=join(loose,'prior.json');
  writeFileSync(looseConfig,readFileSync(f.priorConfig),{mode:0o600});
  const looseInput={...f.input,priorConfig:looseConfig};
  assert.throws(()=>planDiagnosticRotation(looseInput,f.root));
  assert.throws(()=>previewDiagnosticRotationActivation(looseInput,f.root));
  writeFileSync(join(f.state,'di-relay-diagnostic-transition.json'),'{}',{mode:0o600});
  assert.throws(()=>planDiagnosticRotation(f.input,f.root));
  rmSync(join(f.state,'di-relay-diagnostic-transition.json'));
  assert.equal(planDiagnosticRotation(f.input,f.root).mode,'offline-first-rotation-plan');
 }finally{f.cleanup();}
});

test('pending durable markers block worker creation and sends until exact completion',async()=>{
 const f=rotationFixture();try{
  writeFileSync(join(f.next,'di-relay-diagnostic-transition.json'),'{}',{mode:0o600});
  assert.throws(()=>openDiagnosticJournal(f.next,f.root,f.nextBinding));
  assert.equal(readdirSync(f.next).includes('di-relay-diagnostic-journal.json'),false);
  const pendingRaw=rotationPendingRaw({schemaVersion:1,mode:'offline-diagnostic-rotation-pending',
   transitionId:'123e4567-e89b-42d3-a456-426614174000',planDigest:'a'.repeat(64),consentDigest:'b'.repeat(64),
   role:'destination',configSha256:'c'.repeat(64)});
  const pending=rotationPendingPath(f.nextConfig),completed=rotationCompletedPath(f.nextConfig);
  writeFileSync(pending,pendingRaw,{mode:0o600});
  await assert.rejects(withLocalRelaySendLock(f.nextConfig,async()=>{}));
  writeFileSync(completed,rotationCompletedRaw({schemaVersion:1,mode:'offline-diagnostic-rotation-completed',
   pendingSha256:createHash('sha256').update(pendingRaw).digest('hex')}),{mode:0o600});
  await withLocalRelaySendLock(f.nextConfig,async()=>{});
 }finally{f.cleanup();}
});

test('V4 pilot reservation is retained by offline rotation and cannot authorize replay',()=>{
 const f=rotationFixture({reserve:false});try{
  const grantId='e99354c1-a74f-4479-a0af-bd167cdbf23b',id='MSG-PILOT-'+grantId.replace(/-/g,'').toUpperCase();
  const old={...request(id),schemaVersion:4,grantId,kind:'agent-pilot-request',request:'di-agent-create-queue-pilot'};
  f.journal.reserve({...f.journal.read(),posts:1,lastPostAt:time.toISOString(),lastFingerprint:'a'.repeat(64),requests:[{id,digest:relayEnvelopeConfirmation(JSON.stringify(old))}]});
  const plan=planDiagnosticRotation(f.input,f.root);const moved={...old,mailboxId:f.nextBinding.mailboxId};
  assert.deepEqual(checkDiagnosticRotationRequest(f.input,f.root,plan.planDigest,JSON.stringify(moved)),{state:'blocked-previous-request',executionAuthorized:false,providerVerified:false});
 }finally{f.cleanup();}
});


test('B.4 offline activation retires old source and destination runtime keeps cooldown plus ancestor replay guard',async()=>{
 const f=rotationFixture();try{
  const plan=planDiagnosticRotation(f.input,f.root);
  assert.equal(previewDiagnosticRotationActivation(f.input,f.root).planDigest,plan.planDigest);
  const before=readFileSync(join(f.prior,'di-relay-diagnostic-journal.json'));
  const result=activateDiagnosticRotation(f.input,f.root,{planDigest:plan.planDigest,consentDigest:'d'.repeat(64)});
  assert.equal(result.status,'activated');assert.equal(result.providerVerified,false);
  assert.deepEqual(readFileSync(join(f.prior,'di-relay-diagnostic-journal.json')),before);
  assert.throws(()=>openDiagnosticJournal(f.prior,f.root,b));
  assert.throws(()=>openAgentObservationState(f.prior));
  let journal=openDiagnosticJournal(f.next,f.root,f.nextBinding);
  const state=journal.read();
  assert.equal(state.schemaVersion,2);assert.equal(state.mode,'activated-diagnostic-journal');
  assert.equal(state.posts,0);assert.deepEqual(state.requests,[]);assert.equal(state.ancestors.length,1);
  assert.equal(state.lastPostAt,new Date('2026-01-01T10:00:00.000Z').toISOString());
  assert.equal(state.lastFingerprint,'a'.repeat(64));
  const sent=[];const clockAt=ms=>{time=new Date(ms);return now;};
  const tick=(inboxState,ms)=>diagnosticTick({binding:f.nextBinding,expectedServices:[],journal,inbox:inboxState,
   clock:clockAt(ms),collect:async()=>report(),send:async body=>{sent.push(JSON.parse(body));}});
  const last=Date.parse(state.lastPostAt);
  assert.equal((await tick(inbox(undefined,1),last+30000)).state,'cooldown');
  const moved={...request(),mailboxId:f.nextBinding.mailboxId};
  await assert.rejects(tick(inbox(moved,2),last+300001));
  assert.equal(sent.length,0);
  const fresh={...request('MSG-FRESH-B4'),mailboxId:f.nextBinding.mailboxId};
  assert.equal((await tick(inbox(fresh,2),last+300001)).state,'posted');
  assert.equal(sent.length,1);assert.equal(sent[0].kind,'diagnostic-result');
  journal=openDiagnosticJournal(f.next,f.root,f.nextBinding);
  assert.equal(journal.read().posts,1);assert.deepEqual(journal.read().ancestors,state.ancestors);
  assert.equal(journal.read().requests.length,1);
 }finally{for(const dir of [f.prior,f.state]){try{chmodSync(dir,0o700);}catch{/* fixture cleanup best effort */}}f.cleanup();}
});

test('byte-aware capacity prices the full serialized ancestor and current reservation lists',()=>{
 const records=(prefix,n)=>Array.from({length:n},(_,i)=>({id:'MSG-'+prefix+String(i).padStart(58,'0'),digest:'b'.repeat(64)}));
 const state={schemaVersion:2,mode:'activated-diagnostic-journal',bindingDigest:'a'.repeat(64),
  lastFingerprint:'a'.repeat(64),lastPostAt:'2026-01-01T10:00:00.000Z',posts:0,requests:[],ancestors:records('A',100)};
 assert.equal(Buffer.byteLength(JSON.stringify(state)),15203);
 assert.deepEqual(diagnosticCapacity(inbox(),state),{remaining:7,nearCapacity:true,full:false});
 assert.equal(diagnosticCapacity(inbox(undefined,196),state).remaining,4);
 assert.deepEqual(diagnosticCapacity(inbox(),{...state,posts:7,requests:records('B',7)}),{remaining:0,nearCapacity:true,full:true});
 assert.throws(()=>diagnosticCapacity(inbox(),{...state,requests:null}));
 assert.throws(()=>diagnosticCapacity(inbox(),{...state,posts:1,requests:records('A',1)}));
 assert.throws(()=>diagnosticCapacity(inbox(),{...state,posts:100,requests:records('B',100)}));
 const legacy={schemaVersion:1,bindingDigest:state.bindingDigest,lastFingerprint:null,lastPostAt:null,posts:0,requests:[]};
 for(let n=0;n<=100;n++){
  const j=n===0?legacy:{...legacy,posts:n,lastFingerprint:state.lastFingerprint,lastPostAt:state.lastPostAt,requests:records('A',n)};
  assert.equal(diagnosticCapacity(inbox(),j).remaining,100-n);
 }
});

test('byte-aware capacity preserves all legacy slots, then reserves only provably fitting replies after dense rotation',async()=>{
 const f=rotationFixture({reserve:false});
 const maxId=(prefix,n)=>'MSG-'+prefix+String(n).padStart(58,'0');
 try{
  assert.deepEqual(diagnosticCapacity(inbox(),f.journal.read()),{remaining:100,nearCapacity:false,full:false});
  for(let n=0;n<100;n++){
   time=new Date(+time+60001);const previous=f.journal.read(),m=request(maxId('A',n));
   assert.equal(diagnosticCapacity(inbox(),previous).remaining,100-n);
   f.journal.reserve({...previous,posts:n+1,lastPostAt:time.toISOString(),lastFingerprint:'a'.repeat(64),
    requests:[...previous.requests,{id:m.messageId,digest:relayEnvelopeConfirmation(JSON.stringify(m))}]});
  }
  const old=readFileSync(join(f.prior,'di-relay-diagnostic-journal.json'));
  assert.equal(diagnosticCapacity(inbox(),f.journal.read()).remaining,0);
  const plan=planDiagnosticRotation(f.input,f.root);
  const activated=activateDiagnosticRotation(f.input,f.root,{planDigest:plan.planDigest,consentDigest:'d'.repeat(64)});
  assert.equal(activated.status,'activated');
  let journal=openDiagnosticJournal(f.next,f.root,f.nextBinding);
  const initial=journal.read();
  assert.equal(initial.ancestors.length,100);
  assert.deepEqual(diagnosticCapacity(inbox(),initial),{remaining:7,nearCapacity:true,full:false});
  assert.equal(diagnosticCapacity(inbox(undefined,196),initial).remaining,4);
  assert.throws(()=>diagnosticCapacity(inbox(),{...initial,ancestors:[] ,requests:null}));
  assert.throws(()=>diagnosticCapacity(inbox(),{...initial,requests:[{id:maxId('A',0),digest:'a'.repeat(64)}],posts:1}));
  let collected=0,sent=0;
  const tick=i=>diagnosticTick({binding:f.nextBinding,expectedServices:['api'],journal,inbox:i,clock:now,
   collect:async()=>{collected++;return report();},send:async()=>{sent++;}});
  time=new Date(+time+300001);
  assert.deepEqual(await tick(inbox()),{state:'capacity-reserved',sent:false});
  assert.equal(collected,0);
  const replay={...request(maxId('A',0)),mailboxId:f.nextBinding.mailboxId};
  await assert.rejects(tick(inbox(replay)));
  assert.equal(collected,0);
  for(let n=0;n<7;n++){
   time=new Date(+time+60001);
   const fresh={...request(maxId('B',n)),mailboxId:f.nextBinding.mailboxId};
   assert.equal((await tick(inbox(fresh,n*2+1))).state,'posted');
   journal=openDiagnosticJournal(f.next,f.root,f.nextBinding);
   assert.deepEqual(journal.read().ancestors,initial.ancestors);
   assert.equal(diagnosticCapacity(inbox(),journal.read()).remaining,6-n);
  }
  time=new Date(+time+60001);
  const full=journal.read();
  const next={...full,posts:full.posts+1,lastPostAt:time.toISOString(),
   requests:[...full.requests,{id:maxId('B',7),digest:'b'.repeat(64)}]};
  assert(Buffer.byteLength(JSON.stringify(next))>16*1024);
  assert.throws(()=>journal.reserve(next));
  assert.deepEqual(await tick(inbox({...request(maxId('B',7)),mailboxId:f.nextBinding.mailboxId},15)),{state:'limit-reached',sent:false});
  assert.deepEqual(journal.read(),full);
  assert.deepEqual(readFileSync(join(f.prior,'di-relay-diagnostic-journal.json')),old);
  assert.equal(collected,7);assert.equal(sent,7);
 }finally{for(const dir of [f.prior,f.state]){try{chmodSync(dir,0o700);}catch{/* fixture cleanup best effort */}}f.cleanup();}
});

test('rotation activation 0500 on journal dirs leaves separate doctor snapshots and locks usable',async()=>{
 const f=rotationFixture(),doctor=join(f.parent,'doctor-state');mkdirSync(doctor,{mode:0o700});
 try{
  const at=new Date('2026-01-01T10:00:00.000Z');
  const l=logProjector();l.push('stdout',Buffer.from('Application bundle generation complete\n'));l.finish();
  const rec={schemaVersion:1,service:'web',attempt:'00000000-0000-4000-8000-000000000001',checkoutSha:'0'.repeat(40),startedAt:at.toISOString(),observedAt:at.toISOString(),stage:'running',exitCode:null,signal:null,logs:l.snapshot()};
  writeDiagnosticRecord(doctor,f.root,rec);
  const plan=planDiagnosticRotation(f.input,f.root);
  const result=activateDiagnosticRotation(f.input,f.root,{planDigest:plan.planDigest,consentDigest:'f'.repeat(64)});
  assert.equal(result.status,'activated');
  assert.equal(lstatSync(f.state).mode&0o777,0o500);
  assert.equal(lstatSync(f.prior).mode&0o777,0o500);
  assert.equal(lstatSync(doctor).mode&0o777,0o700);
  assert.equal(readDiagnosticRecord(doctor,f.root,'web',at).status,'observed');
  writeDiagnosticRecord(doctor,f.root,{...rec,attempt:'00000000-0000-4000-8000-000000000002'});
  writeFileSync(join(doctor,'di-web-diagnostics.json.lock'),'',{mode:0o600});
  assert.equal(existsSync(join(f.state,'di-web-diagnostics.json')),false);
  const opts={dir:f.state,doctorDir:doctor};
  const report=await doctorCollector(f.root,opts,{node:'24.24.0',probe:async()=> 'not-listening',now:at,git:()=>({sha:null,trackedChanges:'unknown'})})();
  assert.equal(report.logs.web.status,'observed');
 }finally{for(const dir of [f.prior,f.state]){try{chmodSync(dir,0o700);}catch{/* fixture cleanup best effort */}}f.cleanup();}
});

test('B.4 missing or altered epoch marker and legacy journal in active epoch are rejected',()=>{
 const bindHash=f=>createHash('sha256').update(JSON.stringify(parseRelayBinding(f.nextBinding))).digest('hex');
 const a=rotationFixture();try{
  const journal={schemaVersion:2,mode:'activated-diagnostic-journal',bindingDigest:bindHash(a),
   lastFingerprint:'a'.repeat(64),lastPostAt:'2026-01-01T10:00:00.000Z',posts:0,requests:[],ancestors:[]};
  writeFileSync(join(a.next,'di-relay-diagnostic-journal.json'),JSON.stringify(journal),{mode:0o600});
  assert.throws(()=>openDiagnosticJournal(a.next,a.root,a.nextBinding));
 }finally{a.cleanup();}
 const b=rotationFixture();try{
  const journal={schemaVersion:1,bindingDigest:bindHash(b),
   lastFingerprint:'a'.repeat(64),lastPostAt:'2026-01-01T10:00:00.000Z',posts:0,requests:[]};
  writeFileSync(join(b.next,'di-relay-diagnostic-journal.json'),JSON.stringify(journal),{mode:0o600});
  assert.throws(()=>openDiagnosticJournal(b.next,b.root,b.nextBinding));
 }finally{b.cleanup();}
 const activated=()=>{const f=rotationFixture();
   activateDiagnosticRotation(f.input,f.root,{planDigest:planDiagnosticRotation(f.input,f.root).planDigest,consentDigest:'e'.repeat(64)});
   return f;};
 const cleanup=f=>{for(const dir of [f.prior,f.state]){try{chmodSync(dir,0o700);}catch{/* fixture cleanup best effort */}}f.cleanup();};
 // Epoch present + journal deleted must never fall back to creating an empty journal.
 const c=activated();try{
  rmSync(join(c.next,'di-relay-diagnostic-journal.json'));
  assert.throws(()=>openDiagnosticJournal(c.next,c.root,c.nextBinding));
  assert.throws(()=>openDiagnosticJournal(c.next,c.root,b));
  assert.equal(readdirSync(c.next).includes('di-relay-diagnostic-journal.json'),false);
 }finally{cleanup(c);}
 // Corrupt marker must be rejected even with a valid v2 journal; deleting it must not fall back to legacy.
 const d=activated();try{
  const epochPath=join(d.next,'di-relay-diagnostic-epoch.json'),good=readFileSync(epochPath);
  writeFileSync(epochPath,good.subarray(0,Math.floor(good.length/2)),{mode:0o600});
  assert.throws(()=>openDiagnosticJournal(d.next,d.root,d.nextBinding));
  rmSync(epochPath);
  assert.throws(()=>openDiagnosticJournal(d.next,d.root,d.nextBinding));
  assert.equal(readdirSync(d.next).includes('di-relay-diagnostic-epoch.json'),false);
 }finally{cleanup(d);}
 // A legacy v1 journal is rejected whenever the activation marker exists.
 const e=activated();try{
  const legacy={schemaVersion:1,bindingDigest:bindHash(e),lastFingerprint:'a'.repeat(64),
   lastPostAt:'2026-01-01T10:00:00.000Z',posts:0,requests:[]};
  writeFileSync(join(e.next,'di-relay-diagnostic-journal.json'),JSON.stringify(legacy),{mode:0o600});
  assert.throws(()=>openDiagnosticJournal(e.next,e.root,e.nextBinding));
 }finally{cleanup(e);}
});

test('doctor final sampling avoids redundant durable diagnostic status reservations; genuine change and explicit request retained',async()=>{
 const root=temp(),dir=temp(),referenceDir=temp(),doctor=temp();try{
  const epoch=Date.parse('2026-01-01T10:00:00.000Z');
  const log=logProjector();log.push('stdout',Buffer.from('Developer Intelligence API listening on loopback\n'));log.finish();
  const record={schemaVersion:1,service:'api',attempt:'00000000-0000-4000-8000-000000000001',checkoutSha:null,startedAt:new Date(epoch).toISOString(),observedAt:new Date(epoch).toISOString(),stage:'running',exitCode:null,signal:null,logs:log.snapshot()};
  const simulate=async (journalDir,legacy)=>{
   let journal=openDiagnosticJournal(journalDir,root,b);const sent=[];let tick=epoch;
   const check=async(i,old=false,requestEnvelope)=>{
    tick=epoch+i*301000;const start=tick;
    writeDiagnosticRecord(doctor,root,{...record,observedAt:new Date(old?start-120001:start).toISOString()});
    const result=await diagnosticTick({binding:b,expectedServices:['api'],journal,inbox:inbox(requestEnvelope,sent.length+(requestEnvelope?1:0)),clock:()=>new Date(tick),
     collect:()=>collectDoctor(root,{stateDir:doctor,node:'24.24.0',git:()=>({sha:null,trackedChanges:'unknown'}),...(legacy?{now:new Date(start)}:{}),clock:()=>new Date(tick),probe:async key=>{
      if(key==='api'&&!old&&i%2===1){tick+=5;writeDiagnosticRecord(doctor,root,{...record,observedAt:new Date(tick).toISOString()});}
      if(key==='proxy')tick+=1;return 'healthy';
     }}),send:async(body,digest)=>{assert.equal(relayEnvelopeConfirmation(body),digest);sent.push(JSON.parse(body));}});
    journal=openDiagnosticJournal(journalDir,root,b);return result;
   };
   for(let i=0;i<10;i++)await check(i);
   const before=journal.read().posts;
   if(!legacy){assert.equal(before,1);assert.equal(sent[0].report.logs.api.status,'observed');assert.equal((await check(10,true)).sent,true);assert.equal(sent[1].report.logs.api.status,'historical');
    const createdAt=new Date(epoch+11*301000).toISOString(),expiresAt=new Date(epoch+11*301000+600000).toISOString();const req={...request('MSG-FRESH-REQUEST'),createdAt,expiresAt};
    assert.equal((await check(11,true,req)).sent,true);assert.equal(sent[2].replyTo,req.messageId);assert.equal(journal.read().posts,3);assert.equal(journal.read().requests.length,1);
   }
   return before;
  };
  // Reproduce the former pre-probe time semantics with the same ten status
  // changes and actual journal writes. New collector must not spend 9 slots.
  assert.equal(await simulate(referenceDir,true),10);assert.equal(await simulate(dir,false),1);
 }finally{for(const path of [root,dir,referenceDir,doctor])rmSync(path,{recursive:true,force:true});}
});

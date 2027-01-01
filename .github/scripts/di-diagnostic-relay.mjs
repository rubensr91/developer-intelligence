import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { collectDoctor } from './di-doctor.mjs';
import { parseDiagnosticReport, diagnosticStatusProjection, expectedServicesSchema } from '../../apps/api/src/delivery/relay-diagnostics.ts';
import { openRelayAgentObservationGrant, relayAgentObservationReportSchema } from '../../apps/api/src/delivery/relay-agent-observation.ts';
import { parseRelayBinding, parseRelayEnvelope } from '../../apps/api/src/delivery/relay.ts';
import { createGitHubRelayTransport, relayEnvelopeConfirmation, GitHubRelayTransientError, GitHubRelayMailboxMismatchError, GITHUB_RELAY_MAILBOX_LIMIT, relayAgentObservationRefsSchema } from '../../apps/api/src/delivery/relay-github.ts';
import relayLimits from '../../apps/api/src/delivery/relay-limits.js';
import { localRelayConfig, privateRelayFile, tryAcquireLocalRelaySendGate, withLocalRelaySendLock } from '../../apps/api/src/delivery/relay-local-config.ts';
import { canonicalDeliveryJson, decodeDeliveryJson } from '../../apps/api/src/delivery/snapshots.ts';
import { agentObservationGrantId, openAgentObservationState, lockDiagnosticState } from './di-agent-observation-grant.mjs';
import { readArmedPilot, pilotTick } from './di-remote-agent-pilot.mjs';
import { assertDiagnosticRuntimeHandoff, assertDiagnosticRuntimeNotRetired, hasDiagnosticRuntimeEpochMarker, hasDiagnosticRuntimeTransitionMarker, verifyDiagnosticRuntimeActivation } from '../../apps/api/src/delivery/diagnostic-rotation-activation.ts';
import { bootstrapRequestFromEnv, runRotationStartupBootstrapChild, verifiedLeaseView } from './di-rotation-startup-bootstrap.mjs';
import { diagnosticLeaseDecision } from './di-rotation-startup-guard.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..'), minRequestMs=60_000,minStatusMs=300_000;
const hex=/^[a-f0-9]{64}$/, msg=/^MSG-[A-Z0-9_-]{1,59}$/;
const invalid=()=>new Error('DI diagnostic relay blocked or journal invalid');
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const iso=s=>typeof s==='string'&&Number.isFinite(Date.parse(s))&&new Date(Date.parse(s)).toISOString()===s;
const inside=(root,p)=>{const r=relative(root,p);return r===''||(!r.startsWith('../')&&r!=='..'&&!isAbsolute(r));};
function directory(dir,root){if(process.getuid===undefined||!isAbsolute(dir)||resolve(dir)!==dir||realpathSync(dir)!==dir||inside(root,dir)||inside(dir,root))throw invalid();const s=lstatSync(dir);if(!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077)!==0)throw invalid();}
function exists(path){try{const s=lstatSync(path);if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)!==0||s.nlink!==1||s.size>16384)throw invalid();return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function configVersion(path){
 const {dev,ino,mode,uid,nlink,size,mtimeNs,ctimeNs}=lstatSync(path,{bigint:true});
 return [dev,ino,mode,uid,nlink,size,mtimeNs,ctimeNs].join(':');
}
const { RELAY_DIAGNOSTIC_JOURNAL_BYTES } = relayLimits;
const journalPostLimit=100;
const pilotMailboxThreshold=80;
const reservationList=a=>Array.isArray(a)&&a.length<=journalPostLimit&&new Set(a.map(r=>r.id)).size===a.length&&a.every(r=>r&&Object.keys(r).sort().join(',')==='digest,id'&&typeof r.id==='string'&&msg.test(r.id)&&typeof r.digest==='string'&&hex.test(r.digest));
const legacyJournalKeys='bindingDigest,lastFingerprint,lastPostAt,posts,requests,schemaVersion';
const activatedJournalKeys='ancestors,bindingDigest,lastFingerprint,lastPostAt,mode,posts,requests,schemaVersion';
function validJournal(j,bind){
 const keys=j&&Object.keys(j).sort().join(',');
 const versionOk=keys===legacyJournalKeys?j.schemaVersion===1:
  keys===activatedJournalKeys?j.schemaVersion===2&&j.mode==='activated-diagnostic-journal'&&reservationList(j.ancestors)&&
   !j.ancestors.some(a=>j.requests.some(r=>r.id===a.id)):false;
  return !!j&&versionOk&&j.bindingDigest===bind&&Number.isInteger(j.posts)&&j.posts>=0&&j.posts<=journalPostLimit&&
  (j.lastPostAt===null||iso(j.lastPostAt))&&(j.lastFingerprint===null||(typeof j.lastFingerprint==='string'&&hex.test(j.lastFingerprint)))&&
  Array.isArray(j.requests)&&j.requests.length<=j.posts&&new Set(j.requests.map(r=>r.id)).size===j.requests.length&&
  j.requests.every(r=>r&&Object.keys(r).sort().join(',')==='digest,id'&&typeof r.id==='string'&&msg.test(r.id)&&typeof r.digest==='string'&&hex.test(r.digest));
}
export function openDiagnosticJournal(dir,root,binding,state){state?.assertCurrent();directory(dir,root);assertDiagnosticRuntimeNotRetired(dir);const path=join(dir,'di-relay-diagnostic-journal.json'),bind=digest(parseRelayBinding(binding));let raw=null,current=null;
  if(exists(path)){const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const s=fstatSync(fd);if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)!==0||s.nlink!==1||s.size<=0||s.size>RELAY_DIAGNOSTIC_JOURNAL_BYTES)throw invalid();raw=Buffer.alloc(s.size);if(readSync(fd,raw,0,raw.length,null)!==s.size||fstatSync(fd).size!==s.size)throw invalid();current=decodeDeliveryJson(raw);}finally{closeSync(fd);}}
 const hasMarker=hasDiagnosticRuntimeEpochMarker(dir);
 const hasTransition=hasDiagnosticRuntimeTransitionMarker(dir);
 if(hasTransition&&!hasMarker)throw invalid();
 if(hasMarker){
  if(!raw||!current||current.schemaVersion!==2||!Array.isArray(current.ancestors))throw invalid();
  if(!validJournal(current,bind))throw invalid();
  verifyDiagnosticRuntimeActivation(dir,bind,raw,current);
 }else{
  if(current===null)current={schemaVersion:1,bindingDigest:bind,lastFingerprint:null,lastPostAt:null,posts:0,requests:[]};
  if(!validJournal(current,bind)||current.schemaVersion!==1)throw invalid();
  if(current.posts===0&&current.lastPostAt!==null)throw invalid();
 }
 const ancestors=current.schemaVersion===2?structuredClone(current.ancestors):[];
 return {read:()=>structuredClone(current),ancestorRequest(id){return structuredClone(ancestors.find(r=>r.id===id)??null);},reserve(next){if(!validJournal(next,bind)||next.posts!==current.posts+1||next.lastPostAt===null||next.lastFingerprint===null||
   next.schemaVersion!==current.schemaVersion||(current.schemaVersion===2&&(next.mode!==current.mode||JSON.stringify(next.ancestors)!==JSON.stringify(current.ancestors)))||
   (current.lastPostAt!==null&&Date.parse(next.lastPostAt)<=Date.parse(current.lastPostAt))||
   next.requests.length<current.requests.length||next.requests.length>current.requests.length+1||
    !current.requests.every((r,i)=>r.id===next.requests[i]?.id&&r.digest===next.requests[i]?.digest)||Buffer.byteLength(JSON.stringify(next))>RELAY_DIAGNOSTIC_JOURNAL_BYTES)throw invalid();state?.assertCurrent();directory(dir,root);exists(path);const tmp=join(dir,'.di-telemetry-'+randomUUID()+'.tmp');let fd;try{fd=openSync(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);writeFileSync(fd,JSON.stringify(next));fsyncSync(fd);closeSync(fd);fd=undefined;state?.assertCurrent();exists(path);renameSync(tmp,path);const parent=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY);try{fsyncSync(parent);}finally{closeSync(parent);}state?.assertCurrent();current=structuredClone(next);}finally{if(fd!==undefined)closeSync(fd);rmSync(tmp,{force:true});}}};}
function matches(m,b){return ['mailboxId','sessionId','taskId','runId','attempt'].every(k=>m[k]===b[k]);}
// The writer serializes the whole journal, including inherited reservations.
// Price the largest legal new reservation and the maximum serialized scalar
// lengths (post counter, fingerprint and extended-year ISO timestamp). This
// is a conservative capacity forecast, not an authorization or a reservation.
// Future IDs may be shorter, but never promise slots that a maximal ID cannot
// use. No extra storage is allocated and no existing quota is increased.
const worstReservationBytes=Buffer.byteLength(JSON.stringify({id:'MSG-'+'X'.repeat(59),digest:'0'.repeat(64)}));
function remainingJournalBytesCapacity(journalState){
 if(!journalState||typeof journalState.bindingDigest!=='string'||!hex.test(journalState.bindingDigest)||
   !Array.isArray(journalState.requests)||!validJournal(journalState,journalState.bindingDigest)||
   Buffer.byteLength(JSON.stringify(journalState))>RELAY_DIAGNOSTIC_JOURNAL_BYTES)throw invalid();
 const projected={...journalState,posts:journalPostLimit,lastFingerprint:'0'.repeat(64),
  lastPostAt:new Date(8640000000000000).toISOString()};
 const available=RELAY_DIAGNOSTIC_JOURNAL_BYTES-Buffer.byteLength(JSON.stringify(projected));
 // Each appended JSON object requires a comma except the first in an empty
 // array. All accepted identifiers/digests are ASCII, with no escaping.
 return Math.max(0,Math.floor((available+(journalState.requests.length===0?1:0))/(worstReservationBytes+1)));
}
// The per-pilot lifetime ceiling is retired. The binding is still bounded by
// the complete, verified mailbox, durable post count and journal byte budget
// (including uncertain sends). A full or incomplete mailbox requires explicit
// rotation, not replay.
export function diagnosticCapacity(inbox,journalState){
 if(!inbox||inbox.privateMailboxVerified!==true||inbox.executionAuthorized!==false||
   !['github-provider-observation','synthetic-http-fixture'].includes(inbox.mode)||
   inbox.mailboxLimit!==GITHUB_RELAY_MAILBOX_LIMIT||!Number.isSafeInteger(inbox.mailboxCount)||
   inbox.mailboxCount<0||inbox.mailboxCount>GITHUB_RELAY_MAILBOX_LIMIT||
   !Array.isArray(inbox.messages)||inbox.messages.length>inbox.mailboxCount||
    !Number.isSafeInteger(journalState?.posts)||journalState.posts<0||journalState.posts>journalPostLimit)throw invalid();
  const remaining=Math.min(GITHUB_RELAY_MAILBOX_LIMIT-inbox.mailboxCount,journalPostLimit-journalState.posts,remainingJournalBytesCapacity(journalState));
 return {remaining,nearCapacity:remaining<=20,full:remaining===0};
}
export async function diagnosticTick({binding,expectedServices,journal,inbox,collect,collectAgentObservations,send,withSendGate,clock=()=>new Date(),signal}){
 if(signal?.aborted)return {state:'stopped',sent:false};const b=parseRelayBinding(binding),expected=expectedServicesSchema.parse(expectedServices),now=clock(),state=journal.read(),capacity=diagnosticCapacity(inbox,state);if(capacity.full)return {state:'limit-reached',sent:false};
 const prior=state.lastPostAt===null?Infinity:+now-Date.parse(state.lastPostAt);if(prior<minRequestMs)return {state:'cooldown',sent:false};
 // Actual provider adapter validates identity/visibility; this boundary rejects unexpected material again.
 const pending=[],ids=new Set();for(const row of inbox.messages){const body=JSON.stringify(row.envelope),m=parseRelayEnvelope(body);if(!matches(m,b)||m.sender!=='dot'||m.receiver!=='agent'||(m.schemaVersion!==2&&(m.schemaVersion!==3||!collectAgentObservations))||row.messageId!==m.messageId||relayEnvelopeConfirmation(body)!==row.digest||ids.has(m.messageId))throw invalid();ids.add(m.messageId);if(m.kind!=='diagnostic-request'&&m.kind!=='agent-observation-request'||Date.parse(m.createdAt)>+now||Date.parse(m.expiresAt)<=+now+15000)continue;
 const old=state.requests.find(r=>r.id===m.messageId),ancestor=journal.ancestorRequest?.(m.messageId);if(old&&ancestor)throw invalid();if((old||ancestor)&&(old?.digest??ancestor.digest)!==row.digest)throw invalid();if(!old&&!ancestor)pending.push({m,digest:row.digest});}
 const request=pending[0];
 if(!request&&capacity.nearCapacity)return {state:'capacity-reserved',sent:false};
 if(!request&&(!expected.length||prior<minStatusMs))return {state:'waiting',sent:false};
 const agentRequest=request?.m.kind==='agent-observation-request';
 const report=agentRequest?relayAgentObservationReportSchema.parse(await collectAgentObservations()):parseDiagnosticReport(await collect());
 const at=clock();if(signal?.aborted)return {state:'stopped',sent:false};
 if(Math.abs(+at-Date.parse(report.observedAt))>120000||Date.parse(report.observedAt)>+at||agentRequest&&report.observedAt<request.m.createdAt)throw invalid();
 // The shared journal keeps the prior diagnostic status fingerprint while an
 // on-demand agent observation consumes the same cooldown and reservation.
 const fingerprint=agentRequest?(state.lastFingerprint??digest({kind:'agent-observation-result'})):digest(diagnosticStatusProjection(report,expected));if(!request&&state.lastFingerprint===fingerprint)return {state:'unchanged',sent:false};
 const expires=Math.min(+at+10*60_000,request?Date.parse(request.m.expiresAt):Infinity);if(expires<=+at+10000)return {state:'expired',sent:false};
 const common={mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:b.attempt,
  messageId:(agentRequest?'MSG-OBS-':'MSG-DIAG-')+randomUUID().toUpperCase(),sender:'agent',receiver:'dot',createdAt:at.toISOString(),expiresAt:new Date(expires).toISOString()};
 const message=agentRequest?{...common,schemaVersion:3,kind:'agent-observation-result',replyTo:request.m.messageId,report}:
  {...common,schemaVersion:2,kind:request?'diagnostic-result':'diagnostic-status',...(request?{replyTo:request.m.messageId}:{}),report,expectedServices:expected};
 const body=JSON.stringify(message),confirmation=relayEnvelopeConfirmation(body);const next={...state,posts:state.posts+1,lastPostAt:at.toISOString(),lastFingerprint:fingerprint,requests:request?[...state.requests,{id:request.m.messageId,digest:request.digest}]:state.requests};
 // Cooperative send gate is held across durable reservation and POST when provided.
 const reserveAndPost=async()=>{
  if(signal?.aborted)return {state:'stopped',sent:false};
  // Durable reservation before POST; even failed/uncertain POST is not automatically repeated after restart.
  journal.reserve(next);
  if(signal?.aborted)return {state:'stopped',sent:false};
  await send(body,confirmation);return {state:'posted',sent:true,request:!!request};
 };
 if(withSendGate){const result=await withSendGate(reserveAndPost);if(!result)throw invalid();return result;}
 return await reserveAndPost();
}
// A persistent grant is different from a manual three-flag start. The
// operator's local preview binds the exact registry scope and mailbox, and
// a fresh nonce makes explicit renewal distinguishable from a restart.
function mailboxDigest(path,cfg){
 const parent=dirname(path),info=lstatSync(parent);
 if(!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o077)!==0||realpathSync(parent)!==parent)throw invalid();
 return createHash('sha256').update('di-agent-observation-mailbox-v1\0').update(canonicalDeliveryJson({
  path,parent:{dev:info.dev,ino:info.ino,uid:info.uid},cfg
 })).digest('hex');
}
function pinnedGrant(opts,root,cfg,grantId,state=openAgentObservationState(opts.dir)){
 const dir=opts.agentGrant.directory;directory(dir,root);
 if([opts.dir,dirname(opts.config),dirname(cfg.privateKeyPath)].some(p=>inside(p,dir)||inside(dir,p)))throw invalid();
 const read=openRelayAgentObservationGrant(dir);
 // Refuse to pin a currently inconsistent snapshot, not merely its manifest.
 read();if(read.isRevoked())throw invalid();
 const mailbox=mailboxDigest(opts.config,cfg);
 const grantDigest=createHash('sha256').update('di-managed-agent-observation-v1\0').update(canonicalDeliveryJson({
  grantId,registryDigest:read.grantDigest,mailbox,refs:opts.agentGrant.refs,stateDigest:state.stateDigest
 })).digest('hex');
 state.assertCurrent();return {read,grantDigest,mailbox,state};
}
export function previewAgentObservation(opts,root,cfg){
 const grantId=randomUUID(),{grantDigest,state}=pinnedGrant(opts,root,cfg,grantId);
 return {mode:'local-agent-observation-grant-preview',agentObservation:{...opts.agentGrant.refs,grantId,grantDigest,stateDigest:state.stateDigest},
  externalNetworkUsed:false,executionAuthorized:false};
}
// Called under the existing diagnostic journal lock. Each rejection is
// durable; bounded exhaustion disables V3 rather than deleting history.
export function openPinnedAgentObservation(opts,root,cfg,state=openAgentObservationState(opts.dir)){
 const {grantId,grantDigest,stateDigest}=opts.agentGrant.pin;
 if(!agentObservationGrantId.test(grantId)||!hex.test(grantDigest)||state.stateDigest!==stateDigest)throw invalid();
 if(state.revoked(grantId))return null;
 const revoke=()=>state.revoke(grantId);
 let pinned;
 try{pinned=pinnedGrant(opts,root,cfg,grantId,state);}catch{revoke();return null;}
 if(pinned.grantDigest!==grantDigest){revoke();return null;}
 return {read:pinned.read,revoke,mailbox:pinned.mailbox,state};
}
export function revokeManagedMailboxMismatch(error,managed,event){
 if(managed&&error instanceof GitHubRelayMailboxMismatchError){managed.revoke();event('agent-observation-revoked');}
}
// Production polling must preserve definitive identity evidence for the
// outer durable revocation handler, unlike unknown or transient errors.
export async function pollDiagnosticInbox(transport,retries){
 try{return {inbox:await transport.inbox(),delay:60000,retries:0};}
 catch(error){
  if(error instanceof GitHubRelayMailboxMismatchError)throw error;
  if(!(error instanceof GitHubRelayTransientError)||retries>=3)throw invalid();
  const next=retries+1,delay=Math.max(60000*2**next,error.retryAfterMs);
  if(delay>900000)throw invalid();
  return {inbox:undefined,delay,retries:next};
 }
}
export function parseRelayArgs(values){
 if(values.length===0||(values.length===1&&values[0]==='--help'))return null;
 const flags=['--agent-observation-dir','--agent-observation-base-ref','--agent-observation-head-ref'];
 const pinFlags=['--agent-observation-grant-id','--agent-observation-expected-digest','--agent-observation-state-digest'];
 const m=new Map();
 for(let i=0;i<values.length;i++){
  const k=values[i];if(m.has(k))throw invalid();
  if(['--execute','--preview-agent-observation','--supervised-diagnostics'].includes(k)){m.set(k,true);continue;}
  if(!['--config','--state-dir','--doctor-state-dir','--expect',...flags,...pinFlags].includes(k)||!values[i+1]||values[i+1].startsWith('--'))throw invalid();
  m.set(k,values[++i]);
 }
 const preview=m.has('--preview-agent-observation');
 if(preview===m.has('--execute')||!m.has('--config')||!m.has('--state-dir'))throw invalid();
 if(flags.some(flag=>m.has(flag))&&!flags.every(flag=>m.has(flag)))throw invalid();
 if(pinFlags.some(flag=>m.has(flag))&&(!pinFlags.every(flag=>m.has(flag))||!flags.every(flag=>m.has(flag))||preview))throw invalid();
 const pin=m.has(pinFlags[0])?{grantId:m.get(pinFlags[0]),grantDigest:m.get(pinFlags[1]),stateDigest:m.get(pinFlags[2])}:null;
 if(pin&&(!agentObservationGrantId.test(pin.grantId)||!hex.test(pin.grantDigest)||!hex.test(pin.stateDigest)))throw invalid();
 const agentGrant=m.has(flags[0])?{directory:m.get(flags[0]),refs:relayAgentObservationRefsSchema.parse({
  baseRef:m.get(flags[1]),headRef:m.get(flags[2])}),pin}:null;
 if(preview&&!agentGrant)throw invalid();
 const dir=m.get('--state-dir'),doctorDir=m.get('--doctor-state-dir');
 const supervised=m.has('--supervised-diagnostics');
  if(supervised&&(preview||agentGrant&&!pin||!doctorDir))throw invalid();
 return {config:m.get('--config'),dir,doctorDir:doctorDir??dir,doctorDirExplicit:doctorDir!==undefined,expected:expectedServicesSchema.parse(m.has('--expect')?m.get('--expect').split(','):[]),agentGrant,preview,supervised};
}
export function doctorCollector(root,opts,options={}){
 return ()=>collectDoctor(root,{...options,stateDir:opts.doctorDir??opts.dir});
}
async function main(){
 const control=new AbortController(),stop=()=>control.abort();
 const supervised=process.argv.includes('--supervised-diagnostics');
 const progress={stage:'bootstrap'};
 process.on('SIGINT',stop);process.on('SIGTERM',stop);
 if(supervised)process.on('disconnect',stop);
 try{
  const opts=parseRelayArgs(process.argv.slice(2));
  if(!supervised&&process.env.DI_ROTATION_BOOTSTRAP!==undefined)throw invalid();
  if(!opts){console.log(JSON.stringify({mode:'preview',usage:'--config /absolute/private/relay.json --state-dir /absolute/private/di-diagnostics [--doctor-state-dir /absolute/private/di-doctor-state] [--expect api,web] [--agent-observation-dir /absolute/private/registry --agent-observation-base-ref BASE --agent-observation-head-ref HEAD] --execute | --preview-agent-observation',capabilities:{persistentAgentObservation:1},externalNetworkUsed:false,executionAuthorized:false}));return;}
  let lease;
  if(supervised){
   const request=bootstrapRequestFromEnv(),{input}=request;
   delete process.env.DI_ROTATION_BOOTSTRAP;
   if(input.epochPointer||input.diagnosticDir!==opts.dir||input.relayConfig!==opts.config||
     new Set([input.stateDir,input.diagnosticDir,input.controlDir,dirname(input.relayConfig)]).size!==4)throw invalid();
   const boot=await runRotationStartupBootstrapChild(request,{
    confirmAck:true,checkDecision:checked=>diagnosticLeaseDecision(input,checked)
   });
   if(!boot.ok)throw invalid();
   lease=verifiedLeaseView(boot.lease);
  }
  await runRelay(opts,control.signal,progress,lease);
 }catch(error){
  if(supervised&&!control.signal.aborted)console.log(JSON.stringify({state:'diagnostic-blocked',stage:progress.stage,executionAuthorized:false}));
  if(!control.signal.aborted)throw error;
 }finally{
  process.off('SIGINT',stop);process.off('SIGTERM',stop);
  if(supervised){
   process.off('disconnect',stop);
   if(process.connected)process.disconnect();
  }
 }
}
async function runRelay(opts,signal,progress,lease){
 let loadedConfig;
 const assertSafe=lease?()=>{
  if(signal.aborted||!process.connected||diagnosticLeaseDecision(lease.input,lease.recheck()).state!=='clear'){
   progress.stage='lease';
   throw invalid();
  }
  if(loadedConfig!==undefined){
   try{if(configVersion(opts.config)!==loadedConfig)throw invalid();}
   catch{progress.stage='configuration';throw invalid();}
  }
 }:undefined;
 progress.stage='configuration';
 assertSafe?.();
 if(lease)loadedConfig=configVersion(opts.config);
 const root=realpathSync(ROOT);directory(opts.dir,root);const cfg=localRelayConfig(opts.config);
 assertSafe?.();
 if(opts.doctorDirExplicit||opts.doctorDir!==opts.dir){
  directory(opts.doctorDir,root);
  const reserved=[opts.dir,dirname(opts.config),dirname(cfg.privateKeyPath),...(opts.agentGrant?[opts.agentGrant.directory]:[])];
  if(reserved.some(dir=>inside(dir,opts.doctorDir)||inside(opts.doctorDir,dir)))throw invalid();
 }
 if(opts.preview){console.log(JSON.stringify(previewAgentObservation(opts,root,cfg)));return;}
 assertDiagnosticRuntimeNotRetired(opts.dir);
 // Standalone manual start still requires three explicit flags. Managed
 // starts must present the preview pin and never generate one themselves.
 let collectAgents,managed,armedPilot;
 progress.stage='journal';
 assertSafe?.();
 const observationState=openAgentObservationState(opts.dir);
 // A new physical journal directory cannot inherit old capacity or grant.
 if(opts.agentGrant?.pin&&opts.agentGrant.pin.stateDigest!==observationState.stateDigest){
  console.log(JSON.stringify({state:'agent-observation-revoked',executionAuthorized:false}));throw invalid();
 }
 const releaseLock=lease?null:lockDiagnosticState(opts.dir,observationState);
 const directoryLock=lease?{
  assertHeld(path){
   assertSafe();
   if(!lease.expected.layoutIdentities.some(item=>item.path===path))throw invalid();
   return true;
  }
 }:releaseLock.directoryLock;
 let key;
 const event=state=>console.log(JSON.stringify({state,executionAuthorized:false}));
 try{
  assertDiagnosticRuntimeHandoff(opts.dir,opts.config);
  const journalState=lease?{assertCurrent(){assertSafe();observationState.assertCurrent();}}:observationState;
  const journal=openDiagnosticJournal(opts.dir,root,cfg.github.binding,journalState);
  if(opts.agentGrant?.pin){
   managed=openPinnedAgentObservation(opts,root,cfg,observationState);
   if(!managed)event('agent-observation-revoked');
   else collectAgents=managed.read;
  }else if(opts.agentGrant)collectAgents=pinnedGrant(opts,root,cfg,null).read;
  // No key or transport exists before checking the pinned scope.
  progress.stage='credential';
  assertSafe?.();
  key=privateRelayFile(cfg.privateKeyPath);
  const connect=()=>createGitHubRelayTransport(cfg.github,key,{diagnosticsEnabled:true,assertCurrent:assertSafe,...(collectAgents?{agentObservationRefs:opts.agentGrant.refs}:{}),...(armedPilot?{agentPilotRefs:armedPilot.refs}:{})});
  let transport=connect(),retries=0,warned=false;
  if(lease)event('diagnostic-initialized');
  function verifyMailbox(){
   if(opts.agentGrant?.pin){
    try{observationState.assertCurrent();}catch{event('agent-observation-revoked');throw invalid();}
   }
   if(!managed)return;
   let current;
   try{current=mailboxDigest(opts.config,localRelayConfig(opts.config));}catch{ /* no authority from unavailable config */ }
   if(current!==managed.mailbox){
    managed.revoke();event('agent-observation-revoked');throw invalid();
   }
  }
  function refreshGrant(){
   if(!managed||!collectAgents)return;
   verifyMailbox();managed.read();
   if(managed.read.isRevoked()){
    managed.revoke();collectAgents=undefined;transport=connect();event('agent-observation-revoked');
   }
  }
  function refreshPilot(){
   // Only the explicit, locally armed one-shot file can enable v4. A missing,
   // expired, consumed, mismatched or malformed grant never prevents v2.
   let next;
   try{
    observationState.assertCurrent();next=readArmedPilot({root,dir:opts.dir,config:opts.config});
    if(next&&collectAgents&&(next.refs.baseRef!==opts.agentGrant.refs.baseRef||next.refs.headRef!==opts.agentGrant.refs.headRef))next=null;
   }catch{next=null;}
   if((next?.grant.requestId??null)!==(armedPilot?.grant.requestId??null)){armedPilot=next;transport=connect();if(next)event('agent-pilot-armed');}
   else armedPilot=next;
  }
  let activeGate=null;
  const withDiagnosticSendGate=async run=>{
   const gate=tryAcquireLocalRelaySendGate(opts.config,directoryLock);
   if(!gate)return {state:'send-gate-busy',sent:false};
   activeGate=gate;
   try{return await run();}finally{activeGate=null;gate.release();}
  };
  while(!signal.aborted){
   progress.stage='provider';
   assertSafe?.();
   verifyMailbox();refreshGrant();
   if(!lease)refreshPilot();
   const {inbox:observedInbox,delay,retries:nextRetries}=await pollDiagnosticInbox(transport,retries);
   let inbox=observedInbox;retries=nextRetries;
   if(signal.aborted)break;
   assertSafe?.();
   if(inbox){
    // If the grant shrank or was revoked during the poll, do not deliver
    // pending V3 rows to the V2 collector; fetch next cycle under V2.
    const before=collectAgents;verifyMailbox();refreshGrant();
    if(before&&!collectAgents)inbox={...inbox,messages:inbox.messages.filter(row=>row.envelope.schemaVersion!==3)};
    const capacity=diagnosticCapacity(inbox,journal.read());console.log(JSON.stringify({state:'mailbox-checked',remaining:capacity.remaining,executionAuthorized:false}));
    if(managed&&collectAgents)event('agent-observation-ready');
    if(capacity.nearCapacity&&!warned){console.log(JSON.stringify({state:'mailbox-near-capacity',remaining:capacity.remaining,executionAuthorized:false}));warned=true;}
    let pilotHandled=false;
     if(armedPilot&&!capacity.nearCapacity&&inbox.mailboxCount<pilotMailboxThreshold){
     try{
      const currentTransport=transport;
      pilotHandled=await pilotTick({armed:armedPilot,binding:cfg.github.binding,journal,inbox,capacity,signal,
       verifyMailbox:async row=>{
        verifyMailbox();observationState.assertCurrent();const latest=await currentTransport.inbox();
         if(latest.mailboxCount>=pilotMailboxThreshold||!latest.messages.some(r=>r.commentId===row.commentId&&r.messageId===row.messageId&&r.digest===row.digest))throw invalid();
       },send:(body,confirm)=>withLocalRelaySendLock(opts.config,()=>{
         if(signal.aborted)throw invalid();verifyMailbox();observationState.assertCurrent();return currentTransport.inbox().then(latest=>{if(latest.mailboxCount>=pilotMailboxThreshold)throw invalid();return currentTransport.send(body,confirm);});
       },directoryLock)});
      if(pilotHandled)event('agent-pilot-request-consumed');
     }catch(error){
      // Do not execute again after an uncertain mutation; the reservation and
      // one-shot marker survive. Definitive provider mismatch stops the loop.
      if(error instanceof GitHubRelayMailboxMismatchError)throw error;
      event('agent-pilot-blocked-or-unknown');
     }
    }
    inbox={...inbox,messages:inbox.messages.filter(row=>row.envelope.schemaVersion!==4)};
    progress.stage='delivery';
    const r=pilotHandled?{state:'pilot-handled',sent:false}:await diagnosticTick({binding:cfg.github.binding,expectedServices:opts.expected,journal,inbox,signal,
     collect:doctorCollector(root,opts),collectAgentObservations:collectAgents,
     withSendGate:withDiagnosticSendGate,
     send:(body,confirm)=>{
      if(!activeGate)throw invalid();
      activeGate.assertCurrent();
      if(signal.aborted)throw invalid();
      verifyMailbox();
      if(managed&&parseRelayEnvelope(body).schemaVersion===3){
       refreshGrant();if(!collectAgents)throw invalid(); // reserved, never replay after ambiguous stop
      }
      return transport.send(body,confirm);
     }});
    if(r.state==='limit-reached'){console.error('DI diagnostic relay mailbox capacity reached; rotate mailbox explicitly.');break;}
    if(r.sent)console.log(JSON.stringify({state:r.state,request:r.request,executionAuthorized:false}));
   }
   try{await sleep(delay,undefined,{signal});}catch(e){if(!signal.aborted)throw e;}
  }
 }catch(error){
  revokeManagedMailboxMismatch(error,managed,event);
  throw error;
 }finally{key?.fill(0);releaseLock?.();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(()=>{console.error('DI diagnostic relay stopped or unknown. Do not retry an uncertain post automatically.');process.exitCode=1;});

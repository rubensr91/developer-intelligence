import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { collectDoctor } from './di-doctor.mjs';
import { parseDiagnosticReport, diagnosticStatusProjection, expectedServicesSchema } from '../../apps/api/src/delivery/relay-diagnostics.ts';
import { openRelayAgentObservationGrant, relayAgentObservationReportSchema } from '../../apps/api/src/delivery/relay-agent-observation.ts';
import { parseRelayBinding, parseRelayEnvelope } from '../../apps/api/src/delivery/relay.ts';
import { createGitHubRelayTransport, relayEnvelopeConfirmation, GitHubRelayTransientError, GITHUB_RELAY_MAILBOX_LIMIT, relayAgentObservationRefsSchema } from '../../apps/api/src/delivery/relay-github.ts';
import { localRelayConfig, privateRelayFile, withLocalRelaySendLock } from '../../apps/api/src/delivery/relay-local-config.ts';
import { decodeDeliveryJson } from '../../apps/api/src/delivery/snapshots.ts';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..'), minRequestMs=60_000,minStatusMs=300_000;
const hex=/^[a-f0-9]{64}$/, msg=/^MSG-[A-Z0-9_-]{1,59}$/;
const invalid=()=>new Error('DI diagnostic relay blocked or journal invalid');
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const iso=s=>typeof s==='string'&&Number.isFinite(Date.parse(s))&&new Date(Date.parse(s)).toISOString()===s;
const inside=(root,p)=>{const r=relative(root,p);return r===''||(!r.startsWith('../')&&r!=='..'&&!isAbsolute(r));};
function directory(dir,root){if(process.getuid===undefined||!isAbsolute(dir)||resolve(dir)!==dir||realpathSync(dir)!==dir||inside(root,dir)||inside(dir,root))throw invalid();const s=lstatSync(dir);if(!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077)!==0)throw invalid();}
function exists(path){try{const s=lstatSync(path);if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)!==0||s.nlink!==1||s.size>16384)throw invalid();return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function validJournal(j,bind){return j&&Object.keys(j).sort().join(',')==='bindingDigest,lastFingerprint,lastPostAt,posts,requests,schemaVersion'&&j.schemaVersion===1&&j.bindingDigest===bind&&Number.isInteger(j.posts)&&j.posts>=0&&j.posts<=GITHUB_RELAY_MAILBOX_LIMIT&&(j.lastPostAt===null||iso(j.lastPostAt))&&(j.lastFingerprint===null||(typeof j.lastFingerprint==='string'&&hex.test(j.lastFingerprint)))&&Array.isArray(j.requests)&&j.requests.length<=j.posts&&new Set(j.requests.map(r=>r.id)).size===j.requests.length&&j.requests.every(r=>r&&Object.keys(r).sort().join(',')==='digest,id'&&typeof r.id==='string'&&msg.test(r.id)&&typeof r.digest==='string'&&hex.test(r.digest));}
export function openDiagnosticJournal(dir,root,binding){directory(dir,root);const path=join(dir,'di-relay-diagnostic-journal.json'),bind=digest(parseRelayBinding(binding));let current={schemaVersion:1,bindingDigest:bind,lastFingerprint:null,lastPostAt:null,posts:0,requests:[]};
 if(exists(path)){const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const s=fstatSync(fd);if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)!==0||s.nlink!==1||s.size<=0||s.size>16384)throw invalid();const b=Buffer.alloc(s.size);if(readSync(fd,b,0,b.length,null)!==s.size||fstatSync(fd).size!==s.size)throw invalid();current=decodeDeliveryJson(b);}finally{closeSync(fd);}}
 if(!validJournal(current,bind))throw invalid();return {read:()=>structuredClone(current),reserve(next){if(!validJournal(next,bind)||next.posts!==current.posts+1||next.lastPostAt===null||next.lastFingerprint===null||
   (current.lastPostAt!==null&&Date.parse(next.lastPostAt)<=Date.parse(current.lastPostAt))||
   next.requests.length<current.requests.length||next.requests.length>current.requests.length+1||
   !current.requests.every((r,i)=>r.id===next.requests[i]?.id&&r.digest===next.requests[i]?.digest)||Buffer.byteLength(JSON.stringify(next))>16384)throw invalid();directory(dir,root);exists(path);const tmp=join(dir,'.di-telemetry-'+randomUUID()+'.tmp');let fd;try{fd=openSync(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);writeFileSync(fd,JSON.stringify(next));fsyncSync(fd);closeSync(fd);fd=undefined;exists(path);renameSync(tmp,path);const parent=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY);try{fsyncSync(parent);}finally{closeSync(parent);}current=structuredClone(next);}finally{if(fd!==undefined)closeSync(fd);rmSync(tmp,{force:true});}}};}
function matches(m,b){return ['mailboxId','sessionId','taskId','runId','attempt'].every(k=>m[k]===b[k]);}
// The per-pilot lifetime ceiling is retired. The binding is still bounded by
// the complete, verified mailbox and durable reservations (including uncertain
// sends). A full or incomplete mailbox requires explicit rotation, not replay.
export function diagnosticCapacity(inbox,journalState){
 if(!inbox||inbox.privateMailboxVerified!==true||inbox.executionAuthorized!==false||
   !['github-provider-observation','synthetic-http-fixture'].includes(inbox.mode)||
   inbox.mailboxLimit!==GITHUB_RELAY_MAILBOX_LIMIT||!Number.isSafeInteger(inbox.mailboxCount)||
   inbox.mailboxCount<0||inbox.mailboxCount>GITHUB_RELAY_MAILBOX_LIMIT||
   !Array.isArray(inbox.messages)||inbox.messages.length>inbox.mailboxCount||
   !Number.isSafeInteger(journalState?.posts)||journalState.posts<0||journalState.posts>GITHUB_RELAY_MAILBOX_LIMIT)throw invalid();
 const remaining=Math.min(GITHUB_RELAY_MAILBOX_LIMIT-inbox.mailboxCount,GITHUB_RELAY_MAILBOX_LIMIT-journalState.posts);
 return {remaining,nearCapacity:remaining<=20,full:remaining===0};
}
export async function diagnosticTick({binding,expectedServices,journal,inbox,collect,collectAgentObservations,send,clock=()=>new Date(),signal}){
 if(signal?.aborted)return {state:'stopped',sent:false};const b=parseRelayBinding(binding),expected=expectedServicesSchema.parse(expectedServices),now=clock(),state=journal.read(),capacity=diagnosticCapacity(inbox,state);if(capacity.full)return {state:'limit-reached',sent:false};
 const prior=state.lastPostAt===null?Infinity:+now-Date.parse(state.lastPostAt);if(prior<minRequestMs)return {state:'cooldown',sent:false};
 // Actual provider adapter validates identity/visibility; this boundary rejects unexpected material again.
 const pending=[],ids=new Set();for(const row of inbox.messages){const body=JSON.stringify(row.envelope),m=parseRelayEnvelope(body);if(!matches(m,b)||m.sender!=='dot'||m.receiver!=='agent'||(m.schemaVersion!==2&&(m.schemaVersion!==3||!collectAgentObservations))||row.messageId!==m.messageId||relayEnvelopeConfirmation(body)!==row.digest||ids.has(m.messageId))throw invalid();ids.add(m.messageId);if(m.kind!=='diagnostic-request'&&m.kind!=='agent-observation-request'||Date.parse(m.createdAt)>+now||Date.parse(m.expiresAt)<=+now+15000)continue;
 const old=state.requests.find(r=>r.id===m.messageId);if(old&&old.digest!==row.digest)throw invalid();if(!old)pending.push({m,digest:row.digest});}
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
 // Durable reservation before POST; even failed/uncertain POST is not automatically repeated after restart.
 if(signal?.aborted)return {state:'stopped',sent:false};journal.reserve(next);if(signal?.aborted)return {state:'stopped',sent:false};await send(body,confirmation);return {state:'posted',sent:true,request:!!request};
}
function args(values){if(values.length===0||(values.length===1&&values[0]==='--help'))return null;const m=new Map();for(let i=0;i<values.length;i++){const k=values[i];if(m.has(k))throw invalid();if(k==='--execute'){m.set(k,true);continue;}if(!['--config','--state-dir','--expect','--agent-observation-dir','--agent-observation-base-ref','--agent-observation-head-ref'].includes(k)||!values[i+1]||values[i+1].startsWith('--'))throw invalid();m.set(k,values[++i]);}if(!m.has('--execute')||!m.has('--config')||!m.has('--state-dir'))throw invalid();const agentFlags=['--agent-observation-dir','--agent-observation-base-ref','--agent-observation-head-ref'];
 if(agentFlags.some(flag=>m.has(flag))&&!agentFlags.every(flag=>m.has(flag)))throw invalid();
 const agentGrant=m.has(agentFlags[0])?{directory:m.get(agentFlags[0]),refs:relayAgentObservationRefsSchema.parse({baseRef:m.get(agentFlags[1]),headRef:m.get(agentFlags[2])})}:null;
 return {config:m.get('--config'),dir:m.get('--state-dir'),expected:expectedServicesSchema.parse(m.has('--expect')?m.get('--expect').split(','):[]),agentGrant};}
async function main(){const opts=args(process.argv.slice(2));if(!opts){console.log(JSON.stringify({mode:'preview',usage:'--config /absolute/private/relay.json --state-dir /absolute/private/di-diagnostics [--expect api,web] [--agent-observation-dir /absolute/private/registry --agent-observation-base-ref BASE --agent-observation-head-ref HEAD] --execute',externalNetworkUsed:false,executionAuthorized:false}));return;}
 const root=realpathSync(ROOT);directory(opts.dir,root);const cfg=localRelayConfig(opts.config);
 // No env inheritance: all three grant flags are independently selected by
 // the local operator. The registry cannot overlap logs, key/config or repo.
 let collectAgents;
 if(opts.agentGrant){const dir=opts.agentGrant.directory;directory(dir,root);
  if([opts.dir,dirname(opts.config),dirname(cfg.privateKeyPath)].some(p=>inside(p,dir)||inside(dir,p)))throw invalid();
  collectAgents=openRelayAgentObservationGrant(dir);}
 const lock=join(opts.dir,'di-relay-diagnostic-journal.lock');const fd=openSync(lock,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);closeSync(fd);
 const control=new AbortController(),stop=()=>control.abort();process.on('SIGINT',stop);process.on('SIGTERM',stop);let key;
 try{const journal=openDiagnosticJournal(opts.dir,root,cfg.github.binding);key=privateRelayFile(cfg.privateKeyPath);const transport=createGitHubRelayTransport(cfg.github,key,{diagnosticsEnabled:true,...(opts.agentGrant?{agentObservationRefs:opts.agentGrant.refs}:{})});let retries=0,warned=false;
  while(!control.signal.aborted){let inbox,delay=60000;try{inbox=await transport.inbox();retries=0;}catch(e){if(!(e instanceof GitHubRelayTransientError)||retries++>=3)throw invalid();delay=Math.max(60000*2**retries,e.retryAfterMs);if(delay>900000)throw invalid();}
   if(control.signal.aborted)break;if(inbox){const capacity=diagnosticCapacity(inbox,journal.read());console.log(JSON.stringify({state:'mailbox-checked',remaining:capacity.remaining,executionAuthorized:false}));if(capacity.nearCapacity&&!warned){console.log(JSON.stringify({state:'mailbox-near-capacity',remaining:capacity.remaining,executionAuthorized:false}));warned=true;}const r=await diagnosticTick({binding:cfg.github.binding,expectedServices:opts.expected,journal,inbox,signal:control.signal,collect:()=>collectDoctor(root,{stateDir:opts.dir}),collectAgentObservations:collectAgents,send:(body,confirm)=>withLocalRelaySendLock(opts.config,()=>{if(control.signal.aborted)throw invalid();return transport.send(body,confirm);})});if(r.state==='limit-reached'){console.error('DI diagnostic relay mailbox capacity reached; rotate mailbox explicitly.');break;}if(r.sent)console.log(JSON.stringify({state:r.state,request:r.request,executionAuthorized:false}));}
   try{await sleep(delay,undefined,{signal:control.signal});}catch(e){if(!control.signal.aborted)throw e;}
  }
 }finally{key?.fill(0);process.off('SIGINT',stop);process.off('SIGTERM',stop);unlinkSync(lock);}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(()=>{console.error('DI diagnostic relay stopped or unknown. Do not retry an uncertain post automatically.');process.exitCode=1;});

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PILOT_REQUEST, pilotGrantIdSchema, pilotReportSchema, pilotRequestId } from '../../apps/api/src/delivery/relay-agent-pilot.ts';
import { localRelayConfig, privateRelayFile } from '../../apps/api/src/delivery/relay-local-config.ts';
import { relayAgentObservationRefsSchema, relayEnvelopeConfirmation } from '../../apps/api/src/delivery/relay-github.ts';
import { parseRelayEnvelope, parseRelayBinding } from '../../apps/api/src/delivery/relay.ts';
import { canonicalDeliveryJson, decodeDeliveryJson } from '../../apps/api/src/delivery/snapshots.ts';
import { openAgentObservationState } from './di-agent-observation-grant.mjs';
import { readSharedOpenCodeService, sharedOpenCodeAgent, sameSharedOpenCodeIdentity } from './di-opencode-service.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const GRANT='di-remote-agent-pilot-grant.json';
// Exact audited upstream source, not a claim about an installed binary.
// A v2 grant is opt-in and remains restricted to creation + admit-only queue.
const QUEUE_270_REVISION='0bca64a044e2313bc4120aabb9b7eef995dcee1c';
const legacyVersion='2.6.7',queueVersion='2.7.0';
const grantVersion=g=>g.schemaVersion===1?legacyVersion:g.engineVersion;
const serverPin=(target,grantSchemaVersion)=>digest(grantSchemaVersion===1?
 {identity:target.identity,id:target.id}:{identity:target.identity,id:target.id,version:target.public.version});
const fixture={'README.md':'# DI remote pilot\nIsolated development fixture. No dependencies or network.\n','sum.test.mjs':"import {test} from 'node:test';\nimport assert from 'node:assert/strict';\nimport {sum} from './sum.mjs';\ntest('adds signed integers and zero',()=>{assert.equal(sum(2,3),5);assert.equal(sum(-3,1),-2);assert.equal(sum(0,0),0);});\n"};
export const PILOT_TASK='In this isolated fixture, propose the complete contents of sum.mjs exporting a pure sum(a,b) function that passes sum.test.mjs. Return only the proposed source as text. Do not use tools, read other files, execute commands, install packages, access the network, or edit other projects. This message is queued without starting the model; a separate locally approved bounded run is required.';
const permissions=[{action:'*',resource:'*',effect:'deny'}];
const title='DI remote development pilot (queued)';
const invalid=()=>new Error('DI remote pilot blocked or unverified');
const digest=value=>createHash('sha256').update(canonicalDeliveryJson(value)).digest('hex');
const same=(a,b)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const iso=s=>typeof s==='string'&&Number.isFinite(Date.parse(s))&&new Date(Date.parse(s)).toISOString()===s;
const isHex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const inside=(root,p)=>{const r=relative(root,p);return r===''||(!r.startsWith('../')&&r!=='..'&&!isAbsolute(r));};
const distinct=(a,b)=>!inside(a,b)&&!inside(b,a);
const canonical=p=>typeof p==='string'&&isAbsolute(p)&&resolve(p)===p&&realpathSync(p)===p;
function privateDir(path){
 if(!canonical(path))throw invalid();const st=lstatSync(path);if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o7777)!==0o700)throw invalid();
 return {path,dev:st.dev,ino:st.ino,uid:st.uid};
}
function safeBinary(path){
 if(!canonical(path))throw invalid();const s=lstatSync(path);
 if(!s.isFile()||![process.getuid(),0].includes(s.uid)||(s.mode&0o022)!==0||(s.mode&0o100)===0)throw invalid();
 return {path,dev:s.dev,ino:s.ino,size:s.size,mtime:String(s.mtimeMs),ctime:String(s.ctimeMs)};
}
function readPrivate(path){const b=privateRelayFile(path);const s=lstatSync(path);if((s.mode&0o7777)!==0o600||s.size!==b.length)throw invalid();return decodeDeliveryJson(b);}
function durableCreate(path,bytes){const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
 const p=openSync(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(p);}finally{closeSync(p);}}
function fixtureIdentity(dir){
 const info=privateDir(dir);if(!same(readdirSync(dir).sort(),Object.keys(fixture).sort()))throw invalid();
 for(const [name,body] of Object.entries(fixture)){
  const path=join(dir,name),s=lstatSync(path);
  if(!canonical(path)||!s.isFile()||s.uid!==process.getuid()||s.nlink!==1||(s.mode&0o7777)!==0o600||s.size!==Buffer.byteLength(body)||readFileSync(path,'utf8')!==body)throw invalid();
 }
 return info;
}
function mailboxPin(config){const cfg=localRelayConfig(config);return digest({config,parent:privateDir(dirname(config)),cfg});}
function scopePaths(root,dir,config,workspace,descriptor){
 if(![dir,workspace,dirname(config),dirname(descriptor)].every(p=>distinct(root,p))||
    ![dir,dirname(config),dirname(descriptor)].every(p=>distinct(workspace,p)))throw invalid();
}
const grantPath=dir=>join(dir,GRANT);
const marker=(dir,id)=>join(dir,'di-remote-agent-pilot-consumed-'+pilotGrantIdSchema.parse(id));
function isConsumed(dir,id){try{const s=lstatSync(marker(dir,id));if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o7777)!==0o600||s.nlink!==1||s.size!==0)throw invalid();return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
function parseGrant(value){
 if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();
 const keys=Object.keys(value).sort().join(',');
 const versionOk=value.schemaVersion===1?keys==='armedAt,binary,binaryDigest,descriptor,expiresAt,grantId,mailboxDigest,refs,requestId,schemaVersion,serverDigest,stateDigest,workspace,workspaceDigest':
  value.schemaVersion===2&&keys==='armedAt,binary,binaryDigest,contractRevision,descriptor,engineVersion,expiresAt,grantId,mailboxDigest,refs,requestId,schemaVersion,serverDigest,stateDigest,workspace,workspaceDigest'&&
  value.engineVersion===queueVersion&&value.contractRevision===QUEUE_270_REVISION;
 if(!versionOk||
    ![value.binary,value.descriptor,value.workspace].every(p=>typeof p==='string'&&isAbsolute(p)&&resolve(p)===p)||
    ![value.binaryDigest,value.mailboxDigest,value.serverDigest,value.stateDigest,value.workspaceDigest].every(isHex)||
    !iso(value.armedAt)||!iso(value.expiresAt)||Date.parse(value.expiresAt)<=Date.parse(value.armedAt)||Date.parse(value.expiresAt)-Date.parse(value.armedAt)>30*60_000||value.requestId!==pilotRequestId(value.grantId))throw invalid();
 relayAgentObservationRefsSchema.parse(value.refs);return value;
}
async function verifyTarget(grant,root,dir,config,readService){
 scopePaths(root,dir,config,grant.workspace,grant.descriptor);
 if(!distinct(grant.workspace,dirname(localRelayConfig(config).privateKeyPath)))throw invalid();
 if(openAgentObservationState(dir).stateDigest!==grant.stateDigest||mailboxPin(config)!==grant.mailboxDigest||
    digest(fixtureIdentity(grant.workspace))!==grant.workspaceDigest||digest(safeBinary(grant.binary))!==grant.binaryDigest)throw invalid();
 const target=await readService(grant.descriptor,grant.binary);
 if(target.public.version!==grantVersion(grant)||serverPin(target,grant.schemaVersion)!==grant.serverDigest)throw invalid();
 return target;
}
/** Local operator explicit one-use arming. No model or GitHub network call. */
export async function armPilot({root=ROOT,dir,config,workspace,descriptor,binary,refs,engineVersion=legacyVersion,clock=()=>new Date(),readService=readSharedOpenCodeService}){
 if(engineVersion!==legacyVersion&&engineVersion!==queueVersion)throw invalid();
 const schemaVersion=engineVersion===legacyVersion?1:2;
 const state=openAgentObservationState(dir);scopePaths(root,dir,config,workspace,descriptor);
 if(!distinct(workspace,dirname(localRelayConfig(config).privateKeyPath)))throw invalid();
 try{lstatSync(grantPath(dir));throw invalid();}catch(error){if(error.code!=='ENOENT')throw error;}
 const target=await readService(descriptor,binary);if(target.public.version!==engineVersion)throw invalid();
 const binaryDigest=digest(safeBinary(binary)),mailboxDigest=mailboxPin(config),safeRefs=relayAgentObservationRefsSchema.parse(refs);
 // Caller must choose a new directory, never overwrite files in another project.
 privateDir(dirname(workspace));if(!isAbsolute(workspace)||resolve(workspace)!==workspace)throw invalid();
 mkdirSync(workspace,{mode:0o700});for(const [name,body] of Object.entries(fixture))durableCreate(join(workspace,name),body);
 const armed=clock(),grantId=randomUUID();
 const grant=parseGrant({schemaVersion,...(schemaVersion===2?{engineVersion,contractRevision:QUEUE_270_REVISION}:{}),grantId,requestId:pilotRequestId(grantId),armedAt:armed.toISOString(),expiresAt:new Date(+armed+30*60_000).toISOString(),
  binary,binaryDigest,descriptor,workspace,workspaceDigest:digest(fixtureIdentity(workspace)),mailboxDigest,refs:safeRefs,serverDigest:serverPin(target,schemaVersion),stateDigest:state.stateDigest});
 state.assertCurrent();durableCreate(grantPath(dir),canonicalDeliveryJson(grant));
 return {mode:'local-agent-pilot-armed',requestId:grant.requestId,grantId,expiresAt:grant.expiresAt,modelStartAuthorized:false};
}
export function readArmedPilot({root=ROOT,dir,config,clock=()=>new Date(),readService=readSharedOpenCodeService}){
 const state=openAgentObservationState(dir);let grant;
 try{grant=parseGrant(readPrivate(grantPath(dir)));}catch(error){if(error.code==='ENOENT')return null;throw invalid();}
 if(isConsumed(dir,grant.grantId)||Date.parse(grant.expiresAt)<=+clock())return null;
 let consumedHere=false;
 const check=(consumed=false)=>{state.assertCurrent();if(!same(parseGrant(readPrivate(grantPath(dir))),grant)||isConsumed(dir,grant.grantId)!==consumed||consumed&&!consumedHere||Date.parse(grant.expiresAt)<=+clock()||state.stateDigest!==grant.stateDigest||mailboxPin(config)!==grant.mailboxDigest)throw invalid();};
 check();
 return {grant,refs:grant.refs,check:()=>check(),
  async target(){check();const target=await verifyTarget(grant,root,dir,config,readService);check();return target;},
  consume(){check();durableCreate(marker(dir,grant.grantId),'');state.assertCurrent();consumedHere=true;},
  async verifyConsumedTarget(){check(true);const target=await verifyTarget(grant,root,dir,config,readService);check(true);return target;}};
}
// Revocation is serialized by the same exclusive marker as consumption; once
// consumed, an in-flight mutation cannot be taken back. No retry or reset.
export function revokePilot(dir){const state=openAgentObservationState(dir),grant=parseGrant(readPrivate(grantPath(dir)));state.assertCurrent();if(isConsumed(dir,grant.grantId))return {state:'already-consumed-or-revoked'};durableCreate(marker(dir,grant.grantId),'');state.assertCurrent();return {state:'revoked'};}

/** A bounded loopback request whose accepted socket is verified before auth. */
export async function pilotHttp(target,method,path,body,signal){
 if(!['GET','POST'].includes(method)||!/^\/api\/session(?:\/ses_[A-Za-z0-9]{1,96}(?:\/(?:prompt|inbox))?)?$/.test(path)||
    method==='GET'&&(path==='/api/session'||path.endsWith('/prompt')||body!==undefined)||
    method==='GET'&&path.endsWith('/inbox')&&target.public.version!==queueVersion||
    method==='POST'&&path!=='/api/session'&&!path.endsWith('/prompt'))throw invalid();
 const agent=sharedOpenCodeAgent(target.identity),payload=body===undefined?undefined:JSON.stringify(body);
 if(payload&&Buffer.byteLength(payload)>4096){agent.destroy();throw invalid();}
 try{return await new Promise((resolve,reject)=>{
  const deadline=AbortSignal.timeout(6000),abortSignal=signal?AbortSignal.any([deadline,signal]):deadline;
  const req=httpRequest({hostname:'127.0.0.1',port:target.port,path,method,agent,signal:abortSignal,headers:{accept:'application/json',authorization:`Basic ${Buffer.from(`opencode:${target.credential}`).toString('base64')}`,...(payload?{'content-type':'application/json','content-length':Buffer.byteLength(payload)}:{})}},res=>{
   if(method==='GET'&&res.statusCode===404){res.destroy();resolve(null);return;}
   if(res.statusCode!==200||!res.headers['content-type']?.startsWith('application/json')){res.destroy();reject(invalid());return;}
   let total=0;const chunks=[];res.on('data',chunk=>{total+=chunk.length;if(total>16384)req.destroy(invalid());else chunks.push(chunk);});
   res.on('end',()=>{try{resolve(decodeDeliveryJson(Buffer.concat(chunks)));}catch{reject(invalid());}});res.on('error',()=>reject(invalid()));
  });req.once('error',()=>reject(invalid()));req.end(payload);
 });}finally{agent.destroy();}
}
const report=(status,ref,clock)=>pilotReportSchema.parse({schemaVersion:1,mode:PILOT_REQUEST,observedAt:clock().toISOString(),status,sessionRef:ref,
 sessionCreated:status==='blocked'?false:status==='creation-unknown'?null:true,taskQueued:status==='queued'?true:['blocked','created-not-queued'].includes(status)?false:null,executionAuthorized:false,modelStartRequested:false,developmentResult:null,rawDataIncluded:false});
/** The only two writes are a new session and a fixed queued prompt with
 * resume:false. No endpoint can start a model, control an existing session,
 * or perform a shell action. Treat unknown outcomes as terminal for this grant. */
export async function executePilot({armed,target,clock=()=>new Date(),wire=pilotHttp,signal,assertCurrent=()=>{},verifyMailbox=async()=>{}}){
 const grant=armed.grant,sessionId='ses_'+randomUUID().replace(/-/g,''),messageId='msg_'+randomUUID().replace(/-/g,'');
 const ref='PILOT-'+digest({grantId:grant.grantId,sessionId}).slice(0,32),metadata={diPilot:grant.grantId};
 let began=false,created=false,queueStarted=false;
 const verify=async()=>{if(signal?.aborted||+clock()>=Date.parse(grant.expiresAt))throw invalid();assertCurrent();await verifyMailbox();const current=await armed.target();if(!sameSharedOpenCodeIdentity(current.identity,target.identity)||current.id!==target.id)throw invalid();return current;};
 const matches=value=>{const d=value?.data;return d&&d.id===sessionId&&d.parentID===undefined&&d.title===title&&same(d.metadata,metadata)&&same(d.permissions,permissions)&&d.location?.directory===grant.workspace&&Number.isFinite(d.time?.created)&&d.time.created>=Date.parse(grant.armedAt)&&d.time.created<=+clock()&&d.time.busy===undefined;};
 try{
  let current=await verify();if(await wire(current,'GET',`/api/session/${sessionId}`,undefined,signal)!==null)throw invalid();
  current=await verify();armed.consume(); // durable reservation before first write; no retries even after an uncertain network outcome
  began=true;
  const result=await wire(current,'POST','/api/session',{id:sessionId,title,location:{directory:grant.workspace},permissions,metadata},signal);
  if(!matches(result))throw invalid();
  // Reverify the local scope and active server before the next write, while
  // allowing the marker owned by this invocation (one-shot grant consumed).
  assertCurrent();if(signal?.aborted||+clock()>=Date.parse(grant.expiresAt))throw invalid();
  await verifyMailbox();const after=await readSharedOpenCodeServiceForExecution(armed,target); // test seam stays within the scoped grant
  if(!matches(await wire(after,'GET',`/api/session/${sessionId}`,undefined,signal)))throw invalid();created=true;
  await verifyMailbox();const finalTarget=await readSharedOpenCodeServiceForExecution(armed,target);assertCurrent();
  if(signal?.aborted||+clock()>=Date.parse(grant.expiresAt))throw invalid();
  queueStarted=true;const queued=await wire(finalTarget,'POST',`/api/session/${sessionId}/prompt`,{id:messageId,text:PILOT_TASK,delivery:'queue',resume:false},signal);
  const d=queued?.data;if(!d||d.id!==messageId||d.sessionID!==sessionId||d.type!=='user'||d.delivery!=='queue'||d.payload?.text!==PILOT_TASK||!Number.isFinite(d.time?.created)||d.time.created<Date.parse(grant.armedAt)||d.time.created>+clock())throw invalid();
  if(grant.schemaVersion===2){
   // The exact upstream queued-user shape allows optional attachments and
   // metadata, but the fixed DI task supplied none. Refuse even a matching
   // readback if it includes unexpected content or an unknown field.
   if(Object.keys(d).sort().join(',')!=='delivery,id,payload,sessionID,time,type'||Object.keys(d.time).join(',')!=='created'||
      Object.entries(d.payload).some(([key,value])=>key!=='text'&&
       !(['files','agents','skills'].includes(key)&&Array.isArray(value)&&value.length===0)&&
       !(key==='metadata'&&value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===0)))throw invalid();
   // 2.7.0's admission receipt is not evidence that the item is still
   // pending; a delivered item disappears from /inbox. Read only the
   // new session, demand exactly our unchanged item, then recheck idle
   // identity. Never inspect another session, steer, resume or retry.
   const readBackTarget=async()=>{
    assertCurrent();if(signal?.aborted||+clock()>=Date.parse(grant.expiresAt))throw invalid();
    await verifyMailbox();const current=await readSharedOpenCodeServiceForExecution(armed,target);
    assertCurrent();if(signal?.aborted||+clock()>=Date.parse(grant.expiresAt))throw invalid();return current;
   };
   const pending=await wire(await readBackTarget(),'GET',`/api/session/${sessionId}/inbox`,undefined,signal);
   if(!Array.isArray(pending?.data)||pending.data.length!==1||!same(pending.data[0],d))throw invalid();
   if(!matches(await wire(await readBackTarget(),'GET',`/api/session/${sessionId}`,undefined,signal)))throw invalid();
   assertCurrent();if(signal?.aborted||+clock()>=Date.parse(grant.expiresAt))throw invalid();
  }
  return report('queued',ref,clock);
 }catch{return report(created?(queueStarted?'created-queue-unknown':'created-not-queued'):began?'creation-unknown':'blocked',created?ref:null,clock);}
}
async function readSharedOpenCodeServiceForExecution(armed,previous){
 const next=await armed.verifyConsumedTarget();if(!sameSharedOpenCodeIdentity(next.identity,previous.identity)||next.id!==previous.id)throw invalid();return next;
}

/** Used only by the authenticated diagnostic loop. Reserve result capacity and
 * message identity BEFORE any mutation. A local grant alone never dispatches. */
export async function pilotTick({armed,binding,journal,inbox,capacity,clock=()=>new Date(),signal,verifyMailbox,send,run=executePilot}){
 if(!armed||signal?.aborted||capacity.nearCapacity||capacity.full)return false;
 const b=parseRelayBinding(binding),now=clock(),state=journal.read();
 if(state.lastPostAt!==null&&+now-Date.parse(state.lastPostAt)<60_000)return false;
 if(!inbox.privateMailboxVerified||inbox.executionAuthorized!==false||!['github-provider-observation','synthetic-http-fixture'].includes(inbox.mode))throw invalid();
 const rows=inbox.messages.filter(x=>x.envelope?.schemaVersion===4);
 const requests=rows.filter(x=>x.messageId===armed.grant.requestId);if(!requests.length)return false;if(requests.length!==1)throw invalid();
 const row=requests[0],m=parseRelayEnvelope(JSON.stringify(row.envelope));
 if(m.kind!=='agent-pilot-request'||m.grantId!==armed.grant.grantId||m.messageId!==row.messageId||relayEnvelopeConfirmation(JSON.stringify(m))!==row.digest||
    !['mailboxId','sessionId','taskId','runId','attempt'].every(k=>m[k]===b[k])||m.createdAt<armed.grant.armedAt||m.expiresAt>armed.grant.expiresAt||Date.parse(m.createdAt)>+now||Date.parse(m.expiresAt)<=+now+45000)throw invalid();
 const prior=state.requests.find(r=>r.id===m.messageId);if(prior){if(prior.digest!==row.digest)throw invalid();return false;}
 const confirm=()=>verifyMailbox(row);armed.check();await confirm();const target=await armed.target();armed.check();
 const reservedAt=clock();if(signal?.aborted||Date.parse(m.expiresAt)<=+reservedAt+45000)return false;
 journal.reserve({...state,posts:state.posts+1,lastPostAt:reservedAt.toISOString(),lastFingerprint:state.lastFingerprint??digest({kind:'agent-pilot-result'}),requests:[...state.requests,{id:m.messageId,digest:row.digest}]});
 const output=await run({armed,target,clock,signal,verifyMailbox:confirm,assertCurrent:()=>{if(+clock()>=Date.parse(m.expiresAt)-10000)throw invalid();}});
 const at=clock();if(signal?.aborted||Date.parse(m.expiresAt)<=+at+10000)return true;
 const message={schemaVersion:4,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:b.attempt,grantId:m.grantId,messageId:'MSG-PILOT-RESULT-'+randomUUID().toUpperCase(),sender:'agent',receiver:'dot',createdAt:at.toISOString(),expiresAt:m.expiresAt,kind:'agent-pilot-result',replyTo:m.messageId,report:output};
 const body=JSON.stringify(message);await send(body,relayEnvelopeConfirmation(body));return true;
}

function args(values){
 if(!values.length||values.length===1&&values[0]==='--help')return null;const out={};
 for(let i=0;i<values.length;i++){
  const key=values[i];if(Object.hasOwn(out,key))throw invalid();if(['--arm','--revoke'].includes(key)){out[key]=true;continue;}
  if(!['--config','--state-dir','--workspace','--descriptor','--binary','--base-ref','--head-ref','--engine-version'].includes(key)||!values[i+1]||values[i+1].startsWith('--'))throw invalid();out[key]=values[++i];
 }
 if(out['--revoke']&&Object.keys(out).length===2&&out['--state-dir'])return {revoke:true,dir:out['--state-dir']};
 if(!out['--arm']||out['--revoke']||Object.keys(out).length!==(out['--engine-version']?9:8)||
  !['--config','--state-dir','--workspace','--descriptor','--binary','--base-ref','--head-ref'].every(k=>typeof out[k]==='string'))throw invalid();
 return {dir:out['--state-dir'],config:out['--config'],workspace:out['--workspace'],descriptor:out['--descriptor'],binary:out['--binary'],engineVersion:out['--engine-version']??legacyVersion,refs:{baseRef:out['--base-ref'],headRef:out['--head-ref']}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{const o=args(process.argv.slice(2));if(!o)console.log(JSON.stringify({mode:'preview',usage:'--arm --config ABS --state-dir ABS --workspace NEW_ABS --descriptor ABS --binary ABS --base-ref BASE --head-ref HEAD [--engine-version 2.7.0] | --revoke --state-dir ABS',executionAuthorized:false}));else console.log(JSON.stringify(o.revoke?revokePilot(o.dir):await armPilot(o)));}
 catch{console.error('DI remote pilot blocked; no model start authorized.');process.exitCode=1;}
}

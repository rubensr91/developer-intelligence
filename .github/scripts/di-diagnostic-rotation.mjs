import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { localRelayConfig, privateRelayFile } from '../../apps/api/src/delivery/relay-local-config.ts';
import { parseRelayEnvelope } from '../../apps/api/src/delivery/relay.ts';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from '../../apps/api/src/delivery/snapshots.ts';
import { openDiagnosticJournal } from './di-diagnostic-relay.mjs';
import { acquireDirectoryLocks } from '../../apps/api/src/delivery/directory-lock.js';
import { rotationPendingPath, rotationCompletedPath } from '../../apps/api/src/delivery/diagnostic-rotation-markers.ts';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const fields=['stateDir','priorConfig','priorJournalDir','nextConfig','nextJournalDir'];
const journalName='di-relay-diagnostic-journal.json';
const lockName='di-relay-diagnostic-journal.lock';
const invalid=()=>new Error('DI diagnostic rotation proposal blocked');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const inside=(root,p)=>{const r=relative(root,p);return r===''||(!r.startsWith('../')&&r!=='..'&&!isAbsolute(r));};
const disjoint=(a,b)=>!inside(a,b)&&!inside(b,a);
function canonical(path){
 if(typeof path!=='string'||path.length===0||path.length>4096||[...path].some(c=>c.codePointAt(0)<32||c.codePointAt(0)===127)||
   !isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path)throw invalid();
 return path;
}
function privateDir(dir,root){
 canonical(dir);
 if(!disjoint(root,dir)||process.getuid===undefined)throw invalid();
 const st=lstatSync(dir,{bigint:true});
 if(!st.isDirectory()||st.uid!==BigInt(process.getuid())||(st.mode&0o777n)!==0o700n)throw invalid();
 // Bind the chosen directory object, not just its pathname, to the preview.
 return {device:String(st.dev),inode:String(st.ino),uid:String(st.uid)};
}
function privateControlDir(path){
 canonical(path);
 if(process.getuid===undefined)throw invalid();
 const st=lstatSync(path,{bigint:true});
 if(!st.isDirectory()||st.uid!==BigInt(process.getuid())||(st.mode&0o7777n)!==0o700n)throw invalid();
}
function missing(path){
 try{lstatSync(path);return false;}catch(error){if(error.code==='ENOENT')return true;throw invalid();}
}
function requireMissing(path){if(!missing(path))throw invalid();}
function options(input){
 if(!input||Object.getPrototypeOf(input)!==Object.prototype||Object.keys(input).sort().join(',')!==[...fields].sort().join(','))throw invalid();
 const out={};
 for(const field of fields){
  const property=Object.getOwnPropertyDescriptor(input,field);
  if(!property||!Object.hasOwn(property,'value'))throw invalid();
  out[field]=canonical(property.value);
 }
 return out;
}
function readConfig(path,root){
 if(!disjoint(root,path))throw invalid();
 // Reuse the production parser and private-parent/file checks. No key file
 // contents are read. Check the exact raw config bytes around parsing.
 const before=digest(privateRelayFile(path)),cfg=localRelayConfig(path),after=digest(privateRelayFile(path));
 if(before!==after||!isAbsolute(cfg.privateKeyPath)||resolve(cfg.privateKeyPath)!==cfg.privateKeyPath)throw invalid();
 return {cfg,sha256:before};
}
function matchIdentity(previous,next){
 const a=previous.github,b=next.github;
 if(!['repository','appId','appSlug','installationId'].every(k=>a[k]===b[k])||
    previous.privateKeyPath!==next.privateKeyPath||
    !['repositoryId','dotPrincipalId','agentPrincipalId','sessionId','taskId','runId','attempt'].every(k=>a.binding[k]===b.binding[k])||
    a.binding.mailboxId===b.binding.mailboxId||a.binding.pullRequestNumber===b.binding.pullRequestNumber)throw invalid();
}
function stopped(o){
 // Reject retained/legacy path locks and probe the stable directory gates
 // used by current workers and senders without mutating any directory.
 for(const path of new Set([join(o.stateDir,lockName),join(o.priorJournalDir,lockName),o.priorConfig+'.send.lock',o.nextConfig+'.send.lock']))requireMissing(path);
 for(const config of [o.priorConfig,o.nextConfig]){
  requireMissing(rotationPendingPath(config));
  requireMissing(rotationCompletedPath(config));
 }
 const gate=acquireDirectoryLocks([o.stateDir,o.priorJournalDir,o.nextJournalDir,dirname(o.priorConfig),dirname(o.nextConfig)]);
 gate.releaseAll();
}
function firstEpoch(o){
 // This planner deliberately addresses the first renewal from v1 only.
 // A future activated epoch/retirement/transition record is not silently discarded.
 for(const dir of new Set([o.priorJournalDir,o.stateDir]))
  for(const name of ['di-relay-diagnostic-epoch.json','di-relay-diagnostic-retired.json','di-relay-diagnostic-transition.json'])requireMissing(join(dir,name));
 if(readdirSync(o.nextJournalDir).length!==0)throw invalid();
}
function priorJournal(o,root,binding){
 const path=join(o.priorJournalDir,journalName);
 // openDiagnosticJournal alone returns an empty in-memory journal when
 // absent; explicitly require real nonempty prior bytes and match them.
 const raw=privateRelayFile(path);
 if(raw.length>16384)throw invalid();
 const sha256=digest(raw),journal=openDiagnosticJournal(o.priorJournalDir,root,binding).read();
 if(journal.posts<1||journal.lastPostAt===null||journal.lastFingerprint===null||
    canonicalDeliveryJson(journal)!==canonicalDeliveryJson(decodeDeliveryJson(raw))||
    sha256!==digest(privateRelayFile(path)))throw invalid();
 return {journal,sha256};
}
function inspect(input,root){
 const o=options(input);canonical(root);
 if(!lstatSync(root).isDirectory()||
    o.priorConfig===o.nextConfig||
    !disjoint(o.nextJournalDir,o.stateDir)||!disjoint(o.nextJournalDir,o.priorJournalDir)||
    (o.priorJournalDir!==o.stateDir&&!disjoint(o.priorJournalDir,o.stateDir))||
    !disjoint(o.nextJournalDir,o.priorConfig)||!disjoint(o.nextJournalDir,o.nextConfig)||
    [o.priorConfig,o.nextConfig].some(config=>[o.stateDir,o.priorJournalDir].some(dir=>!disjoint(dir,config))))throw invalid();
 privateControlDir(dirname(o.priorConfig));privateControlDir(dirname(o.nextConfig));
 const dirs={state:privateDir(o.stateDir,root),prior:privateDir(o.priorJournalDir,root),next:privateDir(o.nextJournalDir,root)};
 stopped(o);firstEpoch(o);
 const prior=readConfig(o.priorConfig,root),next=readConfig(o.nextConfig,root);
 matchIdentity(prior.cfg,next.cfg);
 if(!disjoint(o.nextJournalDir,prior.cfg.privateKeyPath)||!disjoint(o.nextJournalDir,next.cfg.privateKeyPath))throw invalid();
 const old=priorJournal(o,root,prior.cfg.github.binding);
 // Point-in-time consistency only. A preview never holds locks or grants
 // authority; subsequent activation will need atomic locking/retirement.
 if(prior.sha256!==digest(privateRelayFile(o.priorConfig))||next.sha256!==digest(privateRelayFile(o.nextConfig))||
   canonicalDeliveryJson(dirs)!==canonicalDeliveryJson({state:privateDir(o.stateDir,root),prior:privateDir(o.priorJournalDir,root),next:privateDir(o.nextJournalDir,root)}))throw invalid();
 stopped(o);firstEpoch(o);
 const summary={
  schemaVersion:1,mode:'offline-first-rotation-plan',
  priorJournalSha256:old.sha256,priorConfigSha256:prior.sha256,nextConfigSha256:next.sha256,
  priorBindingDigest:old.journal.bindingDigest,
  nextBindingDigest:digest(JSON.stringify(next.cfg.github.binding)),
  priorPosts:old.journal.posts,priorReservedRequests:old.journal.requests.length,
  priorJournalRetained:true,providerVerified:false,executionAuthorized:false,externalNetworkUsed:false,
 };
 // Paths and directory metadata are hashed locally, never returned as text.
 const planDigest=deliveryDigest('evidence',{diagnosticRotation:{root,paths:o,dirs,summary}});
 return {plan:{...summary,planDigest},prior:old.journal,nextBinding:next.cfg.github.binding};
}
/** A read-only local preview. Does not create, retire, reset or write a journal,
 * acquire locks, read signing-key bytes or contact a provider. */
export function planDiagnosticRotation(input,root){
 try{return Object.freeze(inspect(input,root).plan);}
 catch{throw invalid();}
}
/** Invalidate a previous proposal if any input object, config or journal
 * changed. Even an exact digest match is not execution approval. */
export function verifyDiagnosticRotationPlan(input,root,planDigest){
 try{
  const fresh=inspect(input,root).plan;
  if(typeof planDigest!=='string'||fresh.planDigest!==planDigest)throw invalid();
  return Object.freeze(fresh);
 }catch{throw invalid();}
}
/** Validate one *declared* new diagnostic request against retained prior
 * IDs. This is a preparatory replay guard, never a mailbox observation,
 * acknowledgment or permission to respond. */
export function checkDiagnosticRotationRequest(input,root,planDigest,body){
 try{
  const {plan,prior,nextBinding}=inspect(input,root);
  if(typeof planDigest!=='string'||plan.planDigest!==planDigest)throw invalid();
  const envelope=parseRelayEnvelope(body);
  if(envelope.kind!=='diagnostic-request'&&envelope.kind!=='agent-observation-request'&&envelope.kind!=='agent-pilot-request'||
    !['mailboxId','sessionId','taskId','runId','attempt'].every(k=>envelope[k]===nextBinding[k]))throw invalid();
  return Object.freeze({state:prior.requests.some(r=>r.id===envelope.messageId)?'blocked-previous-request':'unverified-candidate',
    executionAuthorized:false,providerVerified:false});
 }catch{throw invalid();}
}
const flags={'--state-dir':'stateDir','--prior-config':'priorConfig','--prior-journal-dir':'priorJournalDir','--next-config':'nextConfig','--next-journal-dir':'nextJournalDir'};
function args(values){
 if(!values.length||(values.length===1&&values[0]==='--help'))return null;
 const input={};let planned=false;
 for(let i=0;i<values.length;i++){
  const key=values[i];
  if(key==='--plan'){if(planned)throw invalid();planned=true;continue;}
  if(!Object.hasOwn(flags,key)||Object.hasOwn(input,flags[key])||!values[i+1]||values[i+1].startsWith('--'))throw invalid();
  input[flags[key]]=values[++i];
 }
 if(!planned||Object.keys(input).length!==fields.length)throw invalid();
 return input;
}
function main(){
 const input=args(process.argv.slice(2));
 if(!input){
  console.log(JSON.stringify({mode:'preview',usage:'--state-dir PATH --prior-config PATH --prior-journal-dir PATH --next-config PATH --next-journal-dir PATH --plan',
    executionAuthorized:false,externalNetworkUsed:false}));
  return;
 }
 console.log(JSON.stringify(planDiagnosticRotation(input,realpathSync(ROOT))));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{main();}catch{console.error('DI diagnostic rotation proposal blocked. No renewal performed.');process.exitCode=1;}
}

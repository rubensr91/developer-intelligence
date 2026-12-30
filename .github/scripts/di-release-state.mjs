import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseReleaseConfig } from './di-release-attestation.mjs';
import { LOCAL_HEAD_MODE, parseLocalReleaseConfig } from './di-release-local.mjs';

// The stage journal keeps replay tombstones; bound it separately from supervisor state.
const MAX=16384, MAX_STAGE=512*1024, MAX_ATTEMPTS=4, MAX_ARCHIVED=1024;
const supervisorLeases=new WeakMap();
const rebootLeases=new WeakSet();
export const releaseSha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v)&&v!=='0'.repeat(40);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const id=v=>typeof v==='string'&&/^[1-9][0-9]{0,15}$/.test(v)&&Number.isSafeInteger(Number(v));
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
export const stageReasons=Object.freeze(['reserved','ready','git-clone','candidate-moved','tree-policy','checkout','project-policy','runtime','install','lock-or-dependency','build','source-changed','disk-limit','journal-capacity','cancelled','unknown']);
const bad=()=>new Error('DI release journal invalid or blocked');
const need=ok=>{if(!ok)throw bad();};
export const within=(a,b)=>{const r=relative(a,b);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));};
export function verifyReleaseDirectory(path,checkoutRoot){
  const root=realpathSync(checkoutRoot);need(process.getuid!==undefined&&typeof path==='string'&&isAbsolute(path)&&resolve(path)===path&&realpathSync(path)===path&&!within(root,path)&&!within(path,root));
  const s=lstatSync(path);need(s.isDirectory()&&s.uid===process.getuid()&&(s.mode&0o077)===0);return path;
}
export function archivePreviousBootLock(path, bootTime){
  if(!Number.isSafeInteger(bootTime)||bootTime<=0||bootTime>Date.now())return false;
  try{
    const stat=lstatSync(path);
    if(realpathSync(path)!==path||stat.uid!==process.getuid()||(stat.mode&0o777)!==(stat.isDirectory()?0o700:0o600)||
      (!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1))||stat.ctimeMs>=bootTime)return false;
    renameSync(path,`${path}.preboot-${bootTime}-${randomUUID()}`);
    return true;
  }catch(error){if(error.code==='ENOENT')return false;throw error;}
}
function exists(path,max=MAX){try{const s=lstatSync(path);need(s.isFile()&&s.uid===process.getuid()&&(s.mode&0o077)===0&&s.nlink===1&&s.size<=max);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function read(path,max=MAX){const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const s=fstatSync(fd);need(s.isFile()&&s.uid===process.getuid()&&(s.mode&0o077)===0&&s.nlink===1&&s.size>0&&s.size<=max);const b=Buffer.alloc(s.size);need(readSync(fd,b,0,b.length,null)===b.length&&fstatSync(fd).size===b.length);return JSON.parse(b.toString('utf8'));}finally{closeSync(fd);}}
function write(dir,dest,value,max=MAX){need(Buffer.byteLength(JSON.stringify(value))<=max);exists(dest,max);const tmp=join(dir,`.di-stage-${randomUUID()}.tmp`);let fd;try{fd=openSync(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);closeSync(fd);fd=undefined;exists(dest,max);renameSync(tmp,dest);const parent=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY);try{fsyncSync(parent);}finally{closeSync(parent);}}finally{if(fd!==undefined)closeSync(fd);rmSync(tmp,{force:true});}}
const localConfig=c=>c?.mode===LOCAL_HEAD_MODE;
function parseBindingConfig(c){return localConfig(c)?parseLocalReleaseConfig(c):parseReleaseConfig(c);}
const bind=c=>localConfig(c)
  ? createHash('sha256').update(JSON.stringify([LOCAL_HEAD_MODE,c.repo])).digest('hex')
  : createHash('sha256').update(JSON.stringify([c.repository,c.repositoryId,c.origin,c.branch,c.workflowId])).digest('hex');
const validCore=r=>(r.previous===null||releaseSha(r.previous))&&iso(r.updatedAt)&&['preparing','ready','failed','unknown'].includes(r.state)&&stageReasons.includes(r.reason)&&(r.state==='ready'?(r.reason==='ready'&&releaseSha(r.tree)&&digest(r.lockDigest)):(r.tree===null&&r.lockDigest===null&&r.reason!=='ready'));
const validRecord=(r,local=false)=>{
  const keys=r&&typeof r==='object'?Object.keys(r).sort().join(','):'';
  if(!r||typeof r!=='object'||!releaseSha(r.sha)||!validCore(r))return false;
  if(local)return keys==='lockDigest,previous,reason,sha,source,state,tree,updatedAt'&&r.source===LOCAL_HEAD_MODE;
  return keys==='lockDigest,previous,reason,runId,sha,state,tree,updatedAt'&&id(r.runId);
};
function validate(j,b,local){
  need(j&&j.bindingDigest===b&&Array.isArray(j.records)&&j.records.length<=MAX_ATTEMPTS&&j.records.every(r=>validRecord(r,local)));
  if(j.schemaVersion===1)need(Object.keys(j).sort().join(',')==='bindingDigest,records,schemaVersion');
  else need(j.schemaVersion===2&&Object.keys(j).sort().join(',')==='archive,bindingDigest,records,schemaVersion'&&Array.isArray(j.archive)&&j.archive.length<=MAX_ARCHIVED&&j.archive.every(r=>validRecord(r,local)&&['ready','failed'].includes(r.state)));
  const all=[...j.records,...(j.archive??[])];need(new Set(all.map(r=>r.sha)).size===all.length);return j;
}
// Only historical, ready attempts are eligible for archival. Failed and
// uncertain attempts remain in the live window; active and rollback are never
// removed. The archived records are still replay tombstones, not runnable stages.
export function rotationCandidate(stage,supervisor,head){
  const archive=stage.archive??[],records=stage.records;
  if(!releaseSha(head)||records.length!==MAX_ATTEMPTS||archive.length>=MAX_ARCHIVED||
    !supervisor||supervisor.phase!=='running'||supervisor.candidate!==null||
    supervisor.failed.includes(supervisor.active)||supervisor.failed.includes(head)||
    [...records,...archive].some(r=>r.sha===head)||
    records.some(r=>r.state==='preparing'||r.state==='unknown'))return null;
  const ready=sha=>records.find(r=>r.sha===sha&&r.state==='ready');
  const current=ready(supervisor.active);
  if(!current||(supervisor.previous!==null&&!ready(supervisor.previous)))return null;
  const protectedShas=new Set([supervisor.active,supervisor.previous,current.previous,...supervisor.failed]);
  const eligible=state=>records.find(r=>r.state===state&&!protectedShas.has(r.sha));
  return (eligible('failed')??eligible('ready'))?.sha??null;
}
export function openStageJournal(dir,root,config){
  verifyReleaseDirectory(dir,root);const local=localConfig(config),b=bind(parseBindingConfig(config)),path=join(dir,'di-release-stage.json');let j=exists(path,MAX_STAGE)?validate(read(path,MAX_STAGE),b,local):{schemaVersion:1,bindingDigest:b,records:[]};
  const save=next=>{verifyReleaseDirectory(dir,root);validate(next,b,local);write(dir,path,next,MAX_STAGE);j=next;};
  return {read:()=>structuredClone(j),
    reserve(record){need(validRecord(record,local)&&record.state==='preparing'&&record.reason==='reserved'&&j.records.length<MAX_ATTEMPTS&&!(j.archive??[]).some(r=>r.sha===record.sha)&&!j.records.some(r=>r.sha===record.sha||r.state==='preparing'||r.state==='unknown')&&(record.previous===null||j.records.some(r=>r.sha===record.previous&&r.state==='ready')));save({...j,records:[...j.records,record]});},
    finish(sha,record){const old=j.records.find(r=>r.sha===sha);need(old?.state==='preparing'&&validRecord(record,local)&&record.sha===old.sha&&record.previous===old.previous&&(local?record.source===old.source:record.runId===old.runId)&&record.updatedAt>=old.updatedAt&&record.state!=='preparing');save({...j,records:j.records.map(r=>r.sha===sha?record:r)});},
    rotate(supervisor,head,lease){need(supervisorLeases.get(lease)===dir);const sha=rotationCandidate(j,supervisor,head);need(sha!==null);const old=j.records.find(r=>r.sha===sha);
      // One atomic replacement keeps both the audit record and the live window
      // consistent through a crash. No release directories are touched.
      save({...j,schemaVersion:2,records:j.records.filter(r=>r.sha!==sha),archive:[...(j.archive??[]),old]});return j.archive.length;}
  };
}
export async function withStageLock(dir,root,fn){verifyReleaseDirectory(dir,root);const path=join(dir,'di-release-stage.lock');const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);closeSync(fd);try{return await fn();}finally{unlinkSync(path);}}

// Supervisor state never contains a PID, command, credential or mutable process handle.
// Ownership survives only in memory; a crash is deliberately not recovered automatically.
const supervisorPhases=['stopped','starting','running','stopping','rollback','blocked'];
const supervisorReason=['initial','operator-stop','starting','verified','switch','candidate-failed','rollback','stop-unknown','health-failed','state-unknown','host-reboot'];
function validateSupervisor(j,b){
  need(j&&Object.keys(j).sort().join(',')==='active,bindingDigest,candidate,failed,phase,previous,reason,schemaVersion,updatedAt'&&j.schemaVersion===1&&j.bindingDigest===b&&supervisorPhases.includes(j.phase)&&supervisorReason.includes(j.reason)&&iso(j.updatedAt)&&[j.active,j.candidate,j.previous].every(v=>v===null||releaseSha(v))&&Array.isArray(j.failed)&&j.failed.length<=MAX_ATTEMPTS&&j.failed.every(releaseSha)&&new Set(j.failed).size===j.failed.length);
  need(j.previous===null||j.previous!==j.active);
  if(j.phase==='running')need(j.active!==null&&j.candidate===null&&!j.failed.includes(j.active));
  if(j.phase==='stopped')need(j.candidate===null&&(j.active===null||!j.failed.includes(j.active)));
  if(j.phase==='starting'||j.phase==='rollback')need(j.candidate!==null&&!j.failed.includes(j.candidate));
  return j;
}
export function openSupervisorJournal(dir,root,config){
  verifyReleaseDirectory(dir,root);const b=bind(parseBindingConfig(config)),path=join(dir,'di-release-supervisor.json');
  let j=exists(path)?validateSupervisor(read(path),b):{schemaVersion:1,bindingDigest:b,phase:'stopped',active:null,previous:null,candidate:null,failed:[],reason:'initial',updatedAt:new Date().toISOString()};
  const transitions={stopped:['starting','blocked'],starting:['running','rollback','stopping','blocked'],running:['stopping','blocked'],stopping:['stopped','starting','rollback','blocked'],rollback:['running','stopping','blocked'],blocked:[]};
  const save=(phase,reason,fields={})=>{
    const next={...j,...fields,phase,reason,updatedAt:new Date().toISOString()};
    need(j.failed.every(s=>next.failed.includes(s)));validateSupervisor(next,b);verifyReleaseDirectory(dir,root);write(dir,path,next);j=next;return structuredClone(next);
  };
  return {read:()=>structuredClone(j),set(phase,reason,fields={}){
    need(transitions[j.phase].includes(phase)&&Object.keys(fields).every(k=>['active','previous','candidate','failed'].includes(k)));
    return save(phase,reason,fields);
  },resumeAfterBoot(lease){
    need(rebootLeases.has(lease)&&supervisorLeases.get(lease)===dir&&j.phase==='running'&&j.candidate===null);
    return save('stopped','host-reboot');
  }};
}
export async function withSupervisorLock(dir,root,fn,{bootTime=null}={}){
  verifyReleaseDirectory(dir,root);const path=join(dir,'di-release-supervisor.lock');
  const recovered=archivePreviousBootLock(path,bootTime);
  const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{fsyncSync(fd);}finally{closeSync(fd);}
  const parent=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY);try{fsyncSync(parent);}finally{closeSync(parent);}
  const lease=Object.freeze({});supervisorLeases.set(lease,dir);if(recovered)rebootLeases.add(lease);
  try{return await fn(lease,recovered);}finally{supervisorLeases.delete(lease);unlinkSync(path);}
}

export async function reconcileInterruptedStage(dir,root,config,lease,bootTime){
  need(supervisorLeases.get(lease)===dir);
  if(!archivePreviousBootLock(join(dir,'di-release-stage.lock'),bootTime))return;
  await withStageLock(dir,root,async()=>{
    const journal=openStageJournal(dir,root,config);
    for(const record of journal.read().records.filter(row=>row.state==='preparing')){
      journal.finish(record.sha,{...record,state:'failed',reason:'cancelled',updatedAt:new Date().toISOString()});
    }
  });
}

// The supervisor calls this only while it owns the supervisor lock. The stage
// lock serializes archive migration with the standalone staging CLI.
export async function rotateStageJournal(dir,root,config,expected,head,lease){
  need(supervisorLeases.get(lease)===dir);
  return withStageLock(dir,root,async()=>{
    const current=openSupervisorJournal(dir,root,config).read();
    need(JSON.stringify(current)===JSON.stringify(expected));
    return openStageJournal(dir,root,config).rotate(current,head,lease);
  });
}

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseReleaseConfig } from './di-release-attestation.mjs';

const MAX=16384, MAX_ATTEMPTS=4;
export const releaseSha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v)&&v!=='0'.repeat(40);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const id=v=>typeof v==='string'&&/^[1-9][0-9]{0,15}$/.test(v)&&Number.isSafeInteger(Number(v));
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
export const stageReasons=Object.freeze(['reserved','ready','git-clone','candidate-moved','tree-policy','checkout','project-policy','runtime','install','lock-or-dependency','build','source-changed','disk-limit','cancelled','unknown']);
const bad=()=>new Error('DI release journal invalid or blocked');
const need=ok=>{if(!ok)throw bad();};
export const within=(a,b)=>{const r=relative(a,b);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));};
export function verifyReleaseDirectory(path,checkoutRoot){
  const root=realpathSync(checkoutRoot);need(process.getuid!==undefined&&typeof path==='string'&&isAbsolute(path)&&resolve(path)===path&&realpathSync(path)===path&&!within(root,path)&&!within(path,root));
  const s=lstatSync(path);need(s.isDirectory()&&s.uid===process.getuid()&&(s.mode&0o077)===0);return path;
}
function exists(path){try{const s=lstatSync(path);need(s.isFile()&&s.uid===process.getuid()&&(s.mode&0o077)===0&&s.nlink===1&&s.size<=MAX);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function read(path){const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const s=fstatSync(fd);need(s.isFile()&&s.uid===process.getuid()&&(s.mode&0o077)===0&&s.nlink===1&&s.size>0&&s.size<=MAX);const b=Buffer.alloc(s.size);need(readSync(fd,b,0,b.length,null)===b.length&&fstatSync(fd).size===b.length);return JSON.parse(b.toString('utf8'));}finally{closeSync(fd);}}
function write(dir,dest,value){exists(dest);const tmp=join(dir,`.di-stage-${randomUUID()}.tmp`);let fd;try{fd=openSync(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);closeSync(fd);fd=undefined;exists(dest);renameSync(tmp,dest);const parent=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY);try{fsyncSync(parent);}finally{closeSync(parent);}}finally{if(fd!==undefined)closeSync(fd);rmSync(tmp,{force:true});}}
const bind=c=>createHash('sha256').update(JSON.stringify([c.repository,c.repositoryId,c.origin,c.branch,c.workflowId])).digest('hex');
const validRecord=r=>r&&Object.keys(r).sort().join(',')==='lockDigest,previous,reason,runId,sha,state,tree,updatedAt'&&releaseSha(r.sha)&&(r.previous===null||releaseSha(r.previous))&&id(r.runId)&&iso(r.updatedAt)&&['preparing','ready','failed','unknown'].includes(r.state)&&stageReasons.includes(r.reason)&&(r.state==='ready'?(r.reason==='ready'&&releaseSha(r.tree)&&digest(r.lockDigest)):(r.tree===null&&r.lockDigest===null&&r.reason!=='ready'));
function validate(j,b){need(j&&Object.keys(j).sort().join(',')==='bindingDigest,records,schemaVersion'&&j.schemaVersion===1&&j.bindingDigest===b&&Array.isArray(j.records)&&j.records.length<=MAX_ATTEMPTS&&j.records.every(validRecord)&&new Set(j.records.map(r=>r.sha)).size===j.records.length);return j;}
export function openStageJournal(dir,root,config){
  verifyReleaseDirectory(dir,root);const b=bind(parseReleaseConfig(config)),path=join(dir,'di-release-stage.json');let j=exists(path)?validate(read(path),b):{schemaVersion:1,bindingDigest:b,records:[]};
  const save=next=>{verifyReleaseDirectory(dir,root);validate(next,b);write(dir,path,next);j=next;};
  return {read:()=>structuredClone(j),reserve(record){need(validRecord(record)&&record.state==='preparing'&&record.reason==='reserved'&&j.records.length<MAX_ATTEMPTS&&!j.records.some(r=>r.sha===record.sha||r.state==='preparing'||r.state==='unknown')&&(record.previous===null||j.records.some(r=>r.sha===record.previous&&r.state==='ready')));save({...j,records:[...j.records,record]});},finish(sha,record){const old=j.records.find(r=>r.sha===sha);need(old?.state==='preparing'&&validRecord(record)&&record.sha===old.sha&&record.previous===old.previous&&record.runId===old.runId&&record.updatedAt>=old.updatedAt&&record.state!=='preparing');save({...j,records:j.records.map(r=>r.sha===sha?record:r)});}};
}
export async function withStageLock(dir,root,fn){verifyReleaseDirectory(dir,root);const path=join(dir,'di-release-stage.lock');const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);closeSync(fd);try{return await fn();}finally{unlinkSync(path);}}

// Supervisor state never contains a PID, command, credential or mutable process handle.
// Ownership survives only in memory; a crash is deliberately not recovered automatically.
const supervisorPhases=['stopped','starting','running','stopping','rollback','blocked'];
const supervisorReason=['initial','operator-stop','starting','verified','switch','candidate-failed','rollback','stop-unknown','health-failed','state-unknown'];
function validateSupervisor(j,b){
  need(j&&Object.keys(j).sort().join(',')==='active,bindingDigest,candidate,failed,phase,previous,reason,schemaVersion,updatedAt'&&j.schemaVersion===1&&j.bindingDigest===b&&supervisorPhases.includes(j.phase)&&supervisorReason.includes(j.reason)&&iso(j.updatedAt)&&[j.active,j.candidate,j.previous].every(v=>v===null||releaseSha(v))&&Array.isArray(j.failed)&&j.failed.length<=MAX_ATTEMPTS&&j.failed.every(releaseSha)&&new Set(j.failed).size===j.failed.length);
  need(j.previous===null||j.previous!==j.active);
  if(j.phase==='running')need(j.active!==null&&j.candidate===null&&!j.failed.includes(j.active));
  if(j.phase==='stopped')need(j.candidate===null&&(j.active===null||!j.failed.includes(j.active)));
  if(j.phase==='starting'||j.phase==='rollback')need(j.candidate!==null&&!j.failed.includes(j.candidate));
  return j;
}
export function openSupervisorJournal(dir,root,config){
  verifyReleaseDirectory(dir,root);const b=bind(parseReleaseConfig(config)),path=join(dir,'di-release-supervisor.json');
  let j=exists(path)?validateSupervisor(read(path),b):{schemaVersion:1,bindingDigest:b,phase:'stopped',active:null,previous:null,candidate:null,failed:[],reason:'initial',updatedAt:new Date().toISOString()};
  const transitions={stopped:['starting','blocked'],starting:['running','rollback','stopping','blocked'],running:['stopping','blocked'],stopping:['stopped','starting','rollback','blocked'],rollback:['running','stopping','blocked'],blocked:[]};
  return {read:()=>structuredClone(j),set(phase,reason,fields={}){
    need(transitions[j.phase].includes(phase)&&Object.keys(fields).every(k=>['active','previous','candidate','failed'].includes(k)));
    const next={...j,...fields,phase,reason,updatedAt:new Date().toISOString()};
    need(j.failed.every(s=>next.failed.includes(s)));validateSupervisor(next,b);verifyReleaseDirectory(dir,root);write(dir,path,next);j=next;return structuredClone(next);
  }};
}
export async function withSupervisorLock(dir,root,fn){
  verifyReleaseDirectory(dir,root);const path=join(dir,'di-release-supervisor.lock');
  const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{fsyncSync(fd);}finally{closeSync(fd);}
  const parent=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY);try{fsyncSync(parent);}finally{closeSync(parent);}
  try{return await fn();}finally{unlinkSync(path);}
}

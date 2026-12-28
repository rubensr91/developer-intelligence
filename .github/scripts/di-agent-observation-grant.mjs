import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, realpathSync } from 'node:fs';
import directoryLock from '../../apps/api/src/delivery/directory-lock.js';
import { isAbsolute, join, resolve } from 'node:path';

const prefix='di-agent-observation-revoked-', maxRevocations=100;
export const agentObservationGrantId=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const invalid=()=>new Error('DI agent observation state unverified');
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.uid===b.uid;
function identity(dir){
  if(!process.getuid||!isAbsolute(dir)||resolve(dir)!==dir||realpathSync(dir)!==dir)throw invalid();
  const info=lstatSync(dir);
  if(!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o7777)!==0o700)throw invalid();
  return {path:dir,dev:info.dev,ino:info.ino,uid:info.uid};
}
export function openAgentObservationState(dir){
  const original=identity(dir);
  const stateDigest=createHash('sha256').update('di-agent-observation-state-v1\0').update(JSON.stringify(original)).digest('hex');
  const assertCurrent=()=>{if(!same(identity(dir),original))throw invalid();};
  function markPath(id){
    if(typeof id!=='string'||!agentObservationGrantId.test(id))throw invalid();
    assertCurrent();return join(dir,prefix+id);
  }
  function marked(path){
    try{
      const info=lstatSync(path);
      if(!info.isFile()||info.uid!==original.uid||(info.mode&0o7777)!==0o600||info.nlink!==1||info.size!==0)throw invalid();
      return true;
    }catch(error){if(error.code==='ENOENT')return false;throw error;}
  }
  function full(){
    assertCurrent();return readdirSync(dir).filter(name=>name.startsWith(prefix)).length>=maxRevocations;
  }
  return {stateDigest,assertCurrent,revoked(id){return marked(markPath(id))||full();},revoke(id){
    const path=markPath(id);if(marked(path)||full())return;
    const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try{fsyncSync(fd);}finally{closeSync(fd);}
    assertCurrent();
    const parent=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{if(!same(fstatSync(parent),original))throw invalid();fsyncSync(parent);}finally{closeSync(parent);}
    assertCurrent();
  }};
}

// Serialize on the stable directory inode with a kernel lock; never create
// or unlink a filename lock. Legacy path locks are rejected, not adopted.
export function lockDiagnosticState(dir,state=openAgentObservationState(dir)){
  state.assertCurrent();
  const lock=directoryLock.acquireDirectoryLocks([dir]);
  try{
    state.assertCurrent();
    const legacy=join(dir,'di-relay-diagnostic-journal.lock');
    try{lstatSync(legacy);throw invalid();}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }catch(error){
    try{lock.releaseAll();}catch{/* unknown residue remains fail-closed */}
    throw error;
  }
  let released=false;
  const release=()=>{
    if(released)return;
    released=true;
    let failure;
    try{state.assertCurrent();}catch(error){failure=error;}
    try{lock.releaseAll();}catch(error){failure=failure??error;}
    if(failure)throw failure;
  };
  release.directoryLock=lock;
  return release;
}
export function revokeStoppedAgentObservation(dir,grant){
  const state=openAgentObservationState(dir);
  if(state.stateDigest!==grant.stateDigest)throw invalid();
  const release=lockDiagnosticState(dir,state);
  try{state.revoke(grant.grantId);}finally{release();}
}

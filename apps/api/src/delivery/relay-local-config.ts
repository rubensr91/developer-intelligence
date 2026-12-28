import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { decodeDeliveryJson } from './snapshots';
import { parseGitHubRelayConfig } from './relay-github';
import { acquireDirectoryLocks } from './directory-lock.js';
import { assertConfigRotationSendAllowed } from './diagnostic-rotation-markers';

const MAX_FILE=32768;
const invalid=():never=>{throw new Error('Invalid local relay input');};
export function privateRelayFile(path:string):Buffer{
  if(!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path||process.getuid===undefined)return invalid();
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const s=fstatSync(fd);
    if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)!==0||s.nlink!==1||s.size<=0||s.size>MAX_FILE)return invalid();
    const out=Buffer.alloc(s.size),n=readSync(fd,out,0,out.length,null);
    if(n!==out.length||fstatSync(fd).size!==s.size)return invalid();return out;
  }finally{closeSync(fd);}
}
function privateParent(path:string){
  const dir=dirname(path);
  if(!isAbsolute(path)||resolve(path)!==path||realpathSync(dir)!==dir)return invalid();
  const st=statSync(dir);
  if(!st.isDirectory()||st.uid!==process.getuid?.()||(st.mode&0o077)!==0)return invalid();
}
export async function withLocalRelaySendLock<T>(configPath:string,send:()=>Promise<T>,held?:unknown):Promise<T>{
  privateParent(configPath);
  const dir=dirname(configPath);
  const reuse=held&&typeof held==='object'&&typeof (held as {assertHeld?:unknown}).assertHeld==='function'
    ? held as {assertHeld:(path:string)=>boolean} : null;
  let reused=false;
  if(reuse)reused=reuse.assertHeld(dir);
  const lock=reused?null:acquireDirectoryLocks([dir]);
  try{
    if(reuse&&reused)reuse.assertHeld(dir);
    const legacy=configPath+'.send.lock';
    try{lstatSync(legacy);return invalid();}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(reused){
      const legacyJournal=join(dir,'di-relay-diagnostic-journal.lock');
      try{lstatSync(legacyJournal);return invalid();}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
    assertConfigRotationSendAllowed(configPath);
    if(reuse&&reused)reuse.assertHeld(dir);
    return await send();
  }finally{lock?.releaseAll();}
}
export function localRelayConfig(path:string){
  privateParent(path);
  const raw=z.strictObject({github:z.unknown(),privateKeyPath:z.string().min(1).max(4096)}).parse(decodeDeliveryJson(privateRelayFile(path)));
  return {github:parseGitHubRelayConfig(raw.github),privateKeyPath:raw.privateKeyPath};
}

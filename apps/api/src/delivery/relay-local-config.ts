import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { decodeDeliveryJson } from './snapshots';
import { parseGitHubRelayConfig } from './relay-github';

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
export async function withLocalRelaySendLock<T>(configPath:string,send:()=>Promise<T>):Promise<T>{
  privateParent(configPath);const lock=configPath+'.send.lock';
  const fd=openSync(lock,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{return await send();}finally{closeSync(fd);unlinkSync(lock);}
}
export function localRelayConfig(path:string){
  privateParent(path);
  const raw=z.strictObject({github:z.unknown(),privateKeyPath:z.string().min(1).max(4096)}).parse(decodeDeliveryJson(privateRelayFile(path)));
  return {github:parseGitHubRelayConfig(raw.github),privateKeyPath:raw.privateKeyPath};
}

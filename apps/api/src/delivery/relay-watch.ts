import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { decodeDeliveryJson } from './snapshots';
import { GitHubRelayTransientError } from './relay-github';
import { RELAY_SNAPSHOT_BYTES } from './relay-limits';

const maxSpool = RELAY_SNAPSHOT_BYTES;
const invalid = ():never=>{throw new Error('Invalid relay spool or another watcher already holds its lock');};
const spoolSchema=z.strictObject({schemaVersion:z.literal(1),kind:z.literal('relay-local-spool'),state:z.enum(['observed','unknown','stopped']),
  checkedAt:z.string(),snapshot:z.unknown(),deliveryOnly:z.literal(true),executionAuthorized:z.literal(false)});
export type RelayLocalSpool = z.infer<typeof spoolSchema>;
function verifyDirectory(path:string){
  if(process.getuid===undefined||!isAbsolute(path)||resolve(path)!==path||realpathSync(dirname(path))!==dirname(path)||basename(path)!=='relay-inbox.json')return invalid();
  const parent=dirname(path),st=lstatSync(parent);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077)!==0)return invalid();
}
function verifyPresent(path:string){
  try{const st=lstatSync(path);if(!st.isFile()||st.uid!==process.getuid?.()||(st.mode&0o077)!==0||st.nlink!==1||st.size>maxSpool)return invalid();return true;}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}
}
function writeSpool(path:string,value:RelayLocalSpool){
  verifyDirectory(path);verifyPresent(path);
  const bytes=Buffer.from(JSON.stringify(value),'utf8');if(bytes.length>maxSpool)return invalid();
  const temp=join(dirname(path),'.relay-'+randomUUID()+'.tmp');
  let fd:number|undefined;
  try{
    fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    writeFileSync(fd,bytes);fsyncSync(fd);closeSync(fd);fd=undefined;
    verifyPresent(path);renameSync(temp,path);
    // Best-effort durability of the private directory entry on POSIX.
    const d=openSync(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY);
    try{fsyncSync(d);}finally{closeSync(d);}
  }finally{if(fd!==undefined)closeSync(fd);rmSync(temp,{force:true});}
}
export function readRelaySpool(path:string,now:Date=new Date()){
  verifyDirectory(path);if(!verifyPresent(path))return invalid();
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const st=fstatSync(fd);
    if(!st.isFile()||st.uid!==process.getuid?.()||(st.mode&0o077)!==0||st.nlink!==1||st.size>maxSpool)return invalid();
    const bytes=Buffer.alloc(st.size);const count=readSync(fd,bytes,0,bytes.length,null);
    if(count!==bytes.length||fstatSync(fd).size!==st.size)return invalid();
    const raw=spoolSchema.parse(decodeDeliveryJson(bytes,maxSpool));
    const t=Date.parse(raw.checkedAt);
    const stale=raw.state!=='observed'||!Number.isFinite(t)||!Number.isFinite(now.getTime())||now.getTime()<t||now.getTime()-t>120_000;
    return {...raw,stale,currentSnapshot:stale?null:raw.snapshot};
  }finally{closeSync(fd);}
}

// Passive read-only listener. Explicit call only. No model, prompt injection,
// local swarm mutation, command dispatch, automatic ACK or outbound messaging.
export async function watchRelayInbox(path:string,poll:()=>Promise<unknown>,signal:AbortSignal,
  options:{clock?:()=>Date;delay?:(signal:AbortSignal,ms:number)=>Promise<void>}={}){
  verifyDirectory(path);
  const lock=path+'.lock';let fd:number|undefined;
  try{fd=openSync(lock,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);}
  catch{return invalid();}
  let last:unknown=null,retries=0;
  const clock=options.clock??(()=>new Date());
  const write=(state:RelayLocalSpool['state'])=>writeSpool(path,{schemaVersion:1,kind:'relay-local-spool',state,checkedAt:clock().toISOString(),
    snapshot:last,deliveryOnly:true,executionAuthorized:false});
  try{
    closeSync(fd);fd=undefined;
    // Do not display a prior run as connected while the first poll is pending.
    write('unknown');
    while(!signal.aborted){
      let interval=60_000;
      try{last=await poll();write('observed');retries=0;}
      catch(e){
        write('unknown');
        if(!(e instanceof GitHubRelayTransientError)||retries>=3)throw new Error('GitHub relay: watcher stopped; last snapshot marked unknown',{cause:e});
        interval=Math.max(60_000*2**retries,e.retryAfterMs);retries++;
        if(!Number.isFinite(interval)||interval>900_000)throw new Error('GitHub relay: watcher stopped; provider retry delay exceeds limit',{cause:e});
      }
      if(signal.aborted)break;
      try{await (options.delay?options.delay(signal,interval):sleep(interval,undefined,{signal}));}
      catch(e){if(!signal.aborted){write('unknown');throw e;}}
    }
    write('stopped');
    return {state:'stopped',deliveryOnly:true,executionAuthorized:false};
  }finally{if(fd!==undefined)closeSync(fd);unlinkSync(lock);}
}

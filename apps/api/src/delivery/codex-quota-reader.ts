import { createHash, randomUUID } from 'node:crypto';
import { spawn, type SpawnOptions } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { decodeDeliveryJson } from './snapshots';
import { previewQuotaObservation } from './quota-observation';

const MAX_FRAME=65_536;
const MAX_TOTAL=131_072;
const MAX_FRAMES=32;
const DEADLINE=10_000;
const MAX_BINARY_BYTES=512*1024*1024;
export type CodexQuotaBinding={accountId:string;poolId:string};
export type CodexQuotaReason='observed'|'source-unavailable'|'protocol-error'|'server-request'|'server-error'|'timeout'|'disconnected'|'refresh-required'|'clock-regression'|'binary-unverified'|'start-failed'|'stop-unconfirmed';
type Binding=CodexQuotaBinding;
type Reason=CodexQuotaReason;
const object=(o:unknown):o is Record<string,unknown>=>typeof o==='object'&&o!==null&&!Array.isArray(o);
const validBinding=(b:Binding)=>/^ACCOUNT-[A-Z0-9][A-Z0-9_-]{0,62}$/.test(b.accountId)&&/^POOL-[A-Z0-9][A-Z0-9_-]{0,62}$/.test(b.poolId);
function quota(binding:Binding,time:number,payload:unknown=null){
  const status=payload===null?'unavailable':'ok';
  return previewQuotaObservation({schemaVersion:1,observations:[{provider:'openai-codex',accountId:binding.accountId,poolId:binding.poolId,observedAt:new Date(time).toISOString(),status,retryAfterSeconds:null,payload}]},time);
}
export function codexQuotaResult(binding:Binding,reason:Reason,time:number,readRequestSent:boolean,replyObserved:boolean,payload:unknown=null){
  return {schemaVersion:1,mode:'local-codex-quota-read',reason,readRequestSent,replyObserved,quota:quota(binding,time,payload),
    poolIdentityVerified:false,readOnly:true,executionAuthorized:false,automaticSwitch:false,modelCalls:0,persistent:false} as const;
}
const result=codexQuotaResult;
export type CodexQuotaResult=ReturnType<typeof result>;
type Result=CodexQuotaResult;

/** One stable App Server handshake and one account-wide limits read; no
 * account/login, thread, turn, reset consumption, billing or fallback method.
 * Streams must belong to a dedicated local connection controlled by caller.
 * Unknown server requests are not answered; notifications are never treated
 * as complete quota observations or instructions. */
export function readCodexQuotaStream(binding:Binding,fromServer:Readable,toServer:Writable,clock:()=>number=Date.now):Promise<Result>{
  if(!validBinding(binding))throw new Error('Invalid quota binding');
  const started=clock();
  return new Promise(resolve=>{
    const initId=randomUUID(),readId=randomUUID();
    let completed=false,phase:'initialize'|'read'='initialize',readSent=false,replyObserved=false,invalidated=false,frames=0,total=0;
    let buffer=Buffer.alloc(0);
    function finish(reason:Reason,payload:unknown=null){
      if(completed)return;
      completed=true;clearTimeout(timer);fromServer.off('data',onData);fromServer.off('end',onEnd);fromServer.off('close',onEnd);
      // Keep harmless error handlers until the owner closes its pipes, to avoid
      // an unhandled EPIPE during shutdown after a timeout.
      buffer=Buffer.alloc(0);
      const at=clock();
      if(at<started){resolve(result(binding,'clock-regression',at,readSent,replyObserved));return;}
      try{resolve(result(binding,reason,at,readSent,replyObserved,payload));}
      catch{resolve(result(binding,'source-unavailable',at,readSent,replyObserved));}
    }
    function send(value:unknown){
      if(completed)return;
      try{toServer.write(JSON.stringify(value)+'\n',(error)=>{if(error)finish('disconnected');});}
      catch{finish('disconnected');}
    }
    function onEnd(){finish('disconnected');}
    function onData(chunk:Buffer|string){
      if(completed)return;
      if(!Buffer.isBuffer(chunk)){finish('protocol-error');return;}
      total+=chunk.length;
      if(total>MAX_TOTAL){finish('protocol-error');return;}
      buffer=Buffer.concat([buffer,chunk]);
      let i:number;
      // Process the entire received chunk before returning a result. In case
      // of a concurrent quota/account update, require a new explicit read.
      let pending:unknown=null;
      while((i=buffer.indexOf(10))>=0){
        if(++frames>MAX_FRAMES||i===0||i>MAX_FRAME){finish('protocol-error');return;}
        const line=buffer.subarray(0,i);buffer=buffer.subarray(i+1);
        let msg:unknown;try{msg=decodeDeliveryJson(line,MAX_FRAME);}catch{finish('protocol-error');return;}
        if(!object(msg)||msg.jsonrpc!==undefined&&msg.jsonrpc!=='2.0'){finish('protocol-error');return;}
        if(typeof msg.method==='string'){
          if(Object.hasOwn(msg,'id')){finish('server-request');return;}
          if(Object.hasOwn(msg,'error')||Object.hasOwn(msg,'result')){finish('protocol-error');return;}
          if(readSent&&(msg.method==='account/rateLimits/updated'||msg.method==='account/updated'))invalidated=true;
          continue;
        }
        if(msg.id!==(phase==='initialize'?initId:readId)||Object.hasOwn(msg,'result')===Object.hasOwn(msg,'error')||pending!==null){finish('protocol-error');return;}
        if(Object.hasOwn(msg,'error')){finish('server-error');return;}
        if(!object(msg.result)){finish('protocol-error');return;}
        if(phase==='initialize'){
          // userAgent and platform are reported metadata, not trusted identity.
          if(typeof msg.result.userAgent!=='string'||msg.result.userAgent.length<1||msg.result.userAgent.length>1024){finish('protocol-error');return;}
          phase='read';send({method:'initialized',params:{}});if(completed)return;
          readSent=true;send({method:'account/rateLimits/read',id:readId,params:{excludeResetCreditDetails:true,supportsLunaReserve:false}});
          if(completed)return;
          continue;
        }
        if(!readSent){finish('protocol-error');return;}
        replyObserved=true;pending=msg.result;
      }
      if(buffer.length>MAX_FRAME){finish('protocol-error');return;}
      if(pending!==null){
        if(invalidated||buffer.length!==0){finish('refresh-required');return;}
        try{
          const projected=quota(binding,clock(),pending),state=projected.pools[0]?.state;
          if(state!=='fresh-complete'&&state!=='fresh-partial'&&!(state==='stale'&&projected.pools[0].windows.length>0)){finish('source-unavailable');return;}
          finish('observed',pending);
        }catch{finish('source-unavailable');}
      }
    }
    const timer=setTimeout(()=>finish('timeout'),DEADLINE);
    fromServer.on('data',onData);fromServer.on('end',onEnd);fromServer.on('close',onEnd);
    fromServer.on('error',onEnd);toServer.on('error',onEnd);
    send({method:'initialize',id:initId,params:{clientInfo:{name:'developer_intelligence_quota',title:'Developer Intelligence quota',version:'0.1.0'},capabilities:{experimentalApi:false}}});
  });
}

/** Local operator checks the native executable's bytes; SHA is a local pin,
 * not vendor attestation nor a boundary against a hostile same-UID process.
 * No PATH search, shell, scripts or arbitrary argument forwarding. */
export function verifyCodexBinary(path:string,digest:string):boolean {
  if(!isAbsolute(path)||!/^codex(?:[._-][A-Za-z0-9._-]+)?$/i.test(basename(path))||!/^[a-f0-9]{64}$/.test(digest))return false;
  let fd:number|undefined;
  try{
    if(realpathSync(path)!==path)return false;
    const before=lstatSync(path);if(!before.isFile()||before.isSymbolicLink()||before.size<4||before.size>MAX_BINARY_BYTES)return false;
    if(process.platform!=='win32'&&((before.mode&0o022)!==0||(before.mode&0o111)===0||typeof process.getuid==='function'&&before.uid!==process.getuid()&&before.uid!==0))return false;
    fd=openSync(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));
    const opened=fstatSync(fd);if(opened.dev!==before.dev||opened.ino!==before.ino||opened.size!==before.size||opened.mtimeMs!==before.mtimeMs)return false;
    const chunk=Buffer.alloc(1024*1024),hasher=createHash('sha256');let read=0;
    while(read<opened.size){const n=readSync(fd,chunk,0,Math.min(chunk.length,opened.size-read),read);if(n===0)return false;
      if(read===0){const magic=chunk.subarray(0,4).toString('hex');if(!['7f454c46','cffaedfe','feedfacf','cafebabe','bebafeca','cafebabf','bfbafeca'].includes(magic)&&!magic.startsWith('4d5a'))return false;}
      hasher.update(chunk.subarray(0,n));read+=n;
    }
    const after=statSync(path);return after.dev===opened.dev&&after.ino===opened.ino&&after.size===opened.size&&after.mtimeMs===opened.mtimeMs&&realpathSync(path)===path&&hasher.digest('hex')===digest;
  }catch{return false;}finally{if(fd!==undefined)closeSync(fd);}
}

// Only normal local configuration/OS discovery variables, never pass API
// keys, OAuth tokens, NODE_OPTIONS, dynamic-loader or proxy credentials.
export function codexQuotaEnvironment(env:NodeJS.ProcessEnv):NodeJS.ProcessEnv {
  const allowed=new Set(['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','CODEX_HOME','PATH','SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','LANG','LC_ALL']);
  return Object.fromEntries(Object.entries(env).filter(([k,v])=>allowed.has(k.toUpperCase())&&typeof v==='string'));
}
type OwnedChild={pid?:number;stdin:Writable;stdout:Readable;on(event:'error',listener:(error:Error)=>void):unknown;once(event:'spawn'|'close',listener:()=>void):unknown;kill(signal:NodeJS.Signals):boolean;unref():void};
type Launch=(path:string,args:string[],options:SpawnOptions)=>OwnedChild;
const launchDefault:Launch=(path,args,options)=>spawn(path,args,options) as unknown as OwnedChild;
async function waitClosed(done:Promise<true>){
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([done,new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),1000);})]);}
  finally{if(timer!==undefined)clearTimeout(timer);}
}

/** Operator-only one-shot local probe. Start the fixed stdio App Server in
 * an owned empty directory; never touch an existing server or session. */
export async function readCodexQuotaLocal(binding:Binding,path:string,digest:string,
  launch:Launch=launchDefault,verify=verifyCodexBinary,clock:()=>number=Date.now){
  if(!validBinding(binding))throw new Error('Invalid quota binding');
  const noStart=(reason:Reason)=>({...result(binding,reason,clock(),false,false),processStarted:false,appServerMayContactProvider:false,stopConfirmed:true,operatorRequired:true});
  try{if(!verify(path,digest))return noStart('binary-unverified');}catch{return noStart('binary-unverified');}
  let dir:string;
  try{dir=mkdtempSync(join(tmpdir(),'di-codex-quota-'));}catch{return noStart('start-failed');}
  let child:OwnedChild;
  try{child=launch(path,['app-server','--listen','stdio://'],{stdio:['pipe','pipe','ignore'],shell:false,windowsHide:true,cwd:dir,env:codexQuotaEnvironment(process.env)});}
  catch{rmSync(dir,{recursive:true,force:true});return noStart('start-failed');}
  let closed=false,spawned=false;
  const done=new Promise<true>(resolve=>child.once('close',()=>{closed=true;resolve(true);}));
  child.once('spawn',()=>{spawned=true;});
  child.on('error',()=>{child.stdout.destroy();});
  let out:Result;
  try{out=await readCodexQuotaStream(binding,child.stdout,child.stdin,clock);}catch{out=result(binding,'source-unavailable',clock(),false,false);}
  // EOF first; then signal only the directly owned ChildProcess if needed.
  // Never look up or kill any other PID; no unbounded retry.
  try{child.stdin.end();}catch{/* close still must be confirmed */}
  for(const signal of [null,'SIGTERM','SIGKILL'] as const){
    if(closed)break;
    if(signal!==null)try{child.kill(signal);}catch{/* unconfirmed */}
    await waitClosed(done);
  }
  if(!closed){child.stdin.destroy();child.stdout.destroy();child.unref();return {...result(binding,'stop-unconfirmed',clock(),out.readRequestSent,out.replyObserved),processStarted:spawned,appServerMayContactProvider:spawned,stopConfirmed:false,ownedPid:typeof child.pid==='number'&&Number.isSafeInteger(child.pid)&&child.pid>0?child.pid:null,operatorRequired:true};}
  try{rmSync(dir,{recursive:true,force:true});}catch{/* owned temporary cleanup may fail; no other path touched */}
  if(!spawned&&out.reason!=='observed')return noStart('start-failed');
  return {...out,processStarted:spawned,appServerMayContactProvider:spawned,stopConfirmed:true,operatorRequired:out.reason!=='observed'};
}

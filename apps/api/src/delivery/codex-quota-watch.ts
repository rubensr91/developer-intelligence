import { spawn,type SpawnOptions } from 'node:child_process';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable,Writable } from 'node:stream';
import { codexQuotaEnvironment,codexQuotaResult,verifyCodexBinary,type CodexQuotaBinding,type CodexQuotaResult } from './codex-quota-reader';
import { createCodexQuotaSession } from './codex-quota-session';
import { reserveCodexQuotaPoll,codexQuotaPollCurrent,finishCodexQuotaPoll,invalidateCodexQuotaCache,type GoPollLease } from './quota-cache';

type Child={stdin:Writable;stdout:Readable;on(event:'error',listener:(e:Error)=>void):unknown;once(event:'spawn'|'close',listener:()=>void):unknown;kill(signal:NodeJS.Signals):boolean;unref():void};
type Launch=(path:string,args:string[],options:SpawnOptions)=>Child;
const launchDefault:Launch=(path,args,options)=>spawn(path,args,options) as unknown as Child;
const summary={schemaVersion:1,mode:'local-codex-quota-watch',capacityVerified:false,executionAuthorized:false,automaticSwitch:false,modelCalls:0} as const;
type Event={schemaVersion:1;mode:'local-codex-quota-watch';state:'running'|'waiting'|'invalidated';requests:number;observations:number;nextPollAt:string|null;level:string;sourceStatus:string;executionAuthorized:false;modelCalls:0};
const wait=(ms:number,signal:AbortSignal)=>new Promise<void>(resolve=>{
  if(signal.aborted){resolve();return;}const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
  const timer=setTimeout(finish,ms);signal.addEventListener('abort',finish,{once:true});
});
async function waitClosed(done:Promise<true>){let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([done,new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),1000);})]);}finally{if(timer!==undefined)clearTimeout(timer);}}
type Options={launch?:Launch;verify?:typeof verifyCodexBinary;clock?:()=>number;sleep?:typeof wait;onEvent?:(event:Event)=>void;once?:boolean};

/** An explicit foreground operator session. With a cache all calls share a
 * durable, provider-specific local poll lease, including one-shot reads.
 * Once the connection is lost, never create a replacement automatically. */
export async function watchCodexQuota(cacheDir:string,binding:CodexQuotaBinding,path:string,digest:string,signal:AbortSignal,
  resumeAuth=false,options:Options={}){
  const clock=options.clock??Date.now,verify=options.verify??verifyCodexBinary,launch=options.launch??launchDefault,sleep=options.sleep??wait;
  const identity={provider:'openai-codex' as const,...binding},stopWaiting=new AbortController();
  const onAbort=()=>stopWaiting.abort();signal.addEventListener('abort',onAbort,{once:true});
  if(signal.aborted)stopWaiting.abort();
  let requests=0,observations=0,initialResume=resumeAuth,lastEvent='',lastRecorded:string|null=null,invalidated:boolean,sessionLost=false,stopping=false,cacheFailed=false;
  let owned:{child:Child;dir:string;done:Promise<true>;closed:()=>boolean;session:ReturnType<typeof createCodexQuotaSession>}|null=null;
  let currentLease:GoPollLease|null=null,lastCache:ReturnType<typeof finishCodexQuotaPoll>|null=null;
  let latest:CodexQuotaResult|null=null,state='stopped',stopConfirmed=true,processStarted=false;
  const event=(kind:Event['state'],nextPollAt:string|null,level:string,sourceStatus:string)=>{
    const fingerprint=JSON.stringify([kind,level,sourceStatus]);if(lastEvent===fingerprint)return;lastEvent=fingerprint;
    try{options.onEvent?.({schemaVersion:1,mode:'local-codex-quota-watch',state:kind,requests,observations,nextPollAt,level,sourceStatus,executionAuthorized:false,modelCalls:0});}catch{cacheFailed=true;stopWaiting.abort();}
  };
  function failed(reason:'binary-unverified'|'start-failed'){
    const r=codexQuotaResult(binding,reason,clock(),false,false);latest=r;
    if(currentLease)lastCache=finishCodexQuotaPoll(cacheDir,identity,currentLease,{...r,operatorRequired:true},clock());
    return reason;
  }
  function invalidate(){
    if(lastRecorded===null)return;
    const r=invalidateCodexQuotaCache(cacheDir,identity,lastRecorded,clock());lastRecorded=null;
    if(r.state==='unavailable'){cacheFailed=true;stopWaiting.abort();}
    event('invalidated',null,'unknown','refresh-required');
  }
  function change(reason:'quota-changed'|'account-changed'|'transport-lost'){
    if(stopping&&options.once)return;
    invalidated=true;invalidate();
    if(reason!=='quota-changed'){sessionLost=true;stopWaiting.abort();}
  }
  try{
    for(;;){
      if(signal.aborted||stopWaiting.signal.aborted){state=cacheFailed?'cache-unavailable':sessionLost?'operator-required':'stopped';break;}
      const reservation=reserveCodexQuotaPoll(cacheDir,identity,clock(),initialResume);
      if(reservation.state==='deferred'&&!options.once){
        const next=reservation.nextPollAt,delay=next===null?NaN:Date.parse(next)-clock();
        if(!Number.isFinite(delay)||delay<=0||delay>86_400_000){state='wait-unverified';break;}
        event('waiting',next,'unknown','cooldown');await sleep(delay,stopWaiting.signal);continue;
      }
      if(reservation.state!=='claimed'||!('lease' in reservation)){state=reservation.state;break;}
      initialResume=false;const lease=reservation.lease;currentLease=lease;
      if(signal.aborted){state='stopped';break;}
      if(!owned){
        let dir:string|undefined;
        try{
          if(!verify(path,digest)){state=failed('binary-unverified');break;}
          dir=mkdtempSync(join(tmpdir(),'di-codex-quota-watch-'));
          // Hashing or creating a directory may take longer than the lease.
          if(signal.aborted||!codexQuotaPollCurrent(cacheDir,identity,lease,clock())){rmSync(dir,{recursive:true,force:true});state='lease-unavailable';break;}
          const child=launch(path,['app-server','--listen','stdio://'],{stdio:['pipe','pipe','ignore'],shell:false,windowsHide:true,cwd:dir,env:codexQuotaEnvironment(process.env)});
          let closed=false;
          const session=createCodexQuotaSession(binding,child.stdout,child.stdin,change,clock,()=>!signal.aborted&&currentLease!==null&&codexQuotaPollCurrent(cacheDir,identity,currentLease,clock()));
          const done=new Promise<true>(resolve=>child.once('close',()=>{closed=true;session.close();resolve(true);}));
          child.once('spawn',()=>{processStarted=true;});child.on('error',()=>{session.close();});
          owned={child,dir,done,closed:()=>closed,session};
        }catch{if(dir&&!owned)try{rmSync(dir,{recursive:true,force:true});}catch{/* only own dir */}state=failed('start-failed');break;}
      }
      if(signal.aborted||!codexQuotaPollCurrent(cacheDir,identity,lease,clock())){state='lease-unavailable';break;}
      if(owned.session.closed){state='operator-required';break;}
      invalidated=false;
      const r=await owned.session.read();
      if(r.readRequestSent)requests++;
      latest=r;
      const recoverable=r.reason==='refresh-required'&&!sessionLost&&!owned.session.closed;
      const observed=r.reason==='observed'&&!invalidated&&!sessionLost;
      const projected=observed?r:codexQuotaResult(binding,r.reason==='observed'?'refresh-required':r.reason,clock(),r.readRequestSent,r.replyObserved);
      const cache=finishCodexQuotaPoll(cacheDir,identity,lease,{...projected,operatorRequired:!observed&&!recoverable},clock());lastCache=cache;currentLease=null;
      if(cache.state!=='recorded'){state='cache-unavailable';break;}
      if(cache.outcome==='conflict'||cache.outcome==='ignored-older'){state='cache-conflict';break;}
      if(observed){observations++;lastRecorded=projected.quota.pools[0]?.observedAt??null;}
      if(cache.operatorRequired||sessionLost||owned.session.closed){state='operator-required';break;}
      const p=projected.quota.pools[0];
      event('running',cache.nextPollAt,p?.reportedLevel??'unknown',p?.sourceStatus??'unknown');
      if(options.once){state=observed?'observed':'refresh-required';break;}
      if(signal.aborted){state='stopped';break;}
      const delay=cache.nextPollAt===null?NaN:Date.parse(cache.nextPollAt)-clock();
      if(!Number.isFinite(delay)||delay<=0||delay>86_400_000){state='wait-unverified';break;}
      await sleep(delay,stopWaiting.signal);
    }
  }catch{state='unavailable';}
  finally{
    signal.removeEventListener('abort',onAbort);
    if(owned){
      stopping=true;
      if(!options.once||state!=='observed')invalidate();
      owned.session.close();
      try{owned.child.stdin.end();}catch{/* confirm close below */}
      for(const sig of [null,'SIGTERM','SIGKILL'] as const){
        if(owned.closed())break;
        if(sig!==null)try{owned.child.kill(sig);}catch{/* unconfirmed */}
        await waitClosed(owned.done);
      }
      stopConfirmed=owned.closed();
      if(stopConfirmed)try{rmSync(owned.dir,{recursive:true,force:true});}catch{/* only own dir */}
      else {owned.child.stdin.destroy();owned.child.stdout.destroy();owned.child.unref();state='stop-unconfirmed';invalidate();}
      if(!stopConfirmed)latest=null;
    }
  }
  if(cacheFailed&&state!=='stop-unconfirmed')state='cache-unavailable';
  const published=state==='observed'?latest:codexQuotaResult(binding,latest&&latest.reason!=='observed'?latest.reason:'source-unavailable',clock(),latest?.readRequestSent??false,latest?.replyObserved??false);
  if(options.once)return {...(published??codexQuotaResult(binding,'source-unavailable',clock(),false,false)),state,processStarted,stopConfirmed,appServerMayContactProvider:processStarted,cache:lastCache??{state},operatorRequired:!['observed','stopped','deferred','busy'].includes(state)};
  return {...summary,state,requests,observations,processStarted,stopConfirmed,appServerMayContactProvider:processStarted,
    operatorRequired:state!=='observed'&&state!=='stopped'&&state!=='deferred'};
}

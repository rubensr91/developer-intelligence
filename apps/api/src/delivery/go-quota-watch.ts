import { createGoQuotaObserver,type GoQuotaTransport } from './go-quota-reader';
import { finishGoQuotaPoll,goQuotaPollCurrent,reserveGoQuotaPoll } from './quota-cache';

type Binding={accountId:string;poolId:string};
const summary={schemaVersion:1,mode:'local-go-quota-watch',capacityVerified:false,executionAuthorized:false,modelCalls:0,automaticSwitch:false};
const wait=(ms:number,signal:AbortSignal)=>new Promise<void>(resolve=>{
  if(signal.aborted){resolve();return;}
  const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
  const timer=setTimeout(finish,ms);signal.addEventListener('abort',finish,{once:true});
});
/** The only scheduled action is a local quota GET. Each request must win a
 * durable per-pool claim and immediately recheck it. No model invocation. */
export function createCoordinatedGoReader(cacheDir:string,binding:Binding,readCredential:()=>string,
  transport?:GoQuotaTransport,clock:()=>number=Date.now){
  const identity={provider:'opencode-go' as const,...binding},observer=createGoQuotaObserver(binding,readCredential,transport,clock);
  return {async once(resumeAuth=false,signal?:AbortSignal){
    if(signal?.aborted)return {state:'stopped',networkAttempted:false,...summary};
    const reservation=reserveGoQuotaPoll(cacheDir,identity,clock(),resumeAuth);
    if(reservation.state!=='claimed'||!('lease' in reservation))return {...summary,...reservation,networkAttempted:false};
    if(signal?.aborted)return {...summary,state:'stopped',networkAttempted:false};
    if(!goQuotaPollCurrent(cacheDir,identity,reservation.lease,clock()))return {...summary,state:'lease-unavailable',networkAttempted:false};
    const result=await observer.observe();const cache=finishGoQuotaPoll(cacheDir,identity,reservation.lease,result,clock());
    // Discard the result if the transaction wasn't confirmed. An old/foreign
    // lease cannot be reported as a successful current view.
    if(cache.state!=='recorded')return {...summary,state:'cache-unavailable',networkAttempted:result.networkAttempted};
    return {...result,state:'observed',cache,nextPollAt:cache.nextPollAt,operatorRequired:cache.operatorRequired};
  }};
}
/** Local foreground watcher; signal only cancels waiting, the currently owned
 * bounded GET is allowed to settle. If another observer holds the pool, exit,
 * rather than create competing loops. Reauthorization is only an explicit
 * initial operator action for an auth block, never for a provider wait. */
type WatchEvent={schemaVersion:1;mode:'local-go-quota-watch';state:'running'|'waiting';requests:number;observations:number;nextPollAt:string|null;level:string;sourceStatus:string;executionAuthorized:false;modelCalls:0};
export async function watchGoQuota(cacheDir:string,binding:Binding,readCredential:()=>string,signal:AbortSignal,
  resumeAuth=false,options:{transport?:GoQuotaTransport;clock?:()=>number;sleep?:typeof wait;onEvent?:(event:WatchEvent)=>void}={}){
  const clock=options.clock??Date.now,sleep=options.sleep??wait;
  const reader=createCoordinatedGoReader(cacheDir,binding,readCredential,options.transport,clock);let requests=0,observations=0,initialResume=resumeAuth,lastEvent='';
  function event(state:WatchEvent['state'],nextPollAt:string|null,level:string,sourceStatus:string){
    const fingerprint=JSON.stringify([state,level,sourceStatus]);if(lastEvent===fingerprint)return;
    lastEvent=fingerprint;options.onEvent?.({schemaVersion:1,mode:'local-go-quota-watch',state,requests,observations,nextPollAt,level,sourceStatus,executionAuthorized:false,modelCalls:0});
  }
  for(;;){
    if(signal.aborted)return {...summary,state:'stopped',requests,observations};
    const r=await reader.once(initialResume,signal);
    if(r.networkAttempted)requests++;
    const nextIso='nextPollAt' in r&&typeof r.nextPollAt==='string'?r.nextPollAt:null;
    if(r.state==='observed'){
      observations++;initialResume=false;
      if('operatorRequired' in r&&r.operatorRequired)return {...summary,state:'operator-required',requests,observations};
      const p='quota' in r?r.quota.pools[0]:undefined;event('running',nextIso,p?.reportedLevel??'unknown',p?.sourceStatus??'unknown');
    }else if(r.state==='deferred'){event('waiting',nextIso,'unknown','cooldown');}
    else return {...summary,state:r.state,requests,observations};
    if(signal.aborted)return {...summary,state:'stopped',requests,observations};
    const next=nextIso===null?NaN:Date.parse(nextIso),delay=next-clock();
    if(!Number.isFinite(delay)||delay<=0||delay>86_400_000)return {...summary,state:'wait-unverified',requests,observations};
    await sleep(delay,signal);
  }
}

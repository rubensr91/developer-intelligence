import { request } from 'node:https';
import { decodeDeliveryJson } from './snapshots';
import { previewQuotaObservation } from './quota-observation';

// One documented read endpoint only: neither configurable URL nor redirect,
// no model/credit/management endpoint, no automatic credential discovery.
const HOST='opencode.ai';
const PATH='/inference/go/v1/usage';
const MAX_BYTES=16_384;
const TIMEOUT_MS=5_000;
const INTERVAL_MS=60_000;
const MAX_BACKOFF_MS=30*60_000;
const MAX_RETRY_SECONDS=86_400;
type Binding={accountId:string;poolId:string};
type SourceStatus='ok'|'unauthorized'|'forbidden'|'throttled'|'unavailable';
type Reply={httpStatus:number|null;retryAfter:string|null;body:Buffer|null};
export type GoQuotaTransport=(credential:string)=>Promise<Reply>;
const absent:Reply={httpStatus:null,retryAfter:null,body:null};
const keyValid=(key:string)=>typeof key==='string'&&/^[A-Za-z0-9._~+/-]{1,2048}={0,2}$/.test(key);

/** A bounded native HTTPS GET. Tests can supply the request constructor;
 * operator CLI always uses Node's transport, never an arbitrary URL. */
export function createGoQuotaTransport(send:typeof request=request):GoQuotaTransport {
  return (key)=>new Promise(resolve=>{
    if(!keyValid(key)){resolve(absent);return;}
    let completed=false;
    const finish=(value:Reply)=>{if(!completed){completed=true;clearTimeout(timer);resolve(value);}};
    let req:ReturnType<typeof request>|undefined;
    const timer=setTimeout(()=>{finish(absent);req?.destroy();},TIMEOUT_MS);
    try {
      req=send({hostname:HOST,port:443,path:PATH,method:'GET',rejectUnauthorized:true,agent:false,
        headers:{Authorization:`Bearer ${key}`,Accept:'application/json','Accept-Encoding':'identity','User-Agent':'Developer-Intelligence/quota-reader'}},res=>{
        res.on('error',()=>finish(absent));res.on('aborted',()=>finish(absent));
        if(completed){res.destroy();return;}
        const status=res.statusCode??null;
        if(status!==200){
          const retry=res.headers['retry-after'];
          finish({httpStatus:status,retryAfter:typeof retry==='string'&&retry.length<=128?retry:null,body:null});
          res.destroy();return;
        }
        const contentType=res.headers['content-type'],encoding=res.headers['content-encoding'],length=res.headers['content-length'];
        if(typeof contentType!=='string'||!/^application\/json(?:\s*;|$)/i.test(contentType)||
          encoding!==undefined&&encoding!=='identity'||length!==undefined&&(!/^\d+$/.test(length)||Number(length)>MAX_BYTES)){
          finish({httpStatus:200,retryAfter:null,body:null});res.destroy();return;
        }
        const chunks:Buffer[]=[];let total=0;
        res.on('data',(chunk:Buffer)=>{
          if(completed)return;
          total+=chunk.length;
          if(total>MAX_BYTES){finish({httpStatus:200,retryAfter:null,body:null});res.destroy();return;}
          chunks.push(chunk);
        });
        res.on('end',()=>finish({httpStatus:200,retryAfter:null,body:Buffer.concat(chunks,total)}));
        res.on('close',()=>{if(!res.complete)finish(absent);});
      });
      req.on('error',()=>finish(absent));req.end();
    } catch {finish(absent);req?.destroy();}
  });
}

// No early retry if provider's delay exceeds our supported bound. Malformed
// or missing Retry-After falls back to backoff; oversized delay needs operator.
function retryDelay(value:string|null,now:number):number|'operator'|null {
  if(value===null)return null;
  let secs:number;
  if(/^\d+$/.test(value))secs=Number(value);
  else if(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)){
    const date=Date.parse(value);if(!Number.isFinite(date))return null;
    secs=Math.max(0,Math.ceil((date-now)/1000));
  }else return null;
  return !Number.isSafeInteger(secs)||secs>MAX_RETRY_SECONDS?'operator':secs;
}

/** In-memory single-pool observer. Consumers share this instance rather than
 * polling once per model/session. No automatic timer, credential persistence,
 * cross-process locking or dispatch authority. Every actual request requires
 * the caller to have explicitly supplied this local credential source. */
export function createGoQuotaObserver(binding:Binding,readCredential:()=>string,
  transport:GoQuotaTransport=createGoQuotaTransport(),clock:()=>number=Date.now){
  if(!/^ACCOUNT-[A-Z0-9][A-Z0-9_-]{0,62}$/.test(binding.accountId)||!/^POOL-[A-Z0-9][A-Z0-9_-]{0,62}$/.test(binding.poolId))throw new Error('Invalid quota binding');
  const identity={provider:'opencode-go' as const,accountId:binding.accountId,poolId:binding.poolId};
  let busy=false,next=0,failures=0,operatorRequired=false;
  let observation:{provider:'opencode-go';accountId:string;poolId:string;observedAt:string;status:SourceStatus;retryAfterSeconds:number|null;payload:unknown}|null=null;
  let httpStatus:number|null=null,accepted=false;
  const checked=(time:number)=>previewQuotaObservation({schemaVersion:1,observations:observation?[observation]:[]},time);
  function result(time:number,action:'requested'|'cached'|'busy'|'operator-required'|'credential-unavailable'){
    return {schemaVersion:1,mode:'local-go-quota-observer',action,httpStatus,lastResponseCredentialAccepted:accepted,networkAttempted:action==='requested',
      poolIdentityVerified:false,operatorRequired,nextPollAt:operatorRequired||next===0?null:new Date(next).toISOString(),
      quota:checked(time),readOnly:true,executionAuthorized:false,automaticSwitch:false,modelCalls:0,persistent:false} as const;
  }
  return {async observe(){
    const started=clock();
    if(busy)return result(started,'busy');
    if(operatorRequired)return result(started,'operator-required');
    if(started<next)return result(started,'cached');
    busy=true;
    try {
      let key:string;
      try{key=readCredential();if(!keyValid(key))throw new Error();}
      catch{operatorRequired=true;accepted=false;observation=null;httpStatus=null;return result(clock(),'credential-unavailable');}
      let response:Reply;
      try{response=await transport(key);}catch{response=absent;}
      const finished=clock();
      // Do not turn a clock regression into a fresh snapshot.
      if(finished<started){operatorRequired=true;observation=null;accepted=false;httpStatus=null;return result(finished,'operator-required');}
      httpStatus=response.httpStatus;accepted=false;
      let status:SourceStatus='unavailable',payload:unknown=null,delay:number|'operator'|null=null;
      if(httpStatus===200&&response.body!==null&&response.body.length<=MAX_BYTES){
        try {
          const value=decodeDeliveryJson(response.body,MAX_BYTES),observedAt=new Date(finished).toISOString();
          const candidate=previewQuotaObservation({schemaVersion:1,observations:[{...identity,observedAt,status:'ok',retryAfterSeconds:null,payload:value}]},finished);
          const state=candidate.pools[0]?.state;
          // A valid but reset-crossed meter is stale, never available.
          if(state==='fresh-complete'||state==='stale'&&candidate.pools[0].windows.length===3){status='ok';payload=value;accepted=true;}
        }catch{/* malformed input stays unknown; never surface raw response */}
      } else if(httpStatus===401){status='unauthorized';operatorRequired=true;}
      else if(httpStatus===403){status='forbidden';operatorRequired=true;}
      else if(httpStatus===429){status='throttled';delay=retryDelay(response.retryAfter,finished);if(delay==='operator')operatorRequired=true;}
      failures=status==='ok'?0:Math.min(failures+1,6);
      const backoff=status==='ok'?INTERVAL_MS:Math.min(MAX_BACKOFF_MS,INTERVAL_MS*2**(failures-1));
      next=finished+Math.max(backoff,typeof delay==='number'?delay*1000:0);
      observation={...identity,observedAt:new Date(finished).toISOString(),status,retryAfterSeconds:typeof delay==='number'?delay:null,payload};
      return result(finished,'requested');
    }finally{busy=false;}
  }};
}

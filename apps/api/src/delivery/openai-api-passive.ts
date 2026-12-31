import { z } from 'zod';
import { previewOpenAiApiRateLimits } from './quota-observation';

// A consumer opts in only when it already owns an HTTP response. Do not
// install transport hooks here: OpenCode may force HTTP when hooks exist.
const bindingSchema=z.strictObject({provider:z.literal('openai-api'),
  accountId:z.string().regex(/^ACCOUNT-[A-Z0-9][A-Z0-9_-]{0,62}$/),
  poolId:z.string().regex(/^POOL-[A-Z0-9][A-Z0-9_-]{0,62}$/)});
const names=['x-ratelimit-limit-requests','x-ratelimit-remaining-requests','x-ratelimit-reset-requests',
  'x-ratelimit-limit-tokens','x-ratelimit-remaining-tokens','x-ratelimit-reset-tokens',
  'x-ratelimit-limit-project-tokens','x-ratelimit-remaining-project-tokens','x-ratelimit-reset-project-tokens',
  'x-should-retry','retry-after-ms','retry-after'] as const;
type Name=typeof names[number];
type Binding=z.infer<typeof bindingSchema>;
type Observation=Binding&{schemaVersion:1;observedAt:string;httpStatus:number;failure:'unknown'|null;headers:Partial<Record<Name,string>>};
type Evidence={at:number;kind:'response';observation:Observation}|{at:number;kind:'unavailable'|'conflict'};
type ResponseMetadata=Pick<Response,'status'|'headers'>;
const flags={executionAuthorized:false,retryAuthorized:false,automaticRetry:false,capacityVerified:false,providerAuthenticated:false,
  transportChanged:false,networkUsed:false,modelCalls:0,actualUsageTokens:null,costUsd:null,subscriptionAllowance:null} as const;
const validTime=(t:number)=>Number.isSafeInteger(t)&&t>=0&&t<=8_640_000_000_000_000-86_400_000;

// Keep only numeric/duration/date/boolean grammar; a malformed value is a
// marker, NOT the original string or absence (optional project limits matter).
function safeValue(name:Name,value:unknown):string|undefined {
  if(value===null)return undefined;
  if(typeof value!=='string'||value.length>80||value.length===0)return 'invalid';
  if(name==='x-should-retry')return value==='true'||value==='false'?value:'invalid';
  if(name.startsWith('x-ratelimit-reset-'))return /^(?:(\d{1,6})d)?(?:(\d{1,6})h)?(?:(\d{1,6})m)?(?:(\d{1,6}(?:\.\d{1,3})?)s)?(?:(\d{1,6})ms)?$/.test(value)?value:'invalid';
  if(/^(?:0|[1-9]\d{0,14})$/.test(value))return value;
  if(name==='retry-after'){
    const t=Date.parse(value);if(Number.isFinite(t)&&new Date(t).toUTCString()===value)return value;
  }
  return 'invalid';
}
function readResponse(binding:Binding,response:ResponseMetadata,at:number):Observation {
  const status=response.status;
  if(!Number.isInteger(status)||status<200||status>599)throw Error('Response status unavailable');
  const headerReader=response.headers;const headers:Observation['headers']={};
  for(const name of names){const value=safeValue(name,headerReader.get(name));if(value!==undefined)headers[name]=value;}
  // Without a body/category source, all errors (especially 429) remain
  // unknown. A response header is not a billing or retry decision.
  return {...binding,schemaVersion:1,observedAt:new Date(at).toISOString(),httpStatus:status,failure:status<300?null:'unknown',headers};
}

/** Latest-only bounded observer for ONE operator-declared pool. No polling,
 * retained Response, listener, global SDK changes, credentials or body access.
 * The owning consumer must invalidate on disconnect/account/transport change
 * and make a new observer for a different binding. No verified identity. */
export function createOpenAiApiPassiveObserver(binding:unknown){
  const b=bindingSchema.parse(binding);let current:Evidence|null=null;let clockInvalid=false;
  const update=(next:Evidence)=>{
    if(current&&next.at<current.at){clockInvalid=true;return 'clock-regression' as const;}
    if(current&&next.at===current.at){
      if(current.kind==='conflict'||JSON.stringify(current)!==JSON.stringify(next)){
        current={at:next.at,kind:'conflict'};return 'conflict' as const;
      }
      return 'unchanged' as const;
    }
    current=next;clockInvalid=false;return next.kind==='response'?'recorded' as const:'unavailable' as const;
  };
  function capture(response:ResponseMetadata,now=Date.now()){
    if(!validTime(now)){clockInvalid=true;return {...flags,state:'clock-unavailable' as const};}
    if(current&&now<current.at){clockInvalid=true;return {...flags,state:'clock-regression' as const};}
    let evidence:Evidence;
    try{const observation=readResponse(b,response,now);previewOpenAiApiRateLimits(observation,now);evidence={at:now,kind:'response',observation};}
    catch{evidence={at:now,kind:'unavailable'};}
    return {...flags,state:update(evidence)};
  }
  function invalidate(now=Date.now()){
    if(!validTime(now)){clockInvalid=true;return {...flags,state:'clock-unavailable' as const};}
    return {...flags,state:update({at:now,kind:'unavailable'})};
  }
  function snapshot(now=Date.now()){
    const base={...flags,schemaVersion:1 as const,mode:'read-only-api-passive-observer' as const,source:'caller-owned-http-response' as const};
    const empty=(state:'not-observed'|'unavailable'|'conflict'|'clock-unavailable'|'stale')=>({...base,state,report:null});
    if(!validTime(now)||clockInvalid||current&&now<current.at)return empty('clock-unavailable');
    if(!current)return empty('not-observed');
    if(current.kind!=='response')return empty(current.kind);
    if(now-current.at>120_000)return empty('stale');
    const report=previewOpenAiApiRateLimits(current.observation,now);
    return {...base,state:report.state,report};
  }
  return {capture,invalidate,snapshot};
}

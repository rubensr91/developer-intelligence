import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DELIVERY_MAX_BYTES } from './contracts';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

// Documentation-only decoding. No credential reader, provider call, billing
// estimate or inference. Caller supplies an opaque local account/pool binding.
const provider=z.enum(['opencode-go','openai-codex']);
const account=z.string().regex(/^ACCOUNT-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const pool=z.string().regex(/^POOL-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const iso=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v);
const percent=z.number().int().min(0).max(100);
const sourceStatus=z.enum(['ok','unauthorized','forbidden','throttled','unavailable']);
const row=z.strictObject({provider,accountId:account,poolId:pool,observedAt:iso,status:sourceStatus,
  retryAfterSeconds:z.number().int().min(0).max(86400).nullable(),payload:z.unknown()})
  .refine(v=>(v.status==='ok'?v.payload!==null&&v.payload!==undefined:v.payload===null)&&
    (v.retryAfterSeconds===null||v.status==='throttled'));
const inputSchema=z.strictObject({schemaVersion:z.literal(1),observations:z.array(row).max(32)});
type Row=z.infer<typeof row>;
const goMeter=z.strictObject({status:z.enum(['ok','rate-limited']),percent,resetsAt:iso});
const goPayload=z.strictObject({usage:z.strictObject({rolling:goMeter,weekly:goMeter,monthly:goMeter})});
// Only documented numeric limit fields are projected. Labels, credit details,
// reset-credit IDs, plan metadata and other fields are deliberately ignored.
const bucketId=z.string().regex(/^[A-Za-z0-9._-]{1,80}$/);
const codexWindow=z.object({usedPercent:percent,windowDurationMins:z.number().int().min(1).max(525600).nullable(),
  resetsAt:z.number().int().min(0).max(8_640_000_000_000).nullable()});
const bucket=z.object({limitId:bucketId,primary:codexWindow.nullable(),secondary:codexWindow.nullable(),
  rateLimitReachedType:z.string().min(1).max(256).nullable().optional(),spendControlReached:z.boolean().nullable().optional()});
const legacyBucket=bucket.extend({limitId:bucketId.nullable()});
const codexPayload=z.object({rateLimits:legacyBucket.optional(),rateLimitsByLimitId:z.record(bucketId,bucket).nullable().optional(),
  ordinaryUsageAllowed:z.boolean().nullable().optional()})
  .refine(v=>v.rateLimits!==undefined||v.rateLimitsByLimitId!=null);
type WindowKind='rolling'|'weekly'|'monthly'|'primary'|'secondary';
type Window={bucketDigest:string;kind:WindowKind;usedPercent:number;durationMins:number|null;resetsAt:string|null;serverLimited:boolean|null};
type Decoded={windows:Window[];complete:boolean;serverLimited:boolean;payloadValid:boolean;ordinaryUsageAllowed:boolean|null;providerBlocked:boolean|null};
const unknown=():Decoded=>({windows:[],complete:false,serverLimited:false,payloadValid:false,ordinaryUsageAllowed:null,providerBlocked:null});
const digest=(r:Row,id:string)=>createHash('sha256').update(JSON.stringify([r.provider,r.accountId,r.poolId,id])).digest('hex');
function decode(r:Row):Decoded {
  if(r.status!=='ok')return unknown();
  if(r.provider==='opencode-go'){
    const parsed=goPayload.safeParse(r.payload);if(!parsed.success)return unknown();
    const {usage}=parsed.data;const windows=(['rolling','weekly','monthly'] as const).map(kind=>({bucketDigest:digest(r,'go-allowance'),kind,
      usedPercent:usage[kind].percent,durationMins:kind==='rolling'?300:kind==='weekly'?10080:null,resetsAt:usage[kind].resetsAt,
      serverLimited:usage[kind].status==='rate-limited'}));
    return {windows,complete:true,serverLimited:windows.some(w=>w.serverLimited),payloadValid:true,ordinaryUsageAllowed:null,providerBlocked:null};
  }
  const parsed=codexPayload.safeParse(r.payload);if(!parsed.success)return unknown();
  const map=parsed.data.rateLimitsByLimitId??undefined,legacy=parsed.data.rateLimits;
  const buckets:ReadonlyArray<readonly [string,z.infer<typeof legacyBucket>]> = map!==undefined?Object.entries(map):legacy?.limitId?[[legacy.limitId,legacy] as const]:[];
  if(buckets.length>16||buckets.some(([id,b])=>id!==b.limitId))return unknown();
  // The multi-bucket view supersedes legacy. An absent legacy bucket in a
  // supplied map means incomplete coverage, not permission to append it.
  let complete=map!==undefined&&buckets.length>0&&(!legacy||legacy.limitId!==null&&Object.hasOwn(map,legacy.limitId));
  const ordinaryUsageAllowed=parsed.data.ordinaryUsageAllowed??null;
  let serverLimited=false,providerBlocked:boolean|null=ordinaryUsageAllowed===false?true:null;const windows:Window[]=[];
  for(const [id,b] of [...buckets].sort(([a],[b])=>a.localeCompare(b))){
    const limited=b.rateLimitReachedType===undefined?null:b.rateLimitReachedType==='rate_limit_reached';
    if(limited===true)serverLimited=true;
    if(b.spendControlReached===true||b.rateLimitReachedType!=null&&b.rateLimitReachedType!=='rate_limit_reached')providerBlocked=true;
    if(!b.primary&&!b.secondary)complete=false;
    for(const kind of ['primary','secondary'] as const){
      const w=b[kind];if(!w)continue;
      if(w.resetsAt===null||w.windowDurationMins===null)complete=false;
      windows.push({bucketDigest:digest(r,id),kind,usedPercent:w.usedPercent,durationMins:w.windowDurationMins,
        resetsAt:w.resetsAt===null?null:new Date(w.resetsAt*1000).toISOString(),serverLimited:limited});
    }
  }
  if(providerBlocked!==true&&ordinaryUsageAllowed===true&&buckets.length>0&&buckets.every(([,b])=>b.spendControlReached===false&&b.rateLimitReachedType===null))providerBlocked=false;
  return {windows,complete,serverLimited,payloadValid:true,ordinaryUsageAllowed,providerBlocked};
}
const invalid=()=>new Error('Invalid quota observation input');
type Level='normal'|'warning'|'checkpoint'|'exhausted'|'unknown';
function level(w:Window):Level {return w.serverLimited===true||w.usedPercent>=100?'exhausted':w.usedPercent>=90?'checkpoint':w.usedPercent>=70?'warning':'normal';}
const advisoryRanks={normal:0,warning:1,checkpoint:2,exhausted:3,unknown:-1};
const compare=(a:Level,b:Level)=>advisoryRanks[a]>=advisoryRanks[b]?a:b;
const TTL=120_000;

/** A bounded caller-reported projection. For identical pool aliases choose the
 * newest complete OR failed observation, never add consumption. No actual
 * provider identity or budget authorization can be inferred from aliases. */
export function previewQuotaObservation(input:unknown,now=Date.now()) {
  if(!Number.isSafeInteger(now)||now<0||now>8_640_000_000_000_000)throw invalid();
  const raw=canonicalDeliveryJson(input);if(Buffer.byteLength(raw)>DELIVERY_MAX_BYTES)throw invalid();
  const data=inputSchema.parse(decodeDeliveryJson(Buffer.from(raw,'utf8')));
  type Entry={r:Row;decoded:Decoded;comparison:string;conflict:boolean;count:number};
  const groups=new Map<string,Entry>();
  for(const r of data.observations){
    const key=JSON.stringify([r.provider,r.accountId,r.poolId]);const d=decode(r);
    // Compare normalized fields only. Provider labels/credit metadata are not
    // part of identity, never persisted, and cannot produce fake differences.
    const comparison=canonicalDeliveryJson({status:r.status,retryAfterSeconds:r.retryAfterSeconds,...d});
    const prior=groups.get(key),count=(prior?.count??0)+1;
    if(!prior||r.observedAt>prior.r.observedAt)groups.set(key,{r,decoded:d,comparison,conflict:false,count});
    else if(r.observedAt===prior.r.observedAt){prior.conflict||=prior.comparison!==comparison;prior.count=count;}
    else prior.count=count;
  }
  const pools=[...groups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([,entry])=>{
    const {r,decoded:d,conflict,count}=entry,age=now-Date.parse(r.observedAt);
    const ageFresh=age>=0&&age<=TTL;
    const resetCrossed=d.windows.some(w=>w.resetsAt!==null&&Date.parse(w.resetsAt)<=now);
    const fresh=ageFresh&&!resetCrossed;
    const state=conflict?'conflict':!fresh?'stale':!d.payloadValid?'unavailable':d.complete?'fresh-complete':'fresh-partial';
    const windows=conflict?[]:d.windows.map(w=>({...w,reportedLevel:state==='fresh-complete'||state==='fresh-partial'?level(w):'unknown' as Level}));
    const known=windows.reduce<Level>((max,w)=>compare(max,w.reportedLevel),'unknown');
    const reportedLevel:Level=(!conflict&&fresh&&d.serverLimited)?'exhausted':known;
    const retryAt=r.retryAfterSeconds===null||conflict?null:new Date(Math.min(8_640_000_000_000_000,Date.parse(r.observedAt)+r.retryAfterSeconds*1000)).toISOString();
    const advice=state==='conflict'?'refresh-required':r.status==='unauthorized'?'authentication-required':r.status==='forbidden'?'access-unavailable':
      r.status==='throttled'&&retryAt!==null&&Date.parse(retryAt)>now?'wait-before-recheck':
      state==='stale'||state==='unavailable'?'refresh-required':d.providerBlocked?'provider-blocked':reportedLevel==='exhausted'?'wait-for-confirmed-reset':
      state==='fresh-partial'||reportedLevel==='unknown'?'insufficient-evidence':reportedLevel==='checkpoint'?'checkpoint-before-new-work':
      reportedLevel==='warning'?'watch':r.provider==='openai-codex'&&d.ordinaryUsageAllowed!==true?'insufficient-evidence':'observe';
    return {provider:r.provider,accountId:r.accountId,poolId:r.poolId,observedAt:r.observedAt,sourceStatus:conflict?'unknown':r.status,state,
      replacedObservations:count-1,windows,reportedLevel,advice,retryAt,ordinaryUsageAllowed:conflict||!fresh?null:d.ordinaryUsageAllowed,
      providerBlocked:conflict||!fresh||!d.payloadValid?null:d.providerBlocked,remainingTokens:null,costUsd:null,capacityVerified:false,executionAuthorized:false};
  });
  return {schemaVersion:1,mode:'read-only-provider-quota-preview',checkedAt:new Date(now).toISOString(),freshnessMs:TTL,trust:'caller-declared-unverified',
    pools,observationsReceived:data.observations.length,providerAuthenticated:false,quotaVerified:false,networkUsed:false,modelCalls:0,automaticSwitch:false,
    executionAuthorized:false} as const;
}

// A.9: OpenAI API rate-limit header evidence is deliberately distinct from
// subscription allowance. Accept only the documented header subset supplied
// by an operator/adapter from an already performed response, never raw headers.
const apiHeader=z.string().min(1).max(80).optional();
const apiHeaders=z.strictObject({
  'x-ratelimit-limit-requests':apiHeader,'x-ratelimit-remaining-requests':apiHeader,'x-ratelimit-reset-requests':apiHeader,
  'x-ratelimit-limit-tokens':apiHeader,'x-ratelimit-remaining-tokens':apiHeader,'x-ratelimit-reset-tokens':apiHeader,
  'x-ratelimit-limit-project-tokens':apiHeader,'x-ratelimit-remaining-project-tokens':apiHeader,'x-ratelimit-reset-project-tokens':apiHeader,
  'x-should-retry':apiHeader,'retry-after-ms':apiHeader,'retry-after':apiHeader,
});
const apiObservation=z.strictObject({schemaVersion:z.literal(1),provider:z.literal('openai-api'),accountId:account,poolId:pool,
  observedAt:iso,httpStatus:z.number().int().min(200).max(599),
  failure:z.enum(['temporary-rate-limit','temporary-overload','billing-or-quota','unknown']).nullable(),headers:apiHeaders})
  .refine(v=>(v.httpStatus<300?v.failure===null:true)&&
    (v.failure!=='temporary-rate-limit'||v.httpStatus===429)&&
    (v.failure!=='temporary-overload'||v.httpStatus===503));
type ApiHeaders=z.infer<typeof apiHeaders>;
const MAX_DELAY_MS=86_400_000;
const maxDate=8_640_000_000_000_000;
const decimalInteger=(v:string|undefined):number|null=>{
  if(v===undefined||!/^(?:0|[1-9]\d{0,14})$/.test(v))return null;
  const n=Number(v);return Number.isSafeInteger(n)?n:null;
};
function apiResetDuration(v:string|undefined):number|null {
  if(v===undefined||v.length>48)return null;
  // Bounded duration grammar, e.g. 1s, 6m0s, 250ms. No arbitrary Date.parse
  // on a reset duration; unsupported or out-of-range values are unknown.
  const m=/^(?:(\d{1,6})d)?(?:(\d{1,6})h)?(?:(\d{1,6})m)?(?:(\d{1,6}(?:\.\d{1,3})?)s)?(?:(\d{1,6})ms)?$/.exec(v);
  if(!m||m.slice(1).every(x=>x===undefined))return null;
  const [d,h,min,s,ms]=m.slice(1).map(x=>Number(x??0));
  const result=d*86400000+h*3600000+min*60000+Math.round(s*1000)+ms;
  return Number.isSafeInteger(result)&&result<=MAX_DELAY_MS?result:null;
}
function after(observed:number,delay:number|null):string|null{
  return delay!==null&&delay>=0&&delay<=MAX_DELAY_MS&&observed<=maxDate-delay?new Date(observed+delay).toISOString():null;
}
function apiRetryDelay(h:ApiHeaders,observed:number):number|null{
  const millis=decimalInteger(h['retry-after-ms']);if(millis!==null&&millis<=MAX_DELAY_MS)return millis;
  const value=h['retry-after'];if(value===undefined)return null;
  const seconds=decimalInteger(value);if(seconds!==null)return seconds<=MAX_DELAY_MS/1000?seconds*1000:null;
  // HTTP-date is accepted only in its canonical IMF-fixdate spelling.
  const date=Date.parse(value);if(!Number.isFinite(date)||new Date(date).toUTCString()!==value)return null;
  const delay=Math.max(0,date-observed);return delay<=MAX_DELAY_MS?delay:null;
}
const apiLevel=(used:number):Level=>used>=100?'exhausted':used>=90?'checkpoint':used>=70?'warning':'normal';

/** Pure caller-reported projection for the API, not an allowance/billing
 * reading and not retry advice or capacity authorization. In particular
 * x-ratelimit-reset-* describes a limit reset; it is NEVER used for retry.
 */
export function previewOpenAiApiRateLimits(input:unknown,now=Date.now()){
  if(!Number.isSafeInteger(now)||now<0||now>maxDate)throw invalid();
  let validated:z.infer<typeof apiObservation>;
  try {
    const raw=canonicalDeliveryJson(input);if(Buffer.byteLength(raw)>4096)throw invalid();
    const parsed=apiObservation.safeParse(decodeDeliveryJson(Buffer.from(raw,'utf8')));if(!parsed.success)throw invalid();
    validated=parsed.data;
  }catch{throw invalid();}
  const r=validated;
  const observed=Date.parse(r.observedAt),fresh=observed<=now&&now-observed<=TTL;
  const header=r.headers;
  const dims=['requests','tokens','project-tokens'] as const;
  const windows=dims.map(kind=>{
    const limitKey=`x-ratelimit-limit-${kind}` as const, remainingKey=`x-ratelimit-remaining-${kind}` as const, resetKey=`x-ratelimit-reset-${kind}` as const;
    const present=[header[limitKey],header[remainingKey],header[resetKey]].some(v=>v!==undefined);
    let limit=decimalInteger(header[limitKey]),remaining=decimalInteger(header[remainingKey]);
    if(limit===null||limit<=0||remaining===null||remaining>limit){limit=null;remaining=null;}
    const resetAt=after(observed,apiResetDuration(header[resetKey]));
    const state=!present?'not-reported':!fresh||resetAt!==null&&Date.parse(resetAt)<=now?'stale':
      limit===null?'unavailable':resetAt===null?'partial':'fresh';
    // A precise reported remaining counter is not actual task consumption.
    const usedPercent=limit!==null&&remaining!==null&&(state==='fresh'||state==='partial')?
      Number((BigInt(limit-remaining)*100n+BigInt(limit)-1n)/BigInt(limit)):null;
    return {kind,unit:kind==='requests'?'requests':'tokens',state,limit:state==='stale'?null:limit,remaining:state==='stale'?null:remaining,resetAt,usedPercent,
      reportedLevel:usedPercent===null?'unknown' as Level:apiLevel(usedPercent)};
  });
  const observedLevel=windows.reduce<Level>((max,w)=>compare(max,w.reportedLevel),'unknown');
  const reportedLevel=r.httpStatus>=300&&observedLevel==='normal'?'unknown':observedLevel;
  const complete=windows[0].state==='fresh'&&windows[1].state==='fresh'&&['fresh','not-reported'].includes(windows[2].state);
  const successful=r.httpStatus<300;
  const retryDirective=header['x-should-retry']==='false'?'stop':header['x-should-retry']==='true'?'may-retry':'unknown';
  const explicitTemporary=r.failure==='temporary-rate-limit'||r.failure==='temporary-overload';
  // A 429 may instead be billing/quota. A positive directive never overrides
  // replay safety, cancellation, attempts, or a deadline; this function never
  // schedules a retry or declares it permitted.
  const retryNotBefore=fresh&&explicitTemporary&&retryDirective!=='stop'?after(observed,apiRetryDelay(header,observed)):null;
  const advice=retryDirective==='stop'?'stop-retry':!fresh?'refresh-required':
    successful?(complete?'observe-reported-rate-limits':'insufficient-evidence'):
    r.failure==='billing-or-quota'?'operator-check-billing-quota':
    explicitTemporary?(retryNotBefore!==null&&Date.parse(retryNotBefore)>now?'reported-delay-active':'operator-review-retry-policy'):'operator-check-required';
  return {schemaVersion:1,mode:'read-only-api-rate-limit-preview',provider:r.provider,accountId:r.accountId,poolId:r.poolId,
    observedAt:r.observedAt,checkedAt:new Date(now).toISOString(),state:!fresh?'stale':complete?'fresh-complete':windows.some(w=>w.state==='fresh'||w.state==='partial')?'fresh-partial':'unavailable',
    httpStatus:r.httpStatus,source:'caller-reported-response-headers',windows,reportedLevel,retryDirective,retryNotBefore,advice,
    providerAuthenticated:false,quotaVerified:false,capacityVerified:false,executionAuthorized:false,retryAuthorized:false,automaticRetry:false,
    actualUsageTokens:null,subscriptionAllowance:null,costUsd:null,networkUsed:false,modelCalls:0} as const;
}

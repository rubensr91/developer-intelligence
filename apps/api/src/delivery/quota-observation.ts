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

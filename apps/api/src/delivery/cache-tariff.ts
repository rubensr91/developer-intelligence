import { z } from 'zod';
import { metricsView, type UsageSnapshotRefV1, type MetricsPresenceV1 } from './metrics';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';

const digest=z.string().regex(/^[0-9a-f]{64}$/);
const label=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}$/);
const model=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:#-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._:#-]{0,63})?$/);
const utc=z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v=>Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);
const rate=z.string().regex(/^(0|[1-9][0-9]{0,15})$/).refine(v=>BigInt(v)<=BigInt(Number.MAX_SAFE_INTEGER));
const identity={provider:label,model,api:label,tier:label,currency:z.literal('USD')};
// Flat, mutually exclusive input classes, output includes reasoning once.
// Different caching TTL, long-context pricing, storage charges or other
// nonlinear/mixed tariffs cannot be represented by this phase-A contract.
const semantics=z.literal('flat-disjoint-input-output-includes-reasoning-v1');
const sourceRef=z.string().max(512).refine(v=>{
  try{const u=new URL(v);return u.protocol==='https:'&&u.username===''&&u.password===''&&u.search===''&&u.hash===''&&u.href===v;}
  catch{return false;}
});
const tariffSchema=z.strictObject({
  schemaVersion:z.literal(1),version:label,...identity,semantics,
  effectiveFrom:utc,effectiveUntil:utc,observedAt:utc,
  sourceRef,sourceDigest:digest,
  ratesMicroUsdPerMillion:z.strictObject({uncachedInput:rate,cacheRead:rate,cacheWrite:rate,outputIncludingReasoning:rate}),
}).refine(t=>t.effectiveFrom<t.effectiveUntil);
const catalogSchema=z.array(tariffSchema).min(1).max(64);
const bindingSchema=z.strictObject({
  schemaVersion:z.literal(1),sourceKey:digest,streamId:label,snapshotDigest:digest,...identity,
  semantics,coverage:z.literal('partial-observed-slice'),
  // Explicit evidence supplied by caller: all selected model rows have
  // this provider/API/tier and tariff-compatible token semantics.
  compatibility:z.literal('all-selected-rows-declared-compatible'),evidenceDigest:digest,
  evaluatedAt:utc,
});
export type CacheTariffV1=z.infer<typeof tariffSchema>;
export type CacheTariffBindingV1=z.infer<typeof bindingSchema>;
type Reason='invalid-evidence'|'not-current'|'scope-mismatch'|'model-not-observed'|'unknown-interval'|'no-compatible-tariff'
  |'ambiguous-tariff'|'tariff-not-observed-yet'|'incomplete-observations'|'overflow';
export interface CacheTariffEstimateV1 {
  schemaVersion:1;
  status:'estimated'|'unknown';
  reason:Reason|null;
  coverage:'partial-observed-slice'|'none';
  observations:number|null;
  tariffDigest:string|null;
  tariffVersion:string|null;
  bindingDigest:string|null;
  estimate:{
    currency:'USD';
    /** Exact decimal dollars, at most twelve fractional digits. */
    observedSliceUsd:string;
    uncachedHypothesisUsd:string;
    baselineMinusEstimateUsd:string;
  }|null;
  provenance:'caller-declared-unverified';
  actualChargeUsd:null;
  allowanceConsumptionUsd:null;
  causalSavingsUsd:null;
  authority:'estimate-only';
  executionAuthorized:false;
}
const unknown=(reason:Reason):CacheTariffEstimateV1=>({
  schemaVersion:1,status:'unknown',reason,coverage:'none',observations:null,tariffDigest:null,tariffVersion:null,
  bindingDigest:null,estimate:null,provenance:'caller-declared-unverified',actualChargeUsd:null,allowanceConsumptionUsd:null,
  causalSavingsUsd:null,authority:'estimate-only',executionAuthorized:false,
});
const sameIdentity=(a:CacheTariffBindingV1,b:CacheTariffV1)=>
  a.provider===b.provider&&a.model===b.model&&a.api===b.api&&a.tier===b.tier&&a.currency===b.currency&&a.semantics===b.semantics;
const MAX_NUMERATOR=BigInt(Number.MAX_SAFE_INTEGER)*1_000_000n;
// Rates in microUSD per million and integer tokens imply numerator / 10^12 USD.
function dollars(n:bigint):string{
  const positive=n<0n?-n:n;
  const divisor=1_000_000_000_000n;
  const fraction=(positive%divisor).toString().padStart(12,'0').replace(/0+$/,'');
  return (n<0n?'-':'')+(positive/divisor).toString()+(fraction?'.'+fraction:'');
}

/**
 * Estimate only a single immutable model/stream slice with caller-declared
 * tariff evidence; this is not metering, provider validation or permission.
 * The metrics pipeline does not record API/tier per observation: the binding
 * is a required external compatibility statement, never inferred from model
 * names. Consumers must review it and its digest.
 */
export function estimateCacheTariff(
  history:readonly unknown[],bindingInput:unknown,catalogInput:unknown,
  presence:readonly unknown[]=[],conflictingSourceKeys:readonly string[]=[],
):CacheTariffEstimateV1{
  try {
    const binding=bindingSchema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(bindingInput))));
    const catalog=catalogSchema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(catalogInput))));
    const view=metricsView(history,presence,conflictingSourceKeys);
    const row=view.rows.find(r=>r.source.key===binding.sourceKey);
    const stream=row?.streams.find(s=>s.stream.id===binding.streamId);
    if(!row||!stream||stream.state!=='current'||!stream.linkedCurrent||row.latestAsOf>binding.evaluatedAt)return unknown('not-current');
    // metricsView validated the entire snapshot/presence history, including
    // canonical data and digest linkage before these typed selections.
    const snapshot=(history as readonly UsageSnapshotRefV1[]).find(s=>s.source.key===binding.sourceKey&&s.revision===row.latestRevision);
    const batches=(presence as readonly MetricsPresenceV1[]).filter(p=>p.instanceId===row.source.instanceId&&
      p.adapter.id===row.source.adapter.id&&p.adapter.version===row.source.adapter.version);
    const corroborated=batches.some(p=>p.asOf>=row.latestAsOf&&p.asOf<=binding.evaluatedAt&&p.sourceKeys.includes(binding.sourceKey));
    if(!corroborated||batches.some(p=>p.asOf>binding.evaluatedAt))return unknown('not-current');
    if(!snapshot||snapshot.snapshotDigest!==binding.snapshotDigest)return unknown('scope-mismatch');
    const usage=stream.stream.byModel.find(m=>m.model===binding.model)?.usage;
    if(!usage)return unknown('model-not-observed');
    if(!row.startedAt||!row.finishedAt||row.startedAt>row.finishedAt||row.finishedAt>row.latestAsOf)return unknown('unknown-interval');

    const candidates=catalog.filter(t=>sameIdentity(binding,t)).sort((a,b)=>a.effectiveFrom.localeCompare(b.effectiveFrom));
    if(new Set(candidates.map(t=>t.version)).size!==candidates.length||
      candidates.some((t,i)=>i>0&&candidates[i-1].effectiveUntil>t.effectiveFrom))return unknown('ambiguous-tariff');
    // Start inclusive, end exclusive. A task crossing a price change is not
    // priced by guessing which requests happened under which rate.
    const tariff=candidates.find(t=>t.effectiveFrom<=row.startedAt!&&t.effectiveUntil>row.finishedAt!);
    if(!tariff)return unknown('no-compatible-tariff');
    if(tariff.observedAt>binding.evaluatedAt)return unknown('tariff-not-observed-yet');

    const fields=['uncachedInput','cacheRead','cacheWrite','outputIncludingReasoning'] as const;
    const complete=fields.every(f=>{
      const m=usage.tokens[f];
      return m.observedValue!==null&&Number.isSafeInteger(m.observedValue)&&m.knownObservations===usage.observations&&m.missingObservations===0;
    });
    if(!complete||usage.observations===0)return unknown('incomplete-observations');
    const values=fields.map(f=>BigInt(usage.tokens[f].observedValue!));
    const prices=fields.map(f=>BigInt(tariff.ratesMicroUsdPerMillion[f]));
    const [uncached,read,write,output]=values;
    const actual=values.reduce((sum,v,i)=>sum+v*prices[i],0n);
    const baseline=(uncached+read+write)*prices[0]+output*prices[3];
    if(actual>MAX_NUMERATOR||baseline>MAX_NUMERATOR)return unknown('overflow');
    return {...unknown('invalid-evidence'),status:'estimated',reason:null,coverage:'partial-observed-slice',
      observations:usage.observations,tariffDigest:deliveryDigest('evidence',{cacheTariff:tariff}),
      tariffVersion:tariff.version,bindingDigest:deliveryDigest('evidence',{cacheTariffBinding:binding}),
      estimate:{currency:'USD',observedSliceUsd:dollars(actual),uncachedHypothesisUsd:dollars(baseline),
        baselineMinusEstimateUsd:dollars(baseline-actual)}};
  }catch{return unknown('invalid-evidence');}
}

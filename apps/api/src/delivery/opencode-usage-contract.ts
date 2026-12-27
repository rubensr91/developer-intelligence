import { z } from 'zod';

/** Audited upstream source revision, not proof that any installed binary uses it. */
export const openCodeUsageSource={version:'2.6.6',commit:'bd15a6c20e7fc1af357e209f5627f184e644c40c',endpoint:'/api/session/:sessionID'} as const;
export const OPEN_CODE_USAGE_FIXTURE_MAX_BYTES=16*1024;
const utc=z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v=>Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);
const digest=z.string().regex(/^[0-9a-f]{64}$/);
const model=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const count=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const source=z.strictObject({version:z.string().min(1).max(24),commit:z.string().regex(/^[a-f0-9]{40}$/),endpoint:z.string().min(1).max(64)});
const envelope=z.strictObject({schemaVersion:z.literal(1),mode:z.literal('synthetic-fixture'),source,checkedAt:utc,
  selection:z.strictObject({sessionDigest:digest,expectedModel:model.optional()}),
  reads:z.array(z.strictObject({readAt:utc,sessionUpdatedAt:utc,sessionDigest:digest,selectedModel:model.nullable(),
    tokens:z.strictObject({input:count,output:count,reasoning:count,cache:z.strictObject({read:count,write:count})})
  })).min(1).max(8)
});
type Reason='invalid-fixture'|'unsupported-source'|'session-mismatch'|'selected-model-mismatch'|'future-read'|'stale-read'|
  'replayed-or-reordered-read'|'unsafe-counter-total'|'missing-coverage-and-billed-semantics';
type Counters={reportedInput:number;visibleOutput:number;reportedReasoning:number;reportedCacheRead:number;reportedCacheWrite:number};

/**
 * Offline negative contract. Inputs are explicitly synthetic, sanitized metadata,
 * not session API responses or credentials. The exact upstream Session.Info
 * counter layout is known, but its context-sized/clamped cumulative values
 * cannot establish #80/#174 normalized provider usage or a correlated model.
 * Never accumulate reads or return billing, normalized usage, or a cache ratio.
 */
export function reviewOpenCodeUsageFixture(candidate:unknown) {
  const result=(reason:Reason,reportedCounters:Counters|null=null,duplicateSummaries:number|null=null)=>({
    schemaVersion:1,mode:'synthetic-fixture-review',status:'abstained',reason,
    sourceReviewed:openCodeUsageSource,sourceContract:'session-summary-context-sized-reported-only',
    fixtureOnly:true,runtimeVerified:false,sourceUsageFreshness:'not-observed',coverage:'unknown',
    modelCorrelation:'not-observed',actorCorrelation:'not-observed',streamCorrelation:'not-observed',
    snapshotSemantics:'cumulative-replacement-only',duplicateSummaries,reportedCounters,
    zeroMeansReportedZeroOnly:true,normalizedUsage:null,normalizedTotalTokens:null,cacheRatio:null,
    providerBilling:null,estimatedSavingsUsd:null,billingCertified:false,readOnly:true,executionAuthorized:false
  } as const);
  const parsed=envelope.safeParse(candidate);
  if(!parsed.success)return result('invalid-fixture');
  const {source,checkedAt,selection,reads}=parsed.data;
  if(source.version!==openCodeUsageSource.version||source.commit!==openCodeUsageSource.commit||source.endpoint!==openCodeUsageSource.endpoint)
    return result('unsupported-source');
  let previousRead='',previousUpdated='',duplicates=0;
  const seen=new Set<string>();
  for(const sample of reads){
    if(sample.sessionDigest!==selection.sessionDigest)return result('session-mismatch');
    if(selection.expectedModel!==undefined&&sample.selectedModel!==selection.expectedModel)return result('selected-model-mismatch');
    if(sample.readAt>checkedAt||sample.sessionUpdatedAt>sample.readAt)return result('future-read');
    if(previousRead&&sample.readAt<=previousRead||previousUpdated&&sample.sessionUpdatedAt<previousUpdated)
      return result('replayed-or-reordered-read');
    previousRead=sample.readAt;previousUpdated=sample.sessionUpdatedAt;
    const {input,output,reasoning,cache}=sample.tokens;
    if([input,output,reasoning,cache.read,cache.write].reduce((n,v)=>n+BigInt(v),0n)>BigInt(Number.MAX_SAFE_INTEGER))
      return result('unsafe-counter-total');
    // Equal cumulative summaries at later reads are normal and are never
    // separate usage events. No proof of event identity or replay detection
    // beyond the fixture's own metadata is claimed.
    const fingerprint=JSON.stringify([sample.selectedModel,input,output,reasoning,cache.read,cache.write]);
    if(seen.has(fingerprint))duplicates++;else seen.add(fingerprint);
  }
  const last=reads.at(-1)!;
  if(Date.parse(checkedAt)-Date.parse(last.readAt)>120_000)return result('stale-read');
  const {input,output,reasoning,cache}=last.tokens;
  return result('missing-coverage-and-billed-semantics',{reportedInput:input,visibleOutput:output,reportedReasoning:reasoning,
    reportedCacheRead:cache.read,reportedCacheWrite:cache.write},duplicates);
}

/** A description of a future separately approved isolated probe, not a runner. */
export function openCodeUsageProbePlan(){
  return {
    schemaVersion:1,status:'not-authorized',sourceReviewed:openCodeUsageSource,
    fixtureOnly:true,readOnly:true,executionAuthorized:false,networkAuthorized:false,providerCallsAuthorized:false,
    prerequisites:[
      'Verify exact local binary/release identity with explicit operator authorization in an isolated synthetic workspace.',
      'Use only a synthetic stub and sanitized numeric metadata, never a live provider, user session, credentials or prompt/message export.',
      'Demonstrate original per-request optional usage fields separately from context-sized recorded counters and missing-to-zero conversion.',
      'Require non-overlapping input read/write/fresh fields, inclusive output and reasoning subset, known coverage and stable request identity.',
      'Correlate exact session/actor/attempt/model/stream with request revision, reject replays, mixed providers, stale/missing and unsafe sums.'
    ],
    prohibited:['provider/model invocation','real session/message/log export','credential or config discovery','automatic capture or execution'],
    outcome:'Until independent metadata-only evidence establishes complete normalized semantics, keep ratio, billing and actor/model attribution unknown.'
  } as const;
}

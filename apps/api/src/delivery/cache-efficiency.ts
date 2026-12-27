import { z } from 'zod';
import type { UsageV1 } from '../metrics/contract';
import { metricsView } from './metrics';

const selectionSchema=z.strictObject({
  sourceKey:z.string().regex(/^[0-9a-f]{64}$/),
  streamId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}$/),
  model:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:#-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._:#-]{0,63})?$/).optional(),
});
type Reason='source-not-observed'|'stream-not-observed'|'conflict'|'stale'|'unlinked'|'model-not-observed'|'input-incomplete'|'no-observed-input';
type Advice='verify-observation-coverage'|'review-stable-prefix'|'review-cache-write-pricing';
export interface CacheEfficiencyV1 {
  schemaVersion:1;
  status:'observed'|'unknown';
  reason:Reason|null;
  selection:{sourceKey:string;streamId:string;model:string|null};
  /** Latest coherent observation timestamp, not proof of a running agent. */
  asOf:string|null;
  coverage:'partial'|'none';
  observations:number|null;
  tokenBreakdown:Pick<UsageV1['tokens'],'uncachedInput'|'cacheRead'|'cacheWrite'|'outputIncludingReasoning'|'reasoningIncludedInOutput'>|null;
  /** Input-token-weighted cache-read share, not request-level cache hit rate.
   * Exact decimal token counts; basisPoints intentionally rounded down. */
  ratio:{cacheReadTokens:string;inputTokens:string;basisPoints:number}|null;
  /** No versioned tariff or counterfactual cost evidence in this contract. */
  estimatedSavingsUsd:null;
  advice:Advice[];
  authority:'observed-only';
  executionAuthorized:false;
}

/**
 * Read-only projection of the #80 reconciled metrics view. Select one source
 * and one stream (or one named model inside that stream) explicitly.
 * Do not promote unknown attribution, merge revisions or sum streams.
 */
export function cacheEfficiency(
  history:readonly unknown[],
  selectionInput:unknown,
  presence:readonly unknown[]=[],
  conflictingSourceKeys:readonly string[]=[],
):CacheEfficiencyV1 {
  const selected=selectionSchema.parse(selectionInput);
  const selection={sourceKey:selected.sourceKey,streamId:selected.streamId,model:selected.model??null};
  const empty:CacheEfficiencyV1={
    schemaVersion:1,status:'unknown',reason:'source-not-observed',selection,asOf:null,
    coverage:'none',observations:null,tokenBreakdown:null,ratio:null,estimatedSavingsUsd:null,
    advice:['verify-observation-coverage'],authority:'observed-only',executionAuthorized:false,
  };
  const view=metricsView(history,presence,conflictingSourceKeys);
  const row=view.rows.find(r=>r.source.key===selected.sourceKey);
  if(!row)return empty;
  if(row.conflicted)return {...empty,reason:'conflict'};
  if(row.missingTask)return {...empty,reason:'stale'};
  const stream=row.streams.find(s=>s.stream.id===selected.streamId);
  if(!stream)return {...empty,reason:'stream-not-observed'};
  if(stream.state!=='current')return {...empty,reason:'stale'};
  if(!stream.linkedCurrent)return {...empty,reason:'unlinked'};
  const usage=selected.model===undefined?stream.stream:stream.stream.byModel.find(m=>m.model===selected.model)?.usage;
  if(!usage)return {...empty,reason:'model-not-observed'};

  const {uncachedInput,cacheRead,cacheWrite,outputIncludingReasoning,reasoningIncludedInOutput}=usage.tokens;
  const observed:CacheEfficiencyV1={...empty,asOf:stream.asOf,coverage:'partial',
    observations:usage.observations,
    tokenBreakdown:{uncachedInput,cacheRead,cacheWrite,outputIncludingReasoning,reasoningIncludedInOutput},
    reason:'input-incomplete',
  };
  // The upstream contract validates counts, numeric observations and hash
  // chain. Require all three input metrics to cover every observed row. A
  // known subtotal with unknown contributors is not an exact denominator.
  const inputs=[uncachedInput,cacheRead,cacheWrite];
  if(usage.observations===0||inputs.some(m=>m.observedValue===null||m.missingObservations!==0||
      m.knownObservations!==usage.observations||!Number.isSafeInteger(m.observedValue)))return observed;
  const [uncached,read,write]=inputs.map(m=>BigInt(m.observedValue!));
  const denominator=uncached+read+write;
  if(denominator===0n)return {...observed,reason:'no-observed-input'};
  const advice:Advice[]=[];
  if(uncached>0n)advice.push('review-stable-prefix');
  if(write>0n)advice.push('review-cache-write-pricing');
  // Integer arithmetic preserves the exact combined denominator even where
  // addition as IEEE-754 would exceed Number.MAX_SAFE_INTEGER.
  return {...observed,status:'observed',reason:null,ratio:{
    cacheReadTokens:read.toString(),inputTokens:denominator.toString(),
    basisPoints:Number(read*10000n/denominator),
  },advice};
}

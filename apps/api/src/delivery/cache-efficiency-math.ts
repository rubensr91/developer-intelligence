// Shared, browser-safe exact arithmetic on an already validated normalized observation.
// This never proves source/actor identity, freshness or whole-task coverage.
import type { UsageV1 } from '../metrics/contract';
export type CacheTokens=Pick<UsageV1['tokens'],'uncachedInput'|'cacheRead'|'cacheWrite'|'outputIncludingReasoning'|'reasoningIncludedInOutput'>;
export type CacheUsage={observations:number;tokens:CacheTokens};
export type CacheAdvice='verify-observation-coverage'|'review-stable-prefix'|'review-cache-write-pricing';
export type CacheRatio={cacheReadTokens:string;inputTokens:string;basisPoints:number};
export function cacheReadShare(usage:CacheUsage):{status:'observed'|'unknown';reason:'input-incomplete'|'no-observed-input'|null;ratio:CacheRatio|null;advice:CacheAdvice[]} {
  const {uncachedInput,cacheRead,cacheWrite}=usage.tokens;
  // The upstream contract validates counts, numeric observations and hash
  // chain. Require all three input metrics to cover every observed row. A
  // known subtotal with unknown contributors is not an exact denominator.
  const inputs=[uncachedInput,cacheRead,cacheWrite];
  if(usage.observations===0||inputs.some(m=>m.observedValue===null||m.missingObservations!==0||
      m.knownObservations!==usage.observations||!Number.isSafeInteger(m.observedValue)||m.observedValue<0))return {status:'unknown',reason:'input-incomplete',ratio:null,advice:['verify-observation-coverage']};
  const [uncached,read,write]=inputs.map(m=>BigInt(m.observedValue!));
  const denominator=uncached+read+write;
  if(denominator===0n)return {status:'unknown',reason:'no-observed-input',ratio:null,advice:['verify-observation-coverage']};
  const advice:CacheAdvice[]=[];
  if(uncached>0n)advice.push('review-stable-prefix');
  if(write>0n)advice.push('review-cache-write-pricing');
  // Integer arithmetic preserves the exact combined denominator even where
  // addition as IEEE-754 would exceed Number.MAX_SAFE_INTEGER.
  return {status:'observed',reason:null,ratio:{
    cacheReadTokens:read.toString(),inputTokens:denominator.toString(),
    basisPoints:Number(read*10000n/denominator),
  },advice};
}

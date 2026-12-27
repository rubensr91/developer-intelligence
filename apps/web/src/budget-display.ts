import type { BudgetDimension } from '../../api/src/delivery/budget-thresholds';

/** Presentation only: keep the original integer microUSD limit for comparison
 * and storage. BigInt quotient/remainder gives an exact terminating decimal,
 * with the same decimal separator as the observed USD subtotals. */
export function formatBudgetLimit(limit:number,dimension:BudgetDimension):string{
  if(!Number.isSafeInteger(limit)||limit<1)return 'Límite desconocido';
  if(dimension==='totalTokens')return limit+' tokens';
  const micro=BigInt(limit),whole=micro/1_000_000n;
  const fraction=(micro%1_000_000n).toString().padStart(6,'0').replace(/0+$/,'');
  return whole.toString()+(fraction?'.'+fraction:'')+' USD';
}

/** Only an opaque SHA-256 reference is shortened; never use this display
 * string for selection, identity, persistence, deduplication or correlation. */
export function compactTaskDigest(value:string):string{
  return /^[a-f0-9]{64}$/.test(value)?value.slice(0,12)+'…'+value.slice(-8):value;
}

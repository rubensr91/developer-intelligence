// Dependency-free advisory threshold arithmetic shared by API and browser.
export type BudgetDimension = 'totalTokens'|'estimatedCost'|'listPrice'|'balanceCharge'|'allowanceConsumption';
export type ThresholdBudget = {dimension:BudgetDimension;limit:number};
export type ThresholdMetric = {knownSubtotal:number|string|null;observedValue:number|string|null};
// #80 preserves monetary observations as decimal strings, including JS
// scientific notation. Compare that reported representation exactly to the
// integer microUSD budget (not a rounded floating-point percentage). This
// does not increase the precision of the original approximate observation.
function atThreshold(value:number|string, budget:ThresholdBudget, threshold:number):boolean {
  if(budget.dimension==='totalTokens'){
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw new Error('Invalid budget metric');
    return BigInt(value)*100n>=BigInt(budget.limit)*BigInt(threshold);
  }
  if(typeof value!=='string')throw new Error('Invalid budget metric');
  const parts=/^([0-9]+)(?:\.([0-9]+))?(?:e([+-]?[0-9]+))?$/.exec(value);
  if(!parts)throw new Error('Invalid budget metric');
  const fraction=parts[2]??'',exponent=Number(parts[3]??0)-fraction.length;
  if(!Number.isInteger(exponent)||Math.abs(exponent)>400)throw new Error('Invalid budget metric');
  let numerator=BigInt(parts[1]+fraction),denominator=1n;
  if(exponent>=0)numerator*=10n**BigInt(exponent);else denominator=10n**BigInt(-exponent);
  return numerator*100n*1_000_000n>=denominator*BigInt(budget.limit)*BigInt(threshold);
}

export function classifyBudget(metric:ThresholdMetric,budget:ThresholdBudget) {
  if(!Number.isSafeInteger(budget.limit)||budget.limit<1)throw new Error('Invalid budget limit');
  const value=metric.knownSubtotal;
  if(value===null)return {status:'unknown',reason:'no-value'} as const;
  if(atThreshold(value,budget,100))return {status:'observed-at-or-over',reason:'observed-threshold'} as const;
  if(atThreshold(value,budget,90))return {status:'observed-critical',reason:'observed-threshold'} as const;
  if(atThreshold(value,budget,70))return {status:'observed-warning',reason:'observed-threshold'} as const;
  if(metric.observedValue===null)return {status:'unknown',reason:'partial-below'} as const;
  return {status:'observed-below',reason:'observed-threshold'} as const;
}

import { z } from 'zod';
import { metricsView, type MetricBindingV1 } from './metrics';

const safe = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const identifier = (prefix: string) => z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v=>Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);
const taskScope = z.strictObject({scope:z.literal('task'),projectId:identifier('PROJECT'),taskId:identifier('TASK')});
const runScope = taskScope.omit({scope:true}).extend({runId:identifier('RUN'),attempt:safe,
  phase:z.enum(['implement','validate','audit','review','cleanup'])});
const scope = z.discriminatedUnion('scope',[
  taskScope,runScope.extend({scope:z.literal('attempt')}),
  runScope.extend({scope:z.literal('actor'),actorId:identifier('ACTOR'),roleId:identifier('ROLE')}),
]);
const dimension = z.enum(['totalTokens','estimatedCost','listPrice','balanceCharge','allowanceConsumption']);
const budgetSchema = z.strictObject({schemaVersion:z.literal(1),sourceKey:digest,scope,
  streamId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}$/),dimension,
  limit:safe,freshForMs:safe.max(24*60*60*1000)});
export type BudgetObservationConfigV1 = z.infer<typeof budgetSchema>;
export type BudgetObservationInputV1 = {
  schemaVersion:1; budget:BudgetObservationConfigV1|null; checkedAt:string;
  history:unknown[]; presence:unknown[]; conflictingSourceKeys:string[];
};
const inputSchema = z.strictObject({schemaVersion:z.literal(1),budget:budgetSchema.nullable(),checkedAt:utc,
  history:z.array(z.unknown()).max(4096),presence:z.array(z.unknown()).max(1024),conflictingSourceKeys:z.array(digest).max(4096)});
type Status = 'not-configured'|'unknown'|'observed-below'|'observed-warning'|'observed-critical'|'observed-at-or-over';
type Reason = 'not-configured'|'source-missing'|'scope-mismatch'|'stream-missing'|'stale'|'conflict'|'future-observation'|'no-value'|'partial-below'|'observed-threshold';
type Measure = number|string;
type Metric = {knownSubtotal:Measure|null;observedValue:Measure|null;knownObservations:number;missingObservations:number};
const unknownMetric:Metric = {knownSubtotal:null,observedValue:null,knownObservations:0,missingObservations:0};

function matches(b:MetricBindingV1|{scope:'unlinked';sourceKey:string}, selected:BudgetObservationConfigV1['scope']):boolean {
  if(b.scope==='unlinked'||b.scope!==selected.scope||b.taskId!==selected.taskId||b.projectId!==selected.projectId)return false;
  if(b.scope==='task'&&selected.scope==='task')return true;
  if(b.scope==='task'||selected.scope==='task'||b.runId!==selected.runId||b.attempt!==selected.attempt||b.phase!==selected.phase)return false;
  if(b.scope==='actor'&&selected.scope==='actor')return b.actorId===selected.actorId&&b.roleId===selected.roleId;
  return b.scope==='attempt'&&selected.scope==='attempt';
}

// #80 preserves monetary observations as decimal strings, including JS
// scientific notation. Compare that reported representation exactly to the
// integer microUSD budget (not a rounded floating-point percentage). This
// does not increase the precision of the original approximate observation.
function atThreshold(value:Measure, budget:BudgetObservationConfigV1, threshold:number):boolean {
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

/** Read-only, advisory observation. Reuse #80's validated/reconciled history:
 * never add snapshots, models, overlapping scopes or streams. No data leaves
 * this function; no execution verdict, billing, or remaining balance. */
export function observeBudget(input:unknown) {
  const parsed=inputSchema.safeParse(input);
  if(!parsed.success)throw new Error('Invalid budget observation input');
  const {budget,checkedAt,history,presence,conflictingSourceKeys}=parsed.data;
  const result=(status:Status,reason:Reason,metric:Metric=unknownMetric,observedAt:string|null=null)=>({
    schemaVersion:1,readOnly:true,executionAuthorized:false,ledgerEnforced:false,billingCertified:false,
    checkedAt,status,reason,scope:budget?.scope.scope??null,streamId:budget?.streamId??null,
    dimension:budget?.dimension??null,limit:budget?.limit??null,
    limitUnit:budget?(budget.dimension==='totalTokens'?'tokens':'microUSD'):null,
    valueUnit:budget?(budget.dimension==='totalTokens'?'tokens':'USD-decimal'):null,
    observedAt,coverage:metric.knownSubtotal===null?'unknown':'partial',
    metric:{...metric},remaining:null,
  } as const);
  if(budget===null)return result('not-configured','not-configured');

  const view=metricsView(history,presence,conflictingSourceKeys);
  const row=view.rows.find(r=>r.source.key===budget.sourceKey);
  if(!row)return result('unknown','source-missing');
  if(!matches(row.binding,budget.scope))return result('unknown','scope-mismatch');
  if(row.conflicted)return result('unknown','conflict');
  if(row.missingTask)return result('unknown','stale',unknownMetric,row.latestAsOf);
  const selected=row.streams.find(s=>s.stream.id===budget.streamId);
  if(!selected)return result('unknown','stream-missing');
  if(selected.state==='conflict')return result('unknown','conflict');
  const age=Date.parse(checkedAt)-Date.parse(selected.asOf);
  if(age<0)return result('unknown','future-observation',unknownMetric,selected.asOf);
  if(selected.state!=='current'||!selected.linkedCurrent||age>budget.freshForMs)
    return result('unknown','stale',unknownMetric,selected.asOf);
  const metric:Metric=budget.dimension==='totalTokens'?selected.stream.tokens.totalExcludingDoubleCount:selected.stream.money[budget.dimension];
  if(metric.knownSubtotal===null)return result('unknown','no-value',metric,selected.asOf);
  const v=metric.knownSubtotal;
  if(atThreshold(v,budget,100))return result('observed-at-or-over','observed-threshold',metric,selected.asOf);
  if(atThreshold(v,budget,90))return result('observed-critical','observed-threshold',metric,selected.asOf);
  if(atThreshold(v,budget,70))return result('observed-warning','observed-threshold',metric,selected.asOf);
  if(metric.observedValue===null)return result('unknown','partial-below',metric,selected.asOf);
  // Even an observed zero/full coverage of rows is not complete task usage.
  return result('observed-below','observed-threshold',metric,selected.asOf);
}

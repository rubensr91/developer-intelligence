import type { BudgetDimension } from '../../api/src/delivery/budget-thresholds';
import { budgetKey,parseBudgets,selectedMetric,taskReadWindow,taskThreshold,validTaskFeed,type LocalBudget,type TaskFeed,type TaskReadLoss } from './task-usage';

export const MAX_TASK_BUDGET_ALERTS=16;
type Assessed='observed-at-or-over'|'observed-critical'|'observed-warning'|'unknown';
type Reason='threshold'|TaskReadLoss|'source-unavailable'|'source-not-matched'|'task-not-observed'|'stream-not-observed'|'no-value'|'partial-below'|'invalid-metric';
export type TaskBudgetAlert={id:string;adapterId:string;adapterVersion:number;taskId:string;streamId:string;dimension:BudgetDimension;limit:number;
  status:Assessed;reason:Reason;subtotal:number|null;readAt:string|null;cached:boolean|null;metricCoverage:'partial'|'observed-no-missing'|'unknown';
  attribution:'unlinked-task';sourceFreshness:'not-observed'};
const rank:Record<Assessed,number>={'observed-at-or-over':0,'observed-critical':1,'observed-warning':2,unknown:3};
function basis(b:LocalBudget){return {id:budgetKey(b),adapterId:b.adapterId,adapterVersion:b.adapterVersion,taskId:b.taskId,streamId:b.streamId,
  dimension:b.dimension,limit:b.limit,attribution:'unlinked-task' as const,sourceFreshness:'not-observed' as const};}
function unknown(b:LocalBudget,reason:Reason):TaskBudgetAlert {
  return {...basis(b),status:'unknown',reason,subtotal:null,readAt:null,cached:null,metricCoverage:'unknown'};
}
function assess(b:LocalBudget,feed:TaskFeed|null,loss:TaskReadLoss|null):TaskBudgetAlert|null {
  if(loss)return unknown(b,loss);
  if(!feed||feed.status!=='ok'||!feed.snapshot)return unknown(b,'source-unavailable');
  const reading=taskReadWindow(feed);
  if(reading!=='observed')return unknown(b,reading==='unavailable'?'source-unavailable':reading);
  const snapshot=feed.snapshot;
  if(snapshot.adapter.id!==b.adapterId||snapshot.adapter.version!==b.adapterVersion)return unknown(b,'source-not-matched');
  const task=snapshot.tasks.find(t=>t.taskId===b.taskId);
  if(!task||task.binding!=='unlinked-task'||task.usageCoverage==='none')return unknown(b,'task-not-observed');
  const stream=task.streams.find(s=>s.id===b.streamId);
  if(!stream)return unknown(b,'stream-not-observed');
  const metric=selectedMetric(stream,b.dimension);
  let value:ReturnType<typeof taskThreshold>;
  try{value=taskThreshold(metric,b.dimension,b.limit);}catch{return unknown(b,'invalid-metric');}
  if(value.status==='observed-below')return null; // No resolved claim, collection is still partial/freshness unknown.
  if(value.status==='unknown'&&value.reason==='no-value')return unknown(b,'no-value');
  return {...basis(b),status:value.status,reason:value.status==='unknown'?'partial-below':'threshold',subtotal:metric.knownSubtotal,
    readAt:feed.readAt,cached:feed.cached,metricCoverage:metric.missingObservations?'partial':'observed-no-missing'};
}
function unavailable(){return {status:'unavailable' as const,configured:null,below:null,total:null,omitted:null,alerts:[] as TaskBudgetAlert[]};}
/** Local source-task-only alerts. No session/agent join, no current execution
 * freshness claim, no inferred resolution or threshold enforcement. */
export function projectTaskBudgetAttention(value:unknown,entries:readonly LocalBudget[],storageReady:boolean,loss:TaskReadLoss|null){
  if(!storageReady||entries.length>32)return unavailable();
  let budgets:LocalBudget[];
  try{budgets=parseBudgets(JSON.stringify({schemaVersion:1,entries}));}catch{return unavailable();}
  const feed=validTaskFeed(value)?value:null;
  const effectiveLoss=loss??(value!==null&&!feed?'invalid-read':null);
  const alerts:TaskBudgetAlert[]=[];
  for(const budget of budgets){const warning=assess(budget,feed,effectiveLoss);if(warning)alerts.push(warning);}
  alerts.sort((a,b)=>rank[a.status]-rank[b.status]||(a.id<b.id?-1:a.id>b.id?1:0));
  return {status:'projected' as const,configured:budgets.length,below:budgets.length-alerts.length,total:alerts.length,
    omitted:Math.max(0,alerts.length-MAX_TASK_BUDGET_ALERTS),alerts:alerts.slice(0,MAX_TASK_BUDGET_ALERTS)};
}

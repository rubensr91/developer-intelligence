import type { AgentFeed,AgentRow } from './agent-console.component';
import type { BudgetDimension } from '../../api/src/delivery/budget-thresholds';
import { isLegacyOpenCodeSubtotal,parseSessionBudgets,sessionBudgetKey,sessionMetric,sessionSelection,sessionThreshold,sessionUsageState,type SessionBudget } from './session-budget';

export const MAX_SESSION_BUDGET_ALERTS=16;
type Assessed='observed-at-or-over'|'observed-critical'|'observed-warning'|'unknown';
type Reason='threshold'|'connection-unavailable'|'session-not-observed'|'stale'|'no-usage'|'unknown'|'missing-stream'|'invalid-metric'|'partial-below'|'no-value'|'unverified-total';
export type LocalBudgetAlert={id:string;instanceId:string;sessionId:string;agentId:string|null;adapter:string;adapterVersion:string;
  streamId:string;dimension:BudgetDimension;limit:number;status:Assessed;reason:Reason;
  subtotal:number|string|null;coverage:'observed-no-missing'|'partial'|'unknown';observedAt:string|null};
const rank:Record<Assessed,number>={'observed-at-or-over':0,'observed-critical':1,'observed-warning':2,unknown:3};
function basis(b:SessionBudget){return {id:sessionBudgetKey(b),instanceId:b.instanceId,sessionId:b.sessionId,adapter:b.adapter,
  adapterVersion:b.adapterVersion,streamId:b.streamId,dimension:b.dimension,limit:b.limit};}
function name(row:AgentRow|undefined):string|null{return row&&/^AGENT-[A-Z0-9][A-Z0-9_-]{0,62}$/.test(row.agentId)?row.agentId:null;}
function unknown(b:SessionBudget,reason:Reason,row?:AgentRow):LocalBudgetAlert {
  return {...basis(b),agentId:name(row),status:'unknown',reason,subtotal:null,coverage:'unknown',observedAt:null};
}
function assess(b:SessionBudget,feed:AgentFeed|null,connectionFailed:boolean):LocalBudgetAlert|null {
  if(connectionFailed||!feed||feed.status==='not-configured')return unknown(b,'connection-unavailable');
  const matches=feed.sessions.filter(row=>row.mode==='external'&&row.instanceId===b.instanceId&&row.sessionId===b.sessionId&&
    row.adapter===b.adapter&&row.adapterVersion===b.adapterVersion);
  if(matches.length!==1)return unknown(b,'session-not-observed');
  const row=matches[0];
  if(feed.sources.filter(s=>s.instanceId===row.instanceId).length!==1)return unknown(b,'unknown',row);
  const state=sessionUsageState(row,feed);
  if(state!=='current')return unknown(b,state==='stale'?'stale':state==='no-usage'?'no-usage':'unknown',row);
  if(feed.status==='unavailable')return unknown(b,'connection-unavailable',row);
  const streams=row.usage!.filter(stream=>stream.id===b.streamId);
  if(streams.length!==1)return unknown(b,'missing-stream',row);
  const stream=streams[0];
  // Existing limits may predate the normalized-total guard. Keep their exact
  // identity indeterminate; never expose the legacy subtotal as budget usage.
  if(isLegacyOpenCodeSubtotal(stream))return unknown(b,'unverified-total',row);
  const selection=sessionSelection(row,stream,b.dimension);
  if(!selection||sessionBudgetKey(selection)!==sessionBudgetKey(b))return unknown(b,'missing-stream',row);
  const metric=sessionMetric(stream,b.dimension);
  // The main feed is already validated. Recheck the selected metric here to
  // keep this projection fail-closed if used with synthetic or malformed data.
  if(!metric||!Number.isSafeInteger(metric.knownObservations)||metric.knownObservations<0||
    !Number.isSafeInteger(metric.missingObservations)||metric.missingObservations<0||
    (metric.knownSubtotal===null)!==(metric.knownObservations===0))return unknown(b,'invalid-metric',row);
  if(metric.knownSubtotal!==null&&b.dimension!=='totalTokens'&&(typeof metric.knownSubtotal!=='string'||
    !Number.isFinite(Number(metric.knownSubtotal))||Number(metric.knownSubtotal)<0||String(Number(metric.knownSubtotal))!==metric.knownSubtotal))
    return unknown(b,'invalid-metric',row);
  let assessment:ReturnType<typeof sessionThreshold>;
  try{assessment=sessionThreshold(stream,b.dimension,b.limit);}catch{return unknown(b,'invalid-metric',row);}
  if(assessment.status==='observed-below')return null; // Only current no-missing report below; not a resolution record.
  if(assessment.status==='unknown'&&(assessment.reason==='no-value'||assessment.reason==='unverified-total'))return unknown(b,assessment.reason,row);
  return {...basis(b),agentId:name(row),status:assessment.status,reason:assessment.status==='unknown'?'partial-below':'threshold',
    subtotal:metric.knownSubtotal,coverage:metric.missingObservations>0?'partial':'observed-no-missing',observedAt:row.heartbeatAt};
}
function unavailable(){return {status:'unavailable' as const,configured:null,below:null,total:null,omitted:null,alerts:[] as LocalBudgetAlert[]};}

/** A separate bounded local-only projection, not server alerts or enforcement.
 * Unknown configured observations remain explicit; loss is never a resolution. */
export function projectSessionBudgetAttention(feed:AgentFeed|null,entries:readonly SessionBudget[],storageReady:boolean,connectionFailed:boolean){
  if(!storageReady||entries.length>32)return unavailable();
  let budgets:SessionBudget[];
  try{budgets=parseSessionBudgets(JSON.stringify({schemaVersion:1,entries}));}catch{return unavailable();}
  const alerts:LocalBudgetAlert[]=[];
  for(const budget of budgets){const warning=assess(budget,feed,connectionFailed);if(warning)alerts.push(warning);}
  alerts.sort((a,b)=>rank[a.status]-rank[b.status]||(a.id<b.id?-1:a.id>b.id?1:0));
  return {status:'projected' as const,configured:budgets.length,below:budgets.length-alerts.length,total:alerts.length,
    omitted:Math.max(0,alerts.length-MAX_SESSION_BUDGET_ALERTS),alerts:alerts.slice(0,MAX_SESSION_BUDGET_ALERTS)};
}

import { classifyBudget, type BudgetDimension } from '../../api/src/delivery/budget-thresholds';

export const dimensions:Readonly<Record<BudgetDimension,string>>={totalTokens:'Tokens totales',estimatedCost:'Coste estimado USD',listPrice:'Precio de lista USD',balanceCharge:'Cargo de saldo USD',allowanceConsumption:'Allowance USD'};
export type Metric={knownSubtotal:number|null;observedValue:number|null;knownObservations:number;missingObservations:number};
export type DeclarationStatus='absent'|'not-configured'|'unreadable'|'expired'|'revoked'|'possible-declaration'|'ambiguous';
export type DeclarationState={status:DeclarationStatus;match:'observation-digest-only'|null;declarationPersisted:boolean;conflictAttempt:boolean;sourceInstanceVerified:false;bindingApplied:false;attribution:'none'};
export type LinkDeclarations={status:'ok'|'not-configured'|'remote-disabled'|'unavailable';sourceInstanceVerified:false;matchScope:'observation-digest-only';bindingApplied:false;attribution:'none'};
type Stream={id:string;observations:number;tokens:{totalExcludingDoubleCount:Metric};money:{currency:'USD'}&Record<Exclude<BudgetDimension,'totalTokens'>,Metric>};
type TaskOutcome='completed'|'failed'|'blocked'|'cancelled'|'unknown';
type Task={taskId:string;startedAt?:string|null;finishedAt?:string|null;outcome?:TaskOutcome;binding:'unlinked-task';usageCoverage:'partial'|'none';streams:Stream[];declaration:DeclarationState};
type Snapshot={adapter:{id:string;version:number};coverage:'partial';omittedEvents:number;totalTasks:number;returnedTasks:number;omittedTasks:number;tasks:Task[]};
export type TaskFeed={status:'ok'|'not-configured'|'unavailable'|'remote-disabled';readAt:string|null;checkedAt:string;cached:boolean;snapshot:Snapshot|null;sourceFreshness:'not-observed';linkDeclarations:LinkDeclarations};
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const count=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const label=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}$/.test(v);
const digest=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const date=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const money=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=Number.MAX_SAFE_INTEGER;
export function isDimension(v:unknown):v is BudgetDimension{return typeof v==='string'&&Object.hasOwn(dimensions,v);}
function metric(v:unknown,n:number,check:(x:unknown)=>boolean):v is Metric{
  return obj(v)&&count(v.knownObservations)&&count(v.missingObservations)&&v.knownObservations+v.missingObservations===n&&
    (v.knownSubtotal===null||v.knownObservations>0&&check(v.knownSubtotal))&&
    (v.knownObservations!==0||v.knownSubtotal===null)&&
    (v.missingObservations!==0?v.observedValue===null:v.observedValue===v.knownSubtotal);
}
function stream(v:unknown):v is Stream{
  if(!obj(v)||!label(v.id)||!count(v.observations)||!obj(v.tokens)||!obj(v.money)||v.money.currency!=='USD')return false;
  const n=v.observations, tokens=v.tokens, costs=v.money;
  return ['uncachedInput','outputIncludingReasoning','reasoningIncludedInOutput','cacheRead','cacheWrite','totalExcludingDoubleCount'].every(k=>metric(tokens[k],n,count))&&
    ['estimatedCost','listPrice','balanceCharge','allowanceConsumption'].every(k=>metric(costs[k],n,money));
}
const declarationStatuses:readonly DeclarationStatus[]=['absent','not-configured','unreadable','expired','revoked','possible-declaration','ambiguous'];
function declarationState(v:unknown):v is DeclarationState{
  if(!obj(v)||!declarationStatuses.includes(v.status as DeclarationStatus)||
    typeof v.declarationPersisted!=='boolean'||typeof v.conflictAttempt!=='boolean'||
    v.sourceInstanceVerified!==false||v.bindingApplied!==false||v.attribution!=='none')return false;
  if(v.status==='absent'||v.status==='not-configured'||v.status==='unreadable'){
    return v.match===null&&!v.declarationPersisted&&!v.conflictAttempt;
  }
  if(v.match!=='observation-digest-only')return false;
  if(v.status==='possible-declaration'||v.status==='expired'||v.status==='revoked')return v.declarationPersisted;
  return v.declarationPersisted||v.conflictAttempt;
}
function linkDeclarations(v:unknown):v is LinkDeclarations{
  return obj(v)&&['ok','not-configured','remote-disabled','unavailable'].includes(String(v.status))&&
    v.sourceInstanceVerified===false&&v.matchScope==='observation-digest-only'&&v.bindingApplied===false&&v.attribution==='none';
}
function task(v:unknown):v is Task{return obj(v)&&digest(v.taskId)&&v.binding==='unlinked-task'&&['partial','none'].includes(String(v.usageCoverage))&&
  (v.startedAt===undefined||v.startedAt===null||date(v.startedAt))&&
  (v.finishedAt===undefined||v.finishedAt===null||date(v.finishedAt))&&
  (v.outcome===undefined||['completed','failed','blocked','cancelled','unknown'].some(outcome=>outcome===v.outcome))&&
  Array.isArray(v.streams)&&v.streams.length<=32&&v.streams.every(stream)&&new Set(v.streams.map(s=>s.id)).size===v.streams.length&&
  declarationState(v.declaration);}
export function validTaskFeed(v:unknown):v is TaskFeed{
  if(!obj(v)||v.schemaVersion!==1||v.readOnly!==true||v.executionAuthorized!==false||v.ledgerEnforced!==false||
    v.attribution!=='source-task-only'||v.crossStreamTotal!==null||v.sourceFreshness!=='not-observed'||!date(v.checkedAt)||
    typeof v.cached!=='boolean'||!(v.readAt===null||date(v.readAt))||!linkDeclarations(v.linkDeclarations))return false;
  if(v.status!=='ok')return ['not-configured','unavailable','remote-disabled'].includes(String(v.status))&&v.snapshot===null;
  const s=v.snapshot;
  return date(v.readAt)&&obj(s)&&obj(s.adapter)&&label(s.adapter.id)&&count(s.adapter.version)&&s.adapter.version>0&&
    s.coverage==='partial'&&count(s.omittedEvents)&&count(s.totalTasks)&&count(s.returnedTasks)&&count(s.omittedTasks)&&
    s.returnedTasks+s.omittedTasks===s.totalTasks&&Array.isArray(s.tasks)&&s.tasks.length===s.returnedTasks&&s.tasks.length<=100&&
    s.tasks.every(task)&&new Set(s.tasks.map(t=>t.taskId)).size===s.tasks.length;
}
// The local reader caches a read attempt for 60 s; these dates describe the
// import, never execution freshness. Clock rollback/inconsistent read metadata
// cannot establish a current imported observation.
export type TaskReadLoss='transport'|'invalid-read'|'stale-read';
export function taskReadWindow(feed:TaskFeed):'observed'|'unavailable'|'invalid-read'|'stale-read'{
  if(feed.status!=='ok')return 'unavailable';
  if(!date(feed.readAt)||!date(feed.checkedAt))return 'invalid-read';
  const age=Date.parse(feed.checkedAt)-Date.parse(feed.readAt);
  if(age<0||!feed.cached&&age!==0)return 'invalid-read';
  return age>=60_000?'stale-read':'observed';
}
export function selectedMetric(s:Stream,d:BudgetDimension){return d==='totalTokens'?s.tokens.totalExcludingDoubleCount:s.money[d];}
export function taskThreshold(m:Metric,d:BudgetDimension,limit:number){
  return classifyBudget({knownSubtotal:m.knownSubtotal===null||d==='totalTokens'?m.knownSubtotal:String(m.knownSubtotal),
    observedValue:m.observedValue===null||d==='totalTokens'?m.observedValue:String(m.observedValue)},{dimension:d,limit});
}
export type BudgetKey={adapterId:string;adapterVersion:number;taskId:string;streamId:string;dimension:BudgetDimension};
export type LocalBudget=BudgetKey&{limit:number};
export const storageKey='di.task-budgets.v1';
export const budgetKey=(k:BudgetKey)=>JSON.stringify([k.adapterId,k.adapterVersion,k.taskId,k.streamId,k.dimension]);
const MAX=32;
function validBudget(v:unknown):v is LocalBudget{
  return obj(v)&&Object.keys(v).length===6&&label(v.adapterId)&&count(v.adapterVersion)&&v.adapterVersion>0&&digest(v.taskId)&&label(v.streamId)&&
    isDimension(v.dimension)&&count(v.limit)&&v.limit>0;
}
export function parseBudgets(raw:string|null):LocalBudget[]{
  if(raw===null)return [];
  if(raw.length>24_000)throw Error('Invalid local budget data');
  const v:unknown=JSON.parse(raw);
  if(!obj(v)||Object.keys(v).length!==2||v.schemaVersion!==1||!Array.isArray(v.entries)||v.entries.length>MAX||
    !v.entries.every(validBudget)||new Set(v.entries.map(budgetKey)).size!==v.entries.length)throw Error('Invalid local budget data');
  return v.entries;
}
export function updateBudget(entries:LocalBudget[],key:BudgetKey,limit:number|null):LocalBudget[]{
  const next=entries.filter(b=>budgetKey(b)!==budgetKey(key));
  if(limit!==null){const entry={...key,limit};if(!validBudget(entry)||next.length>=MAX)throw Error('Invalid local budget');next.push(entry);}
  return next;
}
export function parseLimit(raw:string):number|null{
  if(!/^[1-9][0-9]{0,15}$/.test(raw))return null;
  const n=Number(raw);return count(n)&&n>0?n:null;
}

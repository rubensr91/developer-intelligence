import type { ObservedMetricV1, TaskInventoryV1, UsageStreamV1 } from './contract';

const DAY=86_400_000;
const outcomes=['completed','failed','blocked','cancelled','unknown'] as const;
const streams=['native','go'] as const;
const invalid=()=>new Error('Invalid observed weekly period');
/** Seven complete UTC calendar days preceding the explicitly selected date. */
export function observedWeek(date:string){
  if(!/^20\d\d-\d\d-\d\d$/.test(date))throw invalid();
  const end=Date.parse(date+'T00:00:00.000Z');
  if(!Number.isFinite(end)||new Date(end).toISOString().slice(0,10)!==date)throw invalid();
  return {start:new Date(end-7*DAY).toISOString(),end:new Date(end).toISOString()};
}
function subtotal(rows:ObservedMetricV1[],integer:boolean){
  const known=rows.filter(r=>r.knownSubtotal!==null),sum=known.reduce((n,r)=>n+r.knownSubtotal!,0);
  const safe=Number.isFinite(sum)&&sum>=0&&sum<=Number.MAX_SAFE_INTEGER&&(!integer||Number.isSafeInteger(sum));
  return {knownSubtotal:known.length&&safe?sum:null,knownTaskStreams:known.length,unknownTaskStreams:rows.length-known.length,aggregateOverflow:known.length>0&&!safe,
    knownObservations:rows.reduce((n,r)=>n+r.knownObservations,0),missingObservations:rows.reduce((n,r)=>n+r.missingObservations,0),completeTaskTotal:null};
}
function sourceSummary(rows:UsageStreamV1[],ended:number){
  return {taskStreams:rows.length,endedTasks:ended,withoutStream:ended-rows.length,observations:rows.reduce((n,r)=>n+r.observations,0),
    tokens:subtotal(rows.map(r=>r.tokens.totalExcludingDoubleCount),true),money:{currency:'USD' as const,
      estimatedCost:subtotal(rows.map(r=>r.money.estimatedCost),false),listPrice:subtotal(rows.map(r=>r.money.listPrice),false),
      balanceCharge:subtotal(rows.map(r=>r.money.balanceCharge),false),allowanceConsumption:subtotal(rows.map(r=>r.money.allowanceConsumption),false)}};
}
function duration(rows:TaskInventoryV1['tasks']){
  const values=rows.flatMap(r=>r.metrics.durationMs===null?[]:[r.metrics.durationMs]).sort((a,b)=>a-b),mid=Math.floor(values.length/2);
  return {known:values.length,denominator:rows.length,minMs:values[0]??null,maxMs:values.at(-1)??null,
    medianMs:!values.length?null:values.length%2?values[mid]:values[mid-1]/2+values[mid]/2};
}
/** Local importer output only. Cohort by observed finish, not usage event
 * calendar week; full task usage can include events from earlier dates.
 * Retain failures, no cross-stream sum, no acceptance or productivity claim. */
export function weeklyObservedUsage(inventory:TaskInventoryV1,date:string){
  const period=observedWeek(date),within=(t:string|null)=>t!==null&&t>=period.start&&t<period.end;
  const all=inventory.tasks,ended=all.filter(r=>within(r.metrics.finishedAt));
  const open=all.filter(r=>r.metrics.finishedAt===null&&within(r.metrics.startedAt));
  const unknown=all.filter(r=>r.metrics.finishedAt===null&&r.metrics.startedAt===null).length;
  const eligible=(r:TaskInventoryV1['tasks'][number])=>r.metrics.streams.some(s=>streams.some(id=>s.id===id));
  const group=(rows:TaskInventoryV1['tasks'])=>({tasks:rows.length,duration:duration(rows),
    observedActivity:{coverage:'partial' as const,retries:rows.reduce((n,r)=>n+r.activity.retries.observed,0),
      blocked:rows.reduce((n,r)=>n+r.activity.blocked.observed,0),changesRequested:rows.reduce((n,r)=>n+r.activity.reviews.changesRequested,0),
      validationFailures:rows.reduce((n,r)=>n+r.activity.validations.failed,0)},
    withKnownStreams:rows.filter(eligible).length,withoutKnownStreams:rows.filter(r=>!eligible(r)).length,
    streams:streams.map(id=>({id,...sourceSummary(rows.flatMap(r=>r.metrics.streams.filter(s=>s.id===id)),rows.length)}))});
  return {schemaVersion:1,mode:'read-only-weekly-observed-task-cohort',adapter:inventory.adapter,coverage:'partial',period,
    cohortBasis:'observed-finish-utc',wholeTaskUsage:true,omittedEvents:inventory.omittedEvents,totalImportedTasks:all.length,
    ended:group(ended),byOutcome:outcomes.map(outcome=>{const rows=ended.filter(r=>r.metrics.outcome===outcome);return rows.length?{outcome,tasks:rows.length,observed:group(rows)}:{outcome,tasks:0,observed:null};}),
    startedWithoutObservedFinish:open.length,unknownStartAndFinish:unknown,otherImportedTasks:all.length-ended.length-open.length-unknown,
    acceptedTasks:null,attempts:null,ciWaitMs:null,activeMs:null,reworkMs:null,crossStreamTotal:null,actualTokenSavings:null,actualCostSavings:null,
    acceptanceVerified:false,executionAuthorized:false,networkUsed:false,modelCalls:0} as const;
}

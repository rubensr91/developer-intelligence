import { z } from 'zod';

// Observed log bounds, NOT scheduler timestamps or billed runner minutes.
// Explicit input from one run attempt; no provider credentials or network.
const utc=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v);
const id=z.string().regex(/^[1-9][0-9]{0,19}$/);
const bound=z.strictObject({
  jobId:id,
  status:z.enum(['queued','in_progress','completed','unknown']),
  conclusion:z.enum(['success','failure','cancelled','timed_out','skipped','neutral','action_required','stale','startup_failure','unknown']).nullable(),
  firstAt:utc.nullable(),
  lastAt:utc.nullable(),
});
const inventory=z.strictObject({
  schemaVersion:z.literal(1),
  source:z.literal('runner-log-bounds'),
  repositoryId:id,runId:id,attempt:z.number().int().min(1).max(1000),
  headSha:z.string().regex(/^[a-f0-9]{40}$/),
  event:z.enum(['pull_request','push']),
  asOf:utc,
  inventoryComplete:z.boolean(),
  expectedJobs:z.number().int().min(0).max(64).nullable(),
  jobs:z.array(bound).max(64),
});
type Span=[number,number];
const invalid=()=>new Error('Invalid CI timing observation');
function summarize(spans:Span[]){
  if(!spans.length)return {sumMs:null,unionMs:null,spanMs:null};
  const sorted=[...spans].sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  let sum=0,union=0,[start,end]=sorted[0];
  for(const [a,b] of sorted){
    sum+=b-a;
    if(a>end){union+=end-start;start=a;end=b;}else end=Math.max(end,b);
  }
  union+=end-start;
  const span=end-sorted[0][0];
  if(![sum,union,span].every(Number.isSafeInteger))throw invalid();
  return {sumMs:sum,unionMs:union,spanMs:span};
}
export function summarizeCiTiming(value:unknown){
  const input=inventory.parse(value),asOf=Date.parse(input.asOf);
  if(new Set(input.jobs.map(j=>j.jobId)).size!==input.jobs.length||
     (input.expectedJobs!==null&&input.jobs.length>input.expectedJobs)||
     (input.inventoryComplete&&(input.expectedJobs===null||input.expectedJobs!==input.jobs.length)))throw invalid();
  const spans:Span[]=[];
  let terminal=0,failed=0,cancelled=0,succeeded=0,otherTerminal=0;
  for(const j of input.jobs){
    if(j.status==='completed'){
      if(j.conclusion===null)throw invalid();
      terminal++;
      if(j.conclusion==='success')succeeded++;
      else if(j.conclusion==='failure'||j.conclusion==='timed_out'||j.conclusion==='startup_failure')failed++;
      else if(j.conclusion==='cancelled')cancelled++;
      else otherTerminal++;
    }else if(j.conclusion!==null)throw invalid();
    if((j.firstAt===null)!==(j.lastAt===null))throw invalid();
    if(j.firstAt===null||j.lastAt===null)continue;
    const a=Date.parse(j.firstAt),b=Date.parse(j.lastAt);
    if(j.status==='queued'||a>b||b>asOf||b-a>7*24*60*60*1000)throw invalid();
    spans.push([a,b]);
  }
  const known=summarize(spans);
  const complete=input.inventoryComplete&&input.jobs.length>0&&terminal===input.jobs.length&&spans.length===input.jobs.length;
  return {schemaVersion:1,mode:'read-only-ci-timing-observation',source:input.source,trust:'caller-declared-unverified',
    repositoryId:input.repositoryId,runId:input.runId,attempt:input.attempt,headSha:input.headSha,event:input.event,asOf:input.asOf,
    coverage:complete?'complete-observed-bounds':'partial',inventoryComplete:input.inventoryComplete,
    jobs:{expected:input.expectedJobs,observed:input.jobs.length,withBounds:spans.length,withoutBounds:input.jobs.length-spans.length,
      terminal,succeeded,failed,cancelled,otherTerminal},
    knownRunnerLogSumMs:known.sumMs,knownRunnerLogUnionMs:known.unionMs,knownRunnerLogSpanMs:known.spanMs,
    runnerLogSumMs:complete?known.sumMs:null,runnerLogUnionMs:complete?known.unionMs:null,runnerLogSpanMs:complete?known.spanMs:null,
    queueWaitMs:null,ciWaitMs:null,billedRunnerMs:null,billedCostUsd:null,acceptedTasks:null,
    providerAuthenticated:false,executionAuthorized:false,networkUsed:false,modelCalls:0};
}

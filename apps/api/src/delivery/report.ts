import { z } from 'zod';
import { executionBinding } from './execution';
import type { ExecutionLedgerV1 } from './ledger';
import { metricsView } from './metrics';
import { evaluateTraceability,type IndependentEvidenceV1,type IndependentChangeLinksV1 } from './quality';
import { evaluateIndependentAudit,type ConfirmedAuditFinding,type AuditDispositionV1 } from './audit';
import type { GitManifestV1 } from './git-manifest';
import { canonicalDeliveryJson,deliveryDigest,verifyPlanBundle,type VerifiedPlanBundleV1 } from './snapshots';

const utc=z.string().refine(x=>Number.isFinite(Date.parse(x))&&new Date(Date.parse(x)).toISOString()===x);
const ref=z.string().regex(/^REF-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const hex=z.string().regex(/^[a-f0-9]{64}$/);
const amount=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const invalid=():never=>{throw new Error('Invalid delivery report or benchmark input');};
const interval=z.strictObject({kind:z.enum(['human','active']),start:utc,end:utc,proofRef:ref}).refine(x=>x.end>=x.start);
const reportInterval=z.strictObject({kind:z.enum(['human','active','ci-wait','review','rework','runner-active']),
  start:utc,end:utc,proofRef:ref}).refine(x=>x.end>=x.start);
const reportInput=z.strictObject({schemaVersion:z.literal(1),metricSnapshots:z.array(z.unknown()).max(256),
  metricPresence:z.array(z.unknown()).max(128),conflictingSourceKeys:z.array(hex).max(256),
  intervals:z.array(reportInterval).max(256)});
function unionMs(intervals:readonly {start:string;end:string}[]){
  if(!intervals.length)return null;
  const ordered=intervals.map(i=>[Date.parse(i.start),Date.parse(i.end)] as const).sort((a,b)=>a[0]-b[0]);
  let start=ordered[0][0],end=ordered[0][1],total=0;
  for(const [a,b] of ordered.slice(1)){if(a<=end)end=Math.max(end,b);else{total+=end-start;start=a;end=b;}}
  total+=end-start;if(!Number.isSafeInteger(total))return invalid();return total;
}
// Read-only local projection. Journal records remain observations and do not
// recreate independent B1 proof. Imported timing and metrics are reported,
// never used for approval, cost enforcement or invented agent attribution.
type LocalQuality={manifest:GitManifestV1;reported:readonly unknown[];independent:readonly IndependentEvidenceV1[];
  links:IndependentChangeLinksV1;audit?:{trusted:Parameters<typeof evaluateIndependentAudit>[1];catalog:unknown;reported:readonly unknown[];
  confirmed:readonly ConfirmedAuditFinding[];dispositions:readonly AuditDispositionV1[]}};
export function deliveryReport(bundleInput:VerifiedPlanBundleV1,ledger:ExecutionLedgerV1,asOfInput:string,observations?:unknown,quality?:LocalQuality){
  const bundle=verifyPlanBundle(bundleInput.specification,bundleInput.policy,bundleInput.plan),p=bundle.plan,s=ledger.execution;
  if(canonicalDeliveryJson(s.binding)!==canonicalDeliveryJson(executionBinding(bundle)))return invalid();
  const asOf=utc.parse(asOfInput);
  const input=observations===undefined?{schemaVersion:1,metricSnapshots:[],metricPresence:[],conflictingSourceKeys:[],intervals:[]}:reportInput.parse(observations);
  const closed=['failed','cancelled','approved_for_review','blocked'].includes(s.phase)&&!ledger.activeReservationRef&&s.activeRunId===null;
  const endpoint=closed?s.lastAt:asOf;
  if(s.lastAt&&asOf<s.lastAt)return invalid();
  for(const i of input.intervals)if(!ledger.taskStartAt||!endpoint||i.start<ledger.taskStartAt||i.end>endpoint)return invalid();
  const view=metricsView(input.metricSnapshots,input.metricPresence,input.conflictingSourceKeys);
  // Never expose observations mapped to another task or raw unlinked data.
  const metrics={...view,rows:view.rows.filter(r=>r.binding.scope!=='unlinked'&&r.binding.taskId===p.taskId&&r.binding.projectId===p.projectId),
    unlinkedOrOtherTaskCount:view.rows.filter(r=>r.binding.scope==='unlinked'||r.binding.taskId!==p.taskId||r.binding.projectId!==p.projectId).length};
  const attempt=s.attempts.at(-1),current=attempt?.planDigest===p.planDigest?attempt:undefined;
  const gates=p.gates.map(g=>{
    const lane=['architecture','security','privacy'].includes(g.kind)?'audit':'qa';
    const record=lane==='audit'?current?.audit:current?.validation,started=lane==='audit'?current?.auditActorId:current?.validationActorId;
    return {id:g.id,kind:g.kind,priority:g.priority,lane,expectedCases:g.verification?.slots.reduce((n,x)=>n+x.caseIds.length,0)??null,
      verifiedCases:null,outcome:record?'not-reconstructed':started?'unknown':'not-run',assessmentDigest:record?.digest??null};
  });
  const criteria=bundle.specification.criteria.filter(c=>c.state==='active').map(c=>({id:c.id,priority:c.priority,gateIds:c.gateIds,
    outcome:gates.filter(g=>c.gateIds.includes(g.id)).every(g=>g.outcome==='not-run')?'not-run':'not-reconstructed'}));
  const context=quality?{bundle,state:s,manifest:quality.manifest}:null;
  const matrix=quality&&context?evaluateTraceability(context,quality.reported,quality.independent,quality.links):null;
  const audit=quality?.audit&&context?evaluateIndependentAudit(context,quality.audit.trusted,quality.audit.catalog,quality.independent,
    quality.audit.reported,quality.audit.confirmed,quality.audit.dispositions,asOf):null;
  // A reconstructed view can differ when a new observation arrives; never
  // silently present it as the already-recorded assessment.
  const settled=ledger.reservations.filter(r=>r.status==='settled');
  const wall=ledger.taskStartAt&&endpoint?Date.parse(endpoint)-Date.parse(ledger.taskStartAt):null;
  if(wall!==null&&(!Number.isSafeInteger(wall)||wall<0))return invalid();
  const timing={wallMs:wall,wallState:wall===null?'unknown':closed?'closed':'elapsed-as-of',
    humanKnownUnionMs:unionMs(input.intervals.filter(x=>x.kind==='human')),activeKnownUnionMs:unionMs(input.intervals.filter(x=>x.kind==='active')),
    ciWaitKnownUnionMs:unionMs(input.intervals.filter(x=>x.kind==='ci-wait')),
    reviewKnownUnionMs:unionMs(input.intervals.filter(x=>x.kind==='review')),
    reworkKnownUnionMs:unionMs(input.intervals.filter(x=>x.kind==='rework')),
    runnerActiveKnownUnionMs:unionMs(input.intervals.filter(x=>x.kind==='runner-active')),
    runnerBilledMs:null,crossCategoryTotalMs:null,
    intervalCoverage:'reported-partial-or-unknown',sumHumanAndActiveMs:null,settledReservationWallMs:ledger.committed.wallMs};
  return {schemaVersion:1,mode:'manual-only',taskId:p.taskId,planDigest:p.planDigest,phase:s.phase,asOf,
    outcome:attempt?.outcome??'not-run',humanAcceptance:s.reviewApproval?{state:'recorded',approvalId:s.reviewApproval.id,candidate:s.reviewApproval.candidate.hash}:{state:'not-recorded'},
    attemptSummary:{observedAttempts:s.attempts.length,additionalObservedAttempts:Math.max(0,s.attempts.length-1),retryCount:null},
    attempts:s.attempts.map(a=>({number:a.number,runId:a.runId,planDigest:a.planDigest,outcome:a.outcome,receiptStatus:a.receiptStatus,candidate:a.candidate?.hash??null,
      validation:a.validation?{outcome:a.validation.outcome,digest:a.validation.digest,blockingFindings:a.validation.blockingFindings}:null,
      audit:a.audit?{outcome:a.audit.outcome,digest:a.audit.digest,blockingFindings:a.audit.blockingFindings}:null})),
    matrix:matrix?{state:'locally-corroborated-view',recordedValidationMatches:current?.validation?matrix.assessmentDigest===current.validation.digest:null,matrix}:
      {state:'independent-evidence-not-reconstructed',gates,criteria,requiredOutcome:null},
    audit:audit?{state:'locally-corroborated-view',recordedAuditMatches:current?.audit?audit.auditDigest===current.audit.digest:null,audit}:
      {state:current?.audit?'recorded-assessment-not-reconstructed':current?.auditActorId?'unknown':'not-run',digest:current?.audit?.digest??null,blockingFindings:current?.audit?.blockingFindings??null},
    timing,resources:{committed:ledger.committed,retained:ledger.retained,settledReservations:settled.length,unknownReservations:ledger.reservations.filter(r=>r.status!=='settled').length,
      completedTotal:!settled.length||ledger.activeReservationRef||ledger.overrun||ledger.reservations.some(r=>r.status!=='settled')?null:ledger.committed,overrun:ledger.overrun},
    metrics,readiness:{contracts:'available',manualLedger:'available',independentProof:'requires-local-corroboration',pilot:'not-run',deploymentAuthorized:false},noAutomaticExecution:true};
}

// Synthetic-only predeclared benchmark. No live model or provider prices.
const arm=z.enum(['single','multi']);
const profile=z.enum(['frontend','backend']);
const pair=z.strictObject({task:profile,base:hex,oracle:hex,configuration:hex});
const declarationSchema=z.strictObject({schemaVersion:z.literal(1),mode:z.literal('synthetic-only'),pairs:z.array(pair).length(2),
  order:z.array(z.strictObject({task:profile,arm})).length(4),costStream:z.literal('fixture-microusd')});
const resultSchema=z.strictObject({task:profile,arm,base:hex,oracle:hex,configuration:hex,
  outcome:z.enum(['pass','fail','cancelled','unknown']),acceptance:z.enum(['fixture-accepted','rejected','not-recorded']),
  requiredCases:amount,observedCases:amount,failedCases:amount,wallMs:amount.nullable(),
  intervals:z.array(interval).max(256),costMicroUsd:amount.nullable(),costStream:z.literal('fixture-microusd')}).refine(x=>
    x.observedCases<=x.requiredCases&&x.failedCases<=x.observedCases&&
    (x.acceptance!=='fixture-accepted'||(x.outcome==='pass'&&x.requiredCases>0&&x.observedCases===x.requiredCases&&x.failedCases===0)));
export type BenchmarkDeclaration=z.infer<typeof declarationSchema>;
export type BenchmarkResult=z.infer<typeof resultSchema>;
export function evaluateSyntheticBenchmark(declarationInput:unknown,resultInput:unknown){
  const d=declarationSchema.parse(declarationInput),results=z.array(resultSchema).max(4).parse(resultInput);
  if(new Set(d.pairs.map(x=>x.task)).size!==2||new Set(d.order.map(x=>x.task+':'+x.arm)).size!==4)return invalid();
  if(results.some((r,i)=>r.task!==d.order[i].task||r.arm!==d.order[i].arm))return invalid();
  const rows=results.map(r=>{
    const declared=d.pairs.find(x=>x.task===r.task)!;
    const comparable=r.base===declared.base&&r.oracle===declared.oracle&&r.configuration===declared.configuration;
    const coverage=r.requiredCases>0&&r.observedCases===r.requiredCases?'complete':'partial';
    return {...r,intervals:undefined,comparable,coverage,humanKnownUnionMs:unionMs(r.intervals.filter(i=>i.kind==='human')),
      activeKnownUnionMs:unionMs(r.intervals.filter(i=>i.kind==='active')),accepted:r.acceptance==='fixture-accepted'&&comparable&&coverage==='complete'};
  });
  const comparisons=d.pairs.map(p=>{
    const a=rows.find(x=>x.task===p.task&&x.arm==='single'),b=rows.find(x=>x.task===p.task&&x.arm==='multi');
    return {task:p.task,comparable:!!a&&!!b&&a.comparable&&b.comparable&&a.requiredCases===b.requiredCases,
      complete:!!a&&!!b&&a.coverage==='complete'&&b.coverage==='complete'};
  });
  const complete=rows.length===4&&comparisons.every(x=>x.comparable);
  const arms=arm.options.map(a=>{
    const items=rows.filter(r=>r.arm===a),accepted=items.filter(r=>r.accepted).length;
    const knownSum=items.reduce((sum,r)=>sum+(r.costMicroUsd??0),0);
    if(!Number.isSafeInteger(knownSum))return invalid();
    const cost=complete&&items.length===2&&items.every(r=>r.costMicroUsd!==null)?knownSum:null;
    return {arm:a,attempted:items.length,fixtureAccepted:accepted,failed:items.filter(r=>r.outcome==='fail').length,
      cancelled:items.filter(r=>r.outcome==='cancelled').length,unknown:items.filter(r=>r.outcome==='unknown').length,
      reportedCostMicroUsd:cost,knownCostSubtotalMicroUsd:knownSum,costPerFixtureAccepted:cost!==null&&accepted>0?{numeratorMicroUsd:cost,denominator:accepted}:null};
  });
  return {schemaVersion:1,mode:'synthetic-only',declarationDigest:deliveryDigest('evidence',{benchmark:d}),predeclaredOrder:d.order,
    rows,comparisons,arms,complete,completeCoverage:complete&&comparisons.every(x=>x.complete),realPerformanceClaim:false,realHumanAcceptance:false,realCostClaim:false,modelCalls:0,pilot:'not-run'};
}
const fixtureDigest=(kind:string,task:string)=>deliveryDigest('evidence',{synthetic:kind,task});
export function benchmarkFixture(){
  const pairs=profile.options.map(task=>({task,base:fixtureDigest('base',task),oracle:fixtureDigest('oracle',task),configuration:fixtureDigest('config',task)}));
  const order=[{task:'frontend',arm:'single'},{task:'frontend',arm:'multi'},{task:'backend',arm:'multi'},{task:'backend',arm:'single'}] as const;
  const declaration:BenchmarkDeclaration={schemaVersion:1,mode:'synthetic-only',pairs,order:[...order],costStream:'fixture-microusd'};
  const boundary=(s:number)=>new Date(Date.parse('2026-01-01T10:00:00.000Z')+s*1000).toISOString();
  const results:BenchmarkResult[]=order.map((x,i)=>{
    const accepted=i===1||i===3,cancelled=i===2;
    return {...pairs.find(p=>p.task===x.task)!,arm:x.arm,outcome:accepted?'pass':cancelled?'cancelled':'fail',
      acceptance:accepted?'fixture-accepted':cancelled?'not-recorded':'rejected',requiredCases:4,observedCases:cancelled?1:4,failedCases:accepted?0:1,
      wallMs:cancelled?null:10000,intervals:[{kind:'human',start:boundary(0),end:boundary(5),proofRef:'REF-FIXTURE-1'},
        {kind:'human',start:boundary(3),end:boundary(7),proofRef:'REF-FIXTURE-2'},{kind:'active',start:boundary(2),end:boundary(8),proofRef:'REF-FIXTURE-3'}],
      costMicroUsd:i+1,costStream:'fixture-microusd'};
  });
  return {declaration,results,summary:evaluateSyntheticBenchmark(declaration,results)};
}

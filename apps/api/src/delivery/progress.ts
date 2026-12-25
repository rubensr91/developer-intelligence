import type { GateDefinitionV1 } from './contracts';
import type { ExecutionLedgerV1, ResourceAmountsV1 } from './ledger';
import { executionBinding, type AttemptV1, type ExecutionEventV1 } from './execution';
import { evaluateTraceability, checkCorroboratedEvidence, type IndependentEvidenceV1, type IndependentChangeLinksV1 } from './quality';
import { evaluateIndependentAudit, type ConfirmedAuditFinding, type AuditDispositionV1 } from './audit';
import { canonicalDeliveryJson, deliveryDigest, verifyPlanBundle, type VerifiedPlanBundleV1 } from './snapshots';

type Context=Parameters<typeof evaluateTraceability>[0];
type Trusted=Parameters<typeof evaluateIndependentAudit>[1];
type Lane='qa'|'audit';
type Case={id:string;outcome:'pass'|'fail'|'unknown'};
const auditGate=(g:GateDefinitionV1)=>['architecture','security','privacy'].includes(g.kind);
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const invalid=():never=>{throw new Error('Invalid progress evidence or history');};
const freeze=<T>(v:T):T=>{if(v&&typeof v==='object'){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;};
const observed=new WeakSet<object>();
const proposed=new WeakSet<object>();
export interface ProgressObservationV1{
  readonly taskId:string;readonly planDigest:string;readonly attempt:number;readonly runId:string;
  readonly manifestDigest:string;readonly candidate:string;readonly tree:string;readonly lane:Lane;
  readonly assessmentDigest:string;readonly cases:readonly Case[];readonly fullyCovered:boolean;
  readonly blocking:boolean;readonly failed:readonly string[];readonly digest:string;
}
type AuditInput={trusted:Trusted;catalog:unknown;reported:readonly unknown[];confirmed:readonly ConfirmedAuditFinding[];dispositions:readonly AuditDispositionV1[];asOf:string};
// Only local corroboration can create these observations. JSON/digest alone
// cannot establish authority. A failed QA lane never claims downstream audit ran.
export function observeProgress(context:Context,reported:readonly unknown[],independent:readonly IndependentEvidenceV1[],
  links:IndependentChangeLinksV1,lane:Lane,audit?:AuditInput):ProgressObservationV1{
  const {bundle,state,manifest}=context,attempt=state.attempts.at(-1),p=bundle.plan;
  if(!attempt||attempt.runId!==state.activeRunId||
    (lane==='qa'&&state.phase!=='validating')||
    (lane==='audit'&&!['auditing','review_required'].includes(state.phase))||
    (lane==='audit')!==!!audit)return invalid();
  const matrix=evaluateTraceability(context,reported,independent,links);
  const proof=independent.map(x=>checkCorroboratedEvidence(context,x));
  const result=audit?evaluateIndependentAudit(context,audit.trusted,audit.catalog,independent,audit.reported,audit.confirmed,audit.dispositions,audit.asOf):null;
  const cases:Case[]=[];
  let fullyCovered=matrix.untracedChangeIds.length===0;
  let blocking=matrix.untracedChangeIds.length>0;
  const gates=p.gates.filter(g=>g.priority==='required'&&(lane==='audit'||!auditGate(g)));
  for(const g of gates){
    const v=g.verification,assessment=matrix.gateResults.find(x=>x.id===g.id);
    if(!v||!assessment||!v.slots.length){fullyCovered=false;blocking=true;continue;}
    for(const slot of v.slots){
      const assessmentSlot=assessment.slots.find(x=>x.id===slot.id);
      if(!assessmentSlot||assessmentSlot.conflict||['blocked','unknown','not-run'].includes(assessmentSlot.outcome))fullyCovered=false;
      const records=proof.filter(e=>e.gateId===g.id&&e.slotId===slot.id);
      if(!records.length||records.some(e=>!e.artifactDigest||!e.finishedAt||
        !['pass','fail'].includes(e.outcome)||e.counts.expected!==slot.caseIds.length||e.counts.selected!==slot.caseIds.length||
        e.counts.executed!==slot.caseIds.length||e.counts.skipped!==0||e.counts.unknown!==0||
        e.caseResults?.length!==slot.caseIds.length||e.caseResults?.some(c=>!['pass','fail'].includes(c.outcome))||
        e.counts.passed!==e.caseResults?.filter(c=>c.outcome==='pass').length||e.counts.failed!==e.caseResults?.filter(c=>c.outcome==='fail').length))
        fullyCovered=false;
      for(const id of slot.caseIds){
        const values=records.map(e=>e.caseResults?.find(c=>c.id===id)?.outcome);
        const value=values.length&&new Set(values).size===1&&['pass','fail'].includes(values[0]??'')?values[0] as 'pass'|'fail':'unknown';
        if(value==='unknown')fullyCovered=false;
        cases.push({id:deliveryDigest('evidence',{gate:g.id,slot:slot.id,caseId:id}),outcome:value});
      }
    }
  }
  if(result){
    if(result.requiredOutcome==='blocked'||result.findings.some(f=>f.blocking))blocking=true;
    if(result.requiredOutcome==='unknown'||result.requiredOutcome==='not-run'||result.controls.some(c=>c.required&&c.observed!==c.expected))fullyCovered=false;
  }
  if(!cases.length)fullyCovered=false;
  cases.sort((a,b)=>a.id.localeCompare(b.id));
  const failed=cases.filter(x=>x.outcome==='fail').map(x=>x.id);
  const assessmentDigest=result?.auditDigest??matrix.assessmentDigest;
  const payload={taskId:p.taskId,planDigest:p.planDigest,attempt:attempt.number,runId:attempt.runId,
    manifestDigest:manifest.manifestDigest,candidate:manifest.candidate.hash,tree:manifest.candidateTree,lane,assessmentDigest,
    cases,fullyCovered,blocking,failed};
  const item=freeze({...payload,digest:deliveryDigest('evidence',{progressObservation:payload})});observed.add(item);return item;
}
type Reason='baseline-failure'|'improvement'|'invalid-history'|'incomplete-coverage'|'blocking-findings'|'no-failure'|
  'cancelled-or-inactive'|'unsettled-or-unknown-budget'|'budget-exhausted'|'repeated-tree'|'regression'|'no-progress'|'incomparable';
function correlation(o:ProgressObservationV1,a:AttemptV1){
  const ass=o.lane==='qa'?a.validation:a.audit;
  return observed.has(o)&&o.attempt===a.number&&o.runId===a.runId&&o.planDigest===a.planDigest&&
    o.manifestDigest===a.manifestDigest&&o.candidate===a.candidate?.hash&&o.assessmentDigest===ass?.digest&&ass?.outcome==='fail'&&
    ass.blockingFindings===0&&!!(o.lane==='qa'?a.validationStopRef:a.auditStopRef);
}
// Input ledger is the protected ledger read by the trusted local operator,
// never an imported engine claim. No reservations, events or process launches.
export function assessCorrection(bundleInput:VerifiedPlanBundleV1,ledger:ExecutionLedgerV1,current:ProgressObservationV1,
  previous:readonly ProgressObservationV1[],next:ResourceAmountsV1,asOf:string){
  const bundle=verifyPlanBundle(bundleInput.specification,bundleInput.policy,bundleInput.plan),p=bundle.plan,budget=p.budget,state=ledger.execution;
  if(!observed.has(current)||previous.some(x=>!observed.has(x))||previous.length>100||!same(state.binding,executionBinding(bundle)))return invalid();
  const active=state.attempts.at(-1);
  const keys=['requests','tokens','costMicroUsd','wallMs'] as const;
  if(!next||Object.keys(next).length!==keys.length||keys.some(k=>!Number.isSafeInteger(next[k])||next[k]<0)||
    typeof asOf!=='string'||!Number.isFinite(Date.parse(asOf))||new Date(Date.parse(asOf)).toISOString()!==asOf)return invalid();
  const finish=(reason:Reason,removed:readonly string[]=[],added:readonly string[]=[])=>{
    const proposal=reason==='baseline-failure'||reason==='improvement';
    const payload={schemaVersion:1,taskId:p.taskId,planDigest:p.planDigest,runId:current.runId,candidate:current.candidate,
      observationDigest:current.digest,assessmentDigest:current.assessmentDigest,stateVersion:state.stateVersion,
      ledgerGeneration:ledger.generation,lastEventDigest:state.lastEventDigest,
      history:previous.map(x=>x.digest),decision:proposal?'propose-manual-correction':'blocked',
      reviewState:proposal?'review_required':'blocked',reason,removed,added,
      requestedMaximum:{...next},asOf,requiresExplicitOperatorApproval:true,dispatchAuthorized:false};
    const digest=deliveryDigest('evidence',{correction:payload});
    const result=freeze({...payload,digest,progressRef:progressReference(digest)});
    if(proposal)proposed.add(result);return result;
  };
  if(!active||!state.planApproval||state.cancellationReason||state.activeRunId!==active.runId||
    !['validating','auditing','review_required'].includes(state.phase))return finish('cancelled-or-inactive');
  if(current.blocking||active.validation?.blockingFindings||active.audit?.blockingFindings)return finish('blocking-findings');
  if(!current.fullyCovered)return finish('incomplete-coverage');
  if(!current.failed.length)return finish('no-failure');
  if(current.taskId!==p.taskId||!correlation(current,active))return finish('invalid-history');
  const prior=state.attempts.slice(0,-1);
  if(previous.length!==prior.length||prior.some((a,i)=>a.outcome!=='not-accepted'||!correlation(previous[i],a)||previous[i].taskId!==p.taskId))return finish('invalid-history');
  if(previous.some(x=>x.tree===current.tree))return finish('repeated-tree');
  if(previous.some(x=>x.blocking||!x.fullyCovered))return finish('incomparable');
  if(ledger.overrun||ledger.activeReservationRef||ledger.reservations.some(r=>r.status!=='settled'||!r.actual||r.overrun)||
    !ledger.reservations.some(r=>r.runId===current.runId&&r.operation===(current.lane==='qa'?'validation':'audit')&&r.settlementRef===active.settlementRef)||
    !ledger.taskStartAt||budget.maxRequests===null||budget.maxTokens===null||budget.maxCostMicroUsd===null||
    Object.values(ledger.retained).some(x=>x!==0))return finish('unsettled-or-unknown-budget');
  const cap={requests:budget.maxRequests,tokens:budget.maxTokens,costMicroUsd:budget.maxCostMicroUsd,wallMs:budget.maxTaskWallMs};
  const now=Date.parse(asOf),started=Date.parse(ledger.taskStartAt);
  if(!Number.isFinite(now)||!Number.isFinite(started)||!state.lastAt||now<Date.parse(state.lastAt)||now<started||
    !keys.every(k=>Number.isSafeInteger(next[k])&&next[k]>=0&&Number.isSafeInteger(ledger.committed[k])&&ledger.committed[k]>=0))return finish('unsettled-or-unknown-budget');
  if(state.attempts.length>=budget.maxAttempts||next.wallMs<=0||next.wallMs>budget.maxAttemptWallMs||
    now+next.wallMs>Date.parse(budget.expiresAt)||now+next.wallMs>started+budget.maxTaskWallMs||
    keys.some(k=>!Number.isSafeInteger(ledger.committed[k]+next[k])||ledger.committed[k]+next[k]>cap[k]))return finish('budget-exhausted');
  if(!previous.length)return finish('baseline-failure');
  const last=previous.at(-1)!;
  // Same pinned plan, same lane and complete case inventory; changing oracles,
  // requirements or moving to a different stage needs manual review.
  if(last.lane!==current.lane||!same(last.cases.map(x=>x.id),current.cases.map(x=>x.id)))return finish('incomparable');
  const removed=last.failed.filter(x=>!current.failed.includes(x)),added=current.failed.filter(x=>!last.failed.includes(x));
  if(added.length)return finish('regression',removed,added);
  if(!removed.length)return finish('no-progress');
  return finish('improvement',removed,added);
}

// Full SHA-256 encoded in unpadded RFC4648 base32 fits the bounded REF ID.
function progressReference(digest:string):string{
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits=0,value=0,out='REF-';
  for(const byte of Buffer.from(digest,'hex')){
    value=(value<<8)|byte;bits+=8;
    while(bits>=5){bits-=5;out+=alphabet[(value>>>bits)&31];}
    value&=(1<<bits)-1;
  }
  if(bits)out+=alphabet[(value<<(5-bits))&31];
  return out;
}
export type CorrectionDecisionV1=ReturnType<typeof assessCorrection>;
// Called inside the protected journal lock for NEW operator decisions only.
// Record the full digest as progressRef. Serialized proposals cannot authorize
// a new correction; re-observe and assess at the operator event time.
export function assertCorrectionDecision(ledger:ExecutionLedgerV1,event:ExecutionEventV1,decision?:CorrectionDecisionV1):void{
  if(event.kind!=='propose-correction'||!decision||!proposed.has(decision)||
    decision.taskId!==event.taskId||decision.planDigest!==event.planDigest||decision.runId!==event.runId||
    decision.candidate!==event.candidate.hash||decision.assessmentDigest!==event.assessmentDigest||decision.progressRef!==event.progressRef||
    decision.asOf!==event.at||decision.stateVersion!==ledger.execution.stateVersion||
    decision.lastEventDigest!==ledger.execution.lastEventDigest||decision.ledgerGeneration!==ledger.generation)return invalid();
}

import { z } from 'zod';
import { GitRevisionV1Schema, sha256 } from './contracts';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const id=(prefix:string)=>z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const streamId=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}$/);
const instant=z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v=>Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v);
const strategy=z.enum(['context-selective','cache-aware','model-advice']);
const unit=z.enum(['tokens','ms','microUSD']);
const dimensions={
  'uncached-input':'tokens','cache-read':'tokens','cache-write':'tokens',
  'output-including-reasoning':'tokens','reasoning-included-in-output':'tokens',
  'total-tokens':'tokens','attempt-wall':'ms',
  'estimated-cost':'microUSD','list-price':'microUSD','balance-charge':'microUSD','allowance-consumption':'microUSD',
} as const;
const dimension=z.enum(Object.keys(dimensions) as [keyof typeof dimensions,...(keyof typeof dimensions)[]]);
const dimensionFields={id:dimension,unit};
const dimensionSchema=z.strictObject(dimensionFields).refine(d=>dimensions[d.id]===d.unit);
const evidence=z.strictObject({reference:id('REF'),digest:sha256});
const binding=z.strictObject({
  taskId:id('TASK'),base:GitRevisionV1Schema,specDigest:sha256,policyDigest:sha256,
  criteriaDigest:sha256,windowDigest:sha256,environmentDigest:sha256,
});
const coverage=z.enum(['complete','partial','unknown']);
const measurement=z.strictObject({
  ...dimensionFields,
  // Whole units in canonical decimal strings; microUSD rather than an
  // implicit conversion of estimated/floating dollar amounts.
  observedLower:z.string().regex(/^(?:0|[1-9][0-9]{0,23})$/).nullable(),
  coverage,
}).refine(m=>dimensions[m.id]===m.unit&&(m.coverage==='unknown')===(m.observedLower===null));
const activity=z.enum(['observed','not-observed','unknown']);
const attempt=z.strictObject({
  attemptId:id('ATTEMPT'),observationId:id('OBS'),
  startedAt:instant,finishedAt:instant,
  outcome:z.enum(['completed','failed','rejected','cancelled','blocked','unknown']),
  rework:activity,compaction:activity,
  // One independent declared artifact for this attempt's status and usage;
  // digest/reference establish identity, not verification of the bytes.
  evidence,
  measurements:z.array(measurement).min(1).max(11)
    .refine(rows=>new Set(rows.map(m=>m.id)).size===rows.length),
}).refine(a=>a.startedAt<a.finishedAt);
const arm=z.strictObject({
  runId:id('RUN'),binding,streamId,
  strategy:z.enum(['baseline','context-selective','cache-aware','model-advice']),
  attemptCoverage:coverage,
  acceptance:z.strictObject({
    outcome:z.enum(['accepted','not-accepted','unknown']),
    criteriaDigest:sha256,
    evidence:evidence.nullable(),
  }).refine(a=>(a.outcome==='unknown')===(a.evidence===null)),
  attempts:z.array(attempt).min(1).max(32),
});
export const PairedComparisonInputV1Schema=z.strictObject({
  schemaVersion:z.literal(1),
  selection:z.strictObject({
    streamId,candidateStrategy:strategy,
    dimensions:z.array(dimensionSchema).min(1).max(11)
      .refine(rows=>new Set(rows.map(d=>d.id)).size===rows.length),
  }),
  pairs:z.array(z.strictObject({pairId:id('PAIR'),baseline:arm,candidate:arm})).max(32),
});
export type PairedComparisonInputV1=z.infer<typeof PairedComparisonInputV1Schema>;
type Arm=z.infer<typeof arm>;
type Attempt=z.infer<typeof attempt>;
type Dimension=z.infer<typeof dimensionSchema>;
type Reason='no-pairs'|'binding-mismatch'|'strategy-mismatch'|'stream-mismatch'|'dimension-mismatch'|
  'acceptance-mismatch'|'duration-mismatch'|'token-total-mismatch'|'duplicate-identity'|'duplicate-evidence'|'overlapping-attempts'|'incomplete-observations';
type ArmCounts={
  attempts:number;completed:number;failed:number;rejected:number;cancelled:number;blocked:number;unknownOutcome:number;
  reworkObserved:number;reworkUnknown:number;compactionObserved:number;compactionUnknown:number;
  acceptedTaskObservations:number|null;notAcceptedTaskObservations:number|null;unknownAcceptance:number;
  attemptCoverage:'complete'|'partial'|'unknown';
};
type ExactRatio={numerator:string;denominator:string};
type DimensionObservation={
  knownLowerTotal:string|null;observationsWithValue:number;observationsMissingValue:number;
  complete:boolean;
};
export interface PairedComparisonV1 {
  schemaVersion:1;
  status:'compared'|'observed-only'|'not-comparable';
  reasons:Reason[];
  selection:PairedComparisonInputV1['selection'];
  suppliedPairs:number;
  comparablePairs:number;
  baseline:ArmCounts|null;
  candidate:ArmCounts|null;
  dimensions:Array<Dimension&{
    baseline:DimensionObservation|null;
    candidate:DimensionObservation|null;
    /** Candidate minus baseline, only when both dimensions are complete. */
    delta:string|null;
    baselinePerAcceptedTask:ExactRatio|null;
    candidatePerAcceptedTask:ExactRatio|null;
    perAcceptedTaskDelta:ExactRatio|null;
  }>;
  trust:'caller-declared-unverified';
  causalInference:false;
  executionAuthorized:false;
}
function parse(input:unknown):PairedComparisonInputV1{
  const result=PairedComparisonInputV1Schema.safeParse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input),'utf8')));
  if(!result.success)throw new Error('Invalid paired comparison input');
  return result.data;
}
function same(a:unknown,b:unknown){return canonicalDeliveryJson(a)===canonicalDeliveryJson(b);}
function reasons(input:PairedComparisonInputV1):Reason[]{
  const errors=new Set<Reason>();
  if(!input.pairs.length)errors.add('no-pairs');
  const pairIds=new Set<string>(),runIds=new Set<string>(),attemptIds=new Set<string>(),observationIds=new Set<string>();
  const evidenceRefs=new Set<string>(),evidenceDigests=new Set<string>();
  const allAttempts:Attempt[]=[];
  const claimIdentity=(seen:Set<string>,key:string)=>{if(seen.has(key))errors.add('duplicate-identity');seen.add(key);};
  const claimEvidence=(entry:z.infer<typeof evidence>)=>{
    if(evidenceRefs.has(entry.reference)||evidenceDigests.has(entry.digest))errors.add('duplicate-evidence');
    evidenceRefs.add(entry.reference);evidenceDigests.add(entry.digest);
  };
  for(const p of input.pairs){
    claimIdentity(pairIds,p.pairId);
    if(!same(p.baseline.binding,p.candidate.binding))errors.add('binding-mismatch');
    if(p.baseline.strategy!=='baseline'||p.candidate.strategy!==input.selection.candidateStrategy)errors.add('strategy-mismatch');
    for(const run of [p.baseline,p.candidate]){
      claimIdentity(runIds,run.runId);
      if(run.streamId!==input.selection.streamId)errors.add('stream-mismatch');
      if(run.acceptance.criteriaDigest!==run.binding.criteriaDigest||
          run.acceptance.outcome==='accepted'&&!run.attempts.some(a=>a.outcome==='completed'))errors.add('acceptance-mismatch');
      if(run.acceptance.evidence)claimEvidence(run.acceptance.evidence);
      for(const a of run.attempts){
        claimIdentity(attemptIds,a.attemptId);claimIdentity(observationIds,a.observationId);
        claimEvidence(a.evidence);allAttempts.push(a);
        if(input.selection.dimensions.length!==a.measurements.length||
            input.selection.dimensions.some(d=>!a.measurements.some(m=>m.id===d.id&&m.unit===d.unit)))errors.add('dimension-mismatch');
        const duration=a.measurements.find(m=>m.id==='attempt-wall');
        if(duration?.observedLower!=null){
          const elapsed=BigInt(Date.parse(a.finishedAt))-BigInt(Date.parse(a.startedAt));
          const measured=BigInt(duration.observedLower);
          if(measured>elapsed||duration.coverage==='complete'&&measured!==elapsed)errors.add('duration-mismatch');
        }
        const completeValue=(id:keyof typeof dimensions)=>{
          const m=a.measurements.find(m=>m.id===id);
          return m?.coverage==='complete'&&m.observedLower!==null?BigInt(m.observedLower):null;
        };
        const total=completeValue('total-tokens'),out=completeValue('output-including-reasoning'),reasoning=completeValue('reasoning-included-in-output');
        const components=[completeValue('uncached-input'),completeValue('cache-read'),completeValue('cache-write'),out];
        if(total!==null&&components.every(x=>x!==null)&&total!==components.reduce<bigint>((sum,x)=>sum+x!,0n)||
            out!==null&&reasoning!==null&&reasoning>out)errors.add('token-total-mismatch');
      }
    }
  }
  // Conservative phase A: only nonoverlapping attempts anywhere in the
  // supplied comparison, never double-count a simultaneous attribution.
  allAttempts.sort((a,b)=>a.startedAt.localeCompare(b.startedAt)||a.finishedAt.localeCompare(b.finishedAt));
  let lastEnd='';
  for(const a of allAttempts){
    if(a.startedAt<lastEnd)errors.add('overlapping-attempts');
    if(a.finishedAt>lastEnd)lastEnd=a.finishedAt;
  }
  return [...errors].sort();
}
function counts(arms:Arm[]):ArmCounts{
  const attempts=arms.flatMap(a=>a.attempts);
  const numberOf=(outcome:Attempt['outcome'])=>attempts.filter(a=>a.outcome===outcome).length;
  const unknown=arms.filter(a=>a.acceptance.outcome==='unknown').length;
  return {attempts:attempts.length,completed:numberOf('completed'),failed:numberOf('failed'),
    rejected:numberOf('rejected'),cancelled:numberOf('cancelled'),blocked:numberOf('blocked'),unknownOutcome:numberOf('unknown'),
    reworkObserved:attempts.filter(a=>a.rework==='observed').length,reworkUnknown:attempts.filter(a=>a.rework==='unknown').length,
    compactionObserved:attempts.filter(a=>a.compaction==='observed').length,compactionUnknown:attempts.filter(a=>a.compaction==='unknown').length,
    acceptedTaskObservations:unknown?null:arms.filter(a=>a.acceptance.outcome==='accepted').length,
    notAcceptedTaskObservations:unknown?null:arms.filter(a=>a.acceptance.outcome==='not-accepted').length,
    unknownAcceptance:unknown,attemptCoverage:arms.some(a=>a.attemptCoverage==='unknown')?'unknown':arms.every(a=>a.attemptCoverage==='complete')?'complete':'partial'};
}
function countsComplete(c:ArmCounts):boolean {
  return c.attemptCoverage==='complete'&&c.unknownOutcome===0&&c.reworkUnknown===0&&c.compactionUnknown===0&&c.unknownAcceptance===0;
}
function dimensionObservation(arms:Arm[],d:Dimension,c:ArmCounts):DimensionObservation{
  const values=arms.flatMap(a=>a.attempts.map(t=>t.measurements.find(m=>m.id===d.id)!));
  const known=values.filter(m=>m.observedLower!==null);
  return {knownLowerTotal:known.length?known.reduce((sum,m)=>sum+BigInt(m.observedLower!),0n).toString():null,
    observationsWithValue:known.length,observationsMissingValue:values.length-known.length,
    complete:countsComplete(c)&&values.every(m=>m.coverage==='complete')};
}
function ratio(o:DimensionObservation,n:number|null):ExactRatio|null {
  return o.complete&&o.knownLowerTotal!==null&&n!==null&&n>0?{numerator:o.knownLowerTotal,denominator:String(n)}:null;
}
function subtractRatio(candidate:ExactRatio,baseline:ExactRatio):ExactRatio{
  const cd=BigInt(candidate.denominator),bd=BigInt(baseline.denominator);
  return {numerator:(BigInt(candidate.numerator)*bd-BigInt(baseline.numerator)*cd).toString(),denominator:(cd*bd).toString()};
}

/** Offline, observational comparison of explicitly supplied pairs. Never
 * discard invalid pairs to cherry-pick a winner; any mismatch blocks the
 * entire comparison. Complete dimensions remain independent. */
export function pairedComparison(input:unknown):PairedComparisonV1{
  const parsed=parse(input),errors=reasons(parsed);
  const base={schemaVersion:1 as const,selection:parsed.selection,suppliedPairs:parsed.pairs.length,
    trust:'caller-declared-unverified' as const,causalInference:false as const,executionAuthorized:false as const};
  if(errors.length)return {...base,status:'not-comparable',reasons:errors,comparablePairs:0,baseline:null,candidate:null,
    dimensions:parsed.selection.dimensions.map(d=>({...d,baseline:null,candidate:null,delta:null,
      baselinePerAcceptedTask:null,candidatePerAcceptedTask:null,perAcceptedTaskDelta:null}))};
  const baselineArms=parsed.pairs.map(p=>p.baseline),candidateArms=parsed.pairs.map(p=>p.candidate);
  const baseline=counts(baselineArms),candidate=counts(candidateArms);
  const dimensionResults=parsed.selection.dimensions.map(d=>{
    const b=dimensionObservation(baselineArms,d,baseline),c=dimensionObservation(candidateArms,d,candidate);
    const complete=b.complete&&c.complete;
    // A one-sided complete rate is still not a matched comparison.
    const bp=complete?ratio(b,baseline.acceptedTaskObservations):null;
    const cp=complete?ratio(c,candidate.acceptedTaskObservations):null;
    return {...d,baseline:b,candidate:c,
      delta:complete?(BigInt(c.knownLowerTotal!)-BigInt(b.knownLowerTotal!)).toString():null,
      baselinePerAcceptedTask:bp,candidatePerAcceptedTask:cp,
      perAcceptedTaskDelta:bp&&cp?subtractRatio(cp,bp):null};
  });
  const completeArm=(a:Arm)=>countsComplete(counts([a]))&&a.attempts.every(t=>t.measurements.every(m=>m.coverage==='complete'));
  const comparablePairs=parsed.pairs.filter(p=>completeArm(p.baseline)&&completeArm(p.candidate)).length;
  const complete=dimensionResults.every(d=>d.delta!==null);
  return {...base,status:complete?'compared':'observed-only',reasons:complete?[]:['incomplete-observations'],comparablePairs,baseline,candidate,dimensions:dimensionResults};
}

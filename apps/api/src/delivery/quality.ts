import { z } from 'zod';
import { parseDeliveryDocument, type EvidenceRefV1, type GateDefinitionV1 } from './contracts';
import { type GitManifestV1, verifyManifest } from './git-manifest';
import { type ExecutionStateV1 } from './execution';
import { assertManualRole } from './catalog';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest, verifyPlanBundle, type VerifiedPlanBundleV1 } from './snapshots';

type Outcome = 'pass' | 'fail' | 'blocked' | 'unknown' | 'not-run';
const safeId=(prefix:string)=>z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const refSchema=safeId('REF');
const actorSchema=safeId('ACTOR');
const roleSchema=safeId('ROLE');
const utc=z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value)=>Number.isFinite(Date.parse(value))&&new Date(Date.parse(value)).toISOString()===value);
const refs=<T extends z.ZodType<string>>(item:T)=>z.array(item).max(256).refine((x)=>new Set(x).size===x.length);
const changeLinkSchema=z.strictObject({changeId:z.string().regex(/^CH-[A-F0-9]{64}$/),
  criterionIds:refs(safeId('AC')),deliverableIds:refs(safeId('DEL'))})
  .refine((l)=>l.criterionIds.length+l.deliverableIds.length>0);
export type ChangeLinkV1=z.infer<typeof changeLinkSchema>;
type Context={bundle:VerifiedPlanBundleV1; manifest:GitManifestV1; state:ExecutionStateV1};
export type LocalQualityAuthority={actorId:string;roleId:string;proofRef:string;at:string};
type TrustedContext={catalog:unknown;roster:unknown};
const authoritySchema=z.strictObject({actorId:actorSchema,roleId:roleSchema,proofRef:refSchema,at:utc});
const invalid=():never=>{throw new Error('Quality evidence or traceability mismatch');};
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
function freeze<T>(value:T):T{if(value&&typeof value==='object'){for(const v of Object.values(value))freeze(v);Object.freeze(value);}return value;}
function context(input:Context) {
  const bundle=verifyPlanBundle(input.bundle.specification,input.bundle.policy,input.bundle.plan);
  const manifest=verifyManifest(bundle,input.manifest);
  const state=input.state, a=state.attempts.at(-1), p=bundle.plan;
  if(!a||a.runId!==state.activeRunId||a.planDigest!==p.planDigest||!a.candidate||!same(a.candidate,manifest.candidate)||
    a.manifestDigest!==manifest.manifestDigest||!a.terminationRef||state.binding.taskId!==p.taskId||state.binding.planDigest!==p.planDigest||
    state.binding.projectId!==p.projectId||state.binding.specDigest!==p.specDigest||state.binding.policyDigest!==p.policy.digest||!same(a.base,p.base)||
    !['validation_pending','validating','audit_pending','auditing','review_required'].includes(state.phase)) return invalid();
  return {bundle,manifest,state,attempt:a};
}
function lane(g:GateDefinitionV1):'record-qa'|'record-audit' {
  return ['architecture','security','privacy'].includes(g.kind)?'record-audit':'record-qa';
}
function localAuthority(c:ReturnType<typeof context>,trusted:TrustedContext,input:unknown,action:'record-qa'|'record-audit'):LocalQualityAuthority {
  const a=authoritySchema.safeParse(input);
  if(!a.success||a.data.actorId===c.attempt.implementerActorId||a.data.actorId===c.state.planApproval?.actorId) return invalid();
  assertManualRole(c.bundle,trusted.catalog,trusted.roster,{actorId:a.data.actorId,roleId:a.data.roleId,action});
  if(action==='record-qa'&&c.attempt.validationActorId!==null&&c.attempt.validationActorId!==a.data.actorId) return invalid();
  if(action==='record-audit'&&(!['audit_pending','auditing','review_required'].includes(c.state.phase)||a.data.actorId===c.attempt.validationActorId||
    (c.attempt.auditActorId!==null&&c.attempt.auditActorId!==a.data.actorId))) return invalid();
  return a.data;
}
function checkedEvidence(c:ReturnType<typeof context>,input:unknown) {
  const e=parseDeliveryDocument('evidence',input),p=c.bundle.plan,a=c.attempt;
  const gate=p.gates.find((g)=>g.id===e.gateId),v=gate?.verification;
  const slot=v?.slots.find((s)=>s.id===e.slotId);
  if(e.taskId!==p.taskId||e.projectId!==p.projectId||e.runId!==a.runId||e.attempt!==a.number||
    e.specDigest!==p.specDigest||e.planDigest!==p.planDigest||e.policyDigest!==p.policy.digest||
    !same(e.base,p.base)||!same(e.candidate,c.manifest.candidate)||e.manifestDigest!==c.manifest.manifestDigest||
    !gate||!v||!slot||!same([...e.criterionIds].sort(),[...slot.criterionIds].sort())||
    e.recipeDigest!==gate.recipe.digest||e.oracleDigest!==gate.oracle.digest||e.environmentDigest!==v.environmentDigest||
    e.fixtureDigest!==v.fixtureDigest||e.inventoryDigest!==v.inventoryDigest||
    v.inventoryDigest!==deliveryDigest('evidence',{slots:v.slots})||
    e.caseResults?.some((r)=>!slot.caseIds.includes(r.id))) return invalid();
  return {e,gate,slot};
}

// Non-serializable trust tokens. Only construct from a trusted local operator/
// verifier boundary after actual corroboration; importing JSON, a tool label,
// or a digest alone never establishes this authority. Persistent verified
// records must be rechecked through that boundary, not imported as a token.
const attestedEvidence=new WeakSet<object>();
const attestedLinks=new WeakSet<object>();
export interface IndependentEvidenceV1 {
  readonly source:'corroborated-local'; readonly evidence:EvidenceRefV1;
  readonly manifestDigest:string; readonly authority:LocalQualityAuthority; readonly digest:string;
}
export interface IndependentChangeLinksV1 {
  readonly source:'corroborated-local'; readonly manifestDigest:string; readonly runId:string; readonly attempt:number;
  readonly authority:LocalQualityAuthority; readonly links:ChangeLinkV1[]; readonly digest:string;
}
export function corroborateLocalEvidence(input:Context,trusted:TrustedContext,evidence:unknown,authority:unknown):IndependentEvidenceV1 {
  const c=context(input),{e,gate}=checkedEvidence(c,evidence);
  const local=localAuthority(c,trusted,authority,lane(gate));
  if(e.claimedActorId!==local.actorId||e.claimedRoleId!==local.roleId||e.startedAt>local.at||
    (e.finishedAt!==null&&e.finishedAt>local.at)||!e.caseResults) return invalid();
  const payload={source:'corroborated-local' as const,evidence:e,manifestDigest:c.manifest.manifestDigest,authority:local};
  const item=freeze({...payload,digest:deliveryDigest('evidence',{attestation:payload})});
  attestedEvidence.add(item);return item;
}
export function corroborateChangeLinks(input:Context,trusted:TrustedContext,linksInput:unknown,authority:unknown):IndependentChangeLinksV1 {
  const c=context(input),local=localAuthority(c,trusted,authority,'record-qa');
  const links=z.array(changeLinkSchema).max(256).safeParse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(linksInput),'utf8')));
  if(!links.success||new Set(links.data.map((l)=>l.changeId)).size!==links.data.length) return invalid();
  const ids=new Set(c.manifest.changes.map((x)=>x.id)),spec=c.bundle.specification;
  const active=new Set(spec.criteria.filter((x)=>x.state==='active').map((x)=>x.id));
  const delivered=new Set(spec.deliverables.map((x)=>x.id));
  if(links.data.some((l)=>!ids.has(l.changeId)||l.criterionIds.some((id)=>!active.has(id))||l.deliverableIds.some((id)=>!delivered.has(id)))) return invalid();
  const payload={source:'corroborated-local' as const,manifestDigest:c.manifest.manifestDigest,runId:c.attempt.runId,attempt:c.attempt.number,authority:local,links:links.data};
  const result=freeze({...payload,digest:deliveryDigest('evidence',{changeLinks:payload})});
  attestedLinks.add(result);return result;
}
function slotResult(e:EvidenceRefV1,expected:readonly string[]):Outcome {
  const cases=e.caseResults??[];
  if(e.outcome==='blocked'||cases.some((r)=>r.outcome==='blocked')) return 'blocked';
  if(e.artifactDigest&&cases.some((r)=>r.outcome==='fail')) return 'fail';
  if(e.outcome==='not-run'&&cases.every((r)=>r.outcome==='not-run')) return 'not-run';
  if(e.outcome!=='pass'||e.reason!=='completed'||!e.artifactDigest||!e.finishedAt||
    cases.length!==expected.length||cases.some((r)=>r.outcome!=='pass')||
    expected.some((id)=>!cases.some((r)=>r.id===id))) return 'unknown';
  const n=expected.length, m=e.counts;
  if(m.expected!==n||m.selected!==n||m.executed!==n||m.passed!==n||m.failed!==0||m.skipped!==0||m.unknown!==0) return 'unknown';
  return 'pass';
}
function aggregate(outcomes:Outcome[]):Outcome{
  if(outcomes.includes('blocked'))return 'blocked';
  if(outcomes.includes('fail'))return 'fail';
  if(outcomes.includes('unknown'))return 'unknown';
  if(!outcomes.length||outcomes.includes('not-run'))return 'not-run';
  return 'pass';
}
interface SlotAssessment {
  id:string;outcome:Outcome;expectedCases:number;verifiedCases:number;
  independentObservations:number;reportedObservations:number;conflict:boolean;independentFailure:boolean;
}
interface GateAssessment {id:string;priority:'required'|'advisory';outcome:Outcome;slots:SlotAssessment[]}
export interface TraceabilityMatrixV1 {
  schemaVersion:1;taskId:string;runId:string;planDigest:string;manifestDigest:string;candidate:string;
  changesTotal:number;changesTraced:number;untracedChangeIds:string[];
  gateResults:GateAssessment[];criteria:Array<{id:string;priority:'required'|'advisory';outcome:Outcome;changeIds:string[];gateIds:string[]}>;
  requiredOutcome:Outcome;assessmentDigest:string;
}
export function evaluateTraceability(input:Context,reported:readonly unknown[],
  independent:readonly IndependentEvidenceV1[],links?:IndependentChangeLinksV1):TraceabilityMatrixV1{
  const c=context(input),p=c.bundle.plan,spec=c.bundle.specification;
  if(reported.length>256||independent.length>256) return invalid();
  if(links&&(!attestedLinks.has(links)||links.manifestDigest!==c.manifest.manifestDigest||links.runId!==c.attempt.runId||links.attempt!==c.attempt.number))return invalid();
  const trace=links?.links??[];
  const untraced=c.manifest.changes.filter(x=>!trace.some(l=>l.changeId===x.id)).map(x=>x.id);
  const reports=new Map<string,EvidenceRefV1>(),trusted=new Map<string,IndependentEvidenceV1>();
  let conflictingId=false;
  for(const r of reported){
    const {e}=checkedEvidence(c,r),old=reports.get(e.id);
    if(old&&!same(e,old))conflictingId=true;
    else if(!old)reports.set(e.id,e);
  }
  for(const r of independent){
    if(!attestedEvidence.has(r)||r.manifestDigest!==c.manifest.manifestDigest)return invalid();
    const {e}=checkedEvidence(c,r.evidence),old=trusted.get(e.id);
    if((old&&!same(r,old))||(reports.has(e.id)&&!same(reports.get(e.id),e)))conflictingId=true;
    else if(!old)trusted.set(e.id,r);
  }
  const gateResults:GateAssessment[]=p.gates.map(g=>{
    const v=g.verification;
    if(!v||v.inventoryDigest!==deliveryDigest('evidence',{slots:v.slots}))
      return {id:g.id,priority:g.priority,outcome:'blocked',slots:[]};
    const slots:SlotAssessment[]=v.slots.map(slot=>{
      const observed=[...reports.values()].filter(e=>e.gateId===g.id&&e.slotId===slot.id);
      const verified=[...trusted.values()].filter(e=>e.evidence.gateId===g.id&&e.evidence.slotId===slot.id);
      const results=verified.map(r=>slotResult(r.evidence,slot.caseIds));
      const contradiction=new Set(results).size>1||
        (results.includes('pass')&&observed.some(e=>['fail','blocked','unknown','not-run'].includes(e.outcome)));
      const outcome:Outcome=conflictingId?'blocked':results.includes('fail')?'fail':contradiction?'blocked':
        verified.length?aggregate(results):observed.length?'unknown':'not-run';
      const verifiedCases=outcome==='pass'?slot.caseIds.length:
        new Set(verified.flatMap(r=>(r.evidence.caseResults??[]).filter(x=>x.outcome==='pass'||x.outcome==='fail').map(x=>x.id))).size;
      return {id:slot.id,outcome,expectedCases:slot.caseIds.length,verifiedCases,
        independentObservations:verified.length,reportedObservations:observed.length,conflict:contradiction||conflictingId,independentFailure:results.includes('fail')};
    });
    return {id:g.id,priority:g.priority,outcome:aggregate(slots.map(s=>s.outcome)),slots};
  });
  const criteria=spec.criteria.filter(x=>x.state==='active').map(x=>({
    id:x.id,priority:x.priority,changeIds:trace.filter(l=>l.criterionIds.includes(x.id)).map(l=>l.changeId),gateIds:x.gateIds,
    outcome:aggregate(x.gateIds.map(id=>gateResults.find(g=>g.id===id)?.outcome??'blocked')),
  }));
  const requiredOutcome:Outcome=untraced.length||conflictingId?'blocked':aggregate([
    ...gateResults.filter(g=>g.priority==='required').map(g=>g.outcome),
    ...criteria.filter(c=>c.priority==='required').map(c=>c.outcome),
  ]);
  const payload={schemaVersion:1 as const,taskId:p.taskId,runId:c.attempt.runId,planDigest:p.planDigest,
    manifestDigest:c.manifest.manifestDigest,candidate:c.manifest.candidate.hash,changesTotal:c.manifest.changes.length,
    changesTraced:c.manifest.changes.length-untraced.length,untracedChangeIds:untraced,gateResults,criteria,requiredOutcome};
  return freeze({...payload,assessmentDigest:deliveryDigest('evidence',{matrix:payload,
    linkDigest:links?.digest??null,independent:[...trusted.values()].map(x=>x.digest).sort(),
    reported:[...reports.values()].map(e=>deliveryDigest('evidence',e)).sort()})});
}

// In-process independent provenance check for the audit layer. No serialized
// attestation can recover this authority; re-corroboration must occur in a
// trusted boundary before a persistent observation can be used again.
export function checkCorroboratedEvidence(input:Context,item:IndependentEvidenceV1):EvidenceRefV1{
  const c=context(input);
  if(!attestedEvidence.has(item)||item.manifestDigest!==c.manifest.manifestDigest)return invalid();
  return checkedEvidence(c,item.evidence).e;
}
export function corroboratedSlotOutcome(input:Context,item:IndependentEvidenceV1):Outcome {
  const c=context(input),e=checkCorroboratedEvidence(input,item);
  const {slot}=checkedEvidence(c,e);
  return slotResult(e,slot.caseIds);
}

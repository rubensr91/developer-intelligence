import { z } from 'zod';
import { GitRevisionV1Schema, sha256, type GateDefinitionV1 } from './contracts';
import { actorRosterDigest, assertCatalogAdmission, assertManualRole, parseCatalog } from './catalog';
import { verifyManifest, type GitManifestV1 } from './git-manifest';
import {
  checkCorroboratedEvidence, corroboratedSlotOutcome, evaluateTraceability, type IndependentEvidenceV1, type IndependentChangeLinksV1,
} from './quality';
import type { ExecutionStateV1 } from './execution';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest, type VerifiedPlanBundleV1 } from './snapshots';

const id=(prefix:string)=>z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const refs=<T extends z.ZodType<string>>(item:T,min=0)=>z.array(item).min(min).max(256).refine(a=>new Set(a).size===a.length);
const utc=z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v=>Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);
const families=['scope','architecture','security','privacy','supply-chain','artifact','contract','rendering','persistence','performance'] as const;
const profiles=['all','frontend','backend','full-stack','mobile','data','platform','devops','documentation'] as const;
const risks=['ui','public-contract','persistence','security','privacy','dependencies','performance','infrastructure','visual','documentation-only'] as const;
export const AuditControlV1Schema=z.strictObject({
  id:id('CONTROL'),revision:z.number().int().min(1).max(1_000_000),family:z.enum(families),
  profiles:refs(z.enum(profiles),1),risks:refs(z.enum(risks)),
  gateId:id('GT'),slotId:id('SLOT'),caseIds:refs(id('CASE'),1),
  required:z.boolean(),allowsResidualRisk:z.boolean(),
}).refine(c=>!c.required||!c.allowsResidualRisk);
export const AuditCatalogV1Schema=z.strictObject({schemaVersion:z.literal(1),id:id('AUDITCAT'),
  revision:z.number().int().min(1).max(1_000_000),controls:z.array(AuditControlV1Schema).min(1).max(256)})
  .refine(c=>new Set(c.controls.map(x=>x.id)).size===c.controls.length);
export type AuditControlV1=z.infer<typeof AuditControlV1Schema>;
export type AuditCatalogV1=z.infer<typeof AuditCatalogV1Schema>;
const severity=z.enum(['critical','high','medium','low','info','unknown']);
const confidence=z.enum(['reported','suspected','corroborated','inconclusive']);
export const AuditFindingV1Schema=z.strictObject({
  schemaVersion:z.literal(1),id:id('FIND'),taskId:id('TASK'),runId:id('RUN'),attempt:z.number().int().min(1).max(100),
  specDigest:sha256,planDigest:sha256,policyDigest:sha256,manifestDigest:sha256,candidate:GitRevisionV1Schema,
  controlId:id('CONTROL'),caseId:id('CASE'),subjectRef:id('REF'),fingerprint:sha256,
  severity,confidence,potentialCritical:z.boolean(),
  impact:z.enum(['confidentiality','integrity','availability','privacy','contract','authorization','maintainability','reliability']),
  evidenceId:id('EV'),evidenceDigest:sha256,
});
export type AuditFindingV1=z.infer<typeof AuditFindingV1Schema>;
type Outcome='pass'|'fail'|'blocked'|'unknown'|'not-run';
type Disposition='reported'|'confirmed'|'false_positive'|'accepted_risk';
type Context={bundle:VerifiedPlanBundleV1;manifest:GitManifestV1;state:ExecutionStateV1};
type Trusted={catalog:unknown;roster:unknown};
const invalid=():never=>{throw new Error('Audit control or evidence mismatch');};
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const copy=(input:unknown)=>decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input),'utf8'));
function freeze<T>(value:T):T{if(value&&typeof value==='object'){for(const v of Object.values(value))freeze(v);Object.freeze(value);}return value;}
const isAuditGate=(g:GateDefinitionV1)=>['security','privacy','architecture'].includes(g.kind);
const controlFamilyGate=(c:AuditControlV1):GateDefinitionV1['kind']=>{
  if(c.family==='privacy'||c.family==='rendering')return 'privacy';
  if(c.family==='security'||c.family==='supply-chain')return 'security';
  return 'architecture';
};
export function auditOracleDigest(catalog:AuditCatalogV1,gateId:string):string{
  return deliveryDigest('evidence',{auditCatalog:catalog.id,revision:catalog.revision,controls:catalog.controls.filter(c=>c.gateId===gateId)});
}
export function findingFingerprint(controlId:string,caseId:string,subjectRef:string):string{
  return deliveryDigest('evidence',{auditFinding:{controlId,caseId,subjectRef}});
}
function auditContext(input:Context,trusted:Trusted,catalogInput:unknown){
  const b=assertCatalogAdmission(input.bundle,trusted.catalog);
  if(actorRosterDigest(trusted.roster)!==b.policy.actorRosterDigest)return invalid();
  const m=verifyManifest(b,input.manifest),s=input.state,a=s.attempts.at(-1),p=b.plan;
  if(!a||s.activeRunId!==a.runId||a.manifestDigest!==m.manifestDigest||!a.candidate||!same(a.candidate,m.candidate)||
    a.planDigest!==p.planDigest||s.binding.planDigest!==p.planDigest||s.binding.specDigest!==p.specDigest||
    s.binding.policyDigest!==p.policy.digest||!['audit_pending','auditing','review_required'].includes(s.phase))return invalid();
  const c=AuditCatalogV1Schema.safeParse(copy(catalogInput));
  if(!c.success)return invalid();
  const profile=parseCatalog(trusted.catalog).profiles.find(x=>x.id===p.profileId);
  if(!profile)return invalid();
  const chosen=c.data.controls.filter(x=>(x.profiles.includes('all')||x.profiles.includes(profile.kind))&&
    (!x.risks.length||x.risks.some(r=>b.policy.risks.includes(r))));
  const required=new Set<typeof families[number]>(['scope','architecture','security','privacy','supply-chain','artifact']);
  if(['frontend','backend','full-stack','mobile','data'].includes(profile.kind)||b.policy.risks.includes('public-contract'))required.add('contract');
  if(['frontend','full-stack','mobile'].includes(profile.kind)||b.policy.risks.includes('ui'))required.add('rendering');
  if(b.policy.risks.includes('persistence'))required.add('persistence');
  if(b.policy.risks.includes('performance'))required.add('performance');
  if([...required].some(f=>!chosen.some(x=>x.family===f&&x.required)))return invalid();
  for(const g of p.gates.filter(isAuditGate)){
    const controls=chosen.filter(x=>x.gateId===g.id);
    if(!g.verification||!controls.length||g.oracle.digest!==auditOracleDigest(c.data,g.id)||
       controls.some(x=>controlFamilyGate(x)!==g.kind||(x.required&&(g.priority!=='required'||!g.independentRequired))||
         (x.allowsResidualRisk&&g.priority==='required')))return invalid();
    for(const slot of g.verification.slots){
      const ids=controls.filter(x=>x.slotId===slot.id).flatMap(x=>x.caseIds);
      if(ids.length!==slot.caseIds.length||new Set(ids).size!==ids.length||slot.caseIds.some(i=>!ids.includes(i)))return invalid();
    }
  }
  if(chosen.some(x=>!p.gates.some(g=>isAuditGate(g)&&g.id===x.gateId&&g.verification?.slots.some(s=>s.id===x.slotId))))return invalid();
  return {context:{bundle:b,manifest:m,state:s},bundle:b,manifest:m,state:s,attempt:a,controls:chosen,catalog:c.data};
}
function checkedFinding(c:ReturnType<typeof auditContext>,input:unknown):AuditFindingV1{
  const f=AuditFindingV1Schema.safeParse(copy(input));if(!f.success)return invalid();
  const x=f.data,p=c.bundle.plan,control=c.controls.find(k=>k.id===x.controlId);
  if(x.taskId!==p.taskId||x.runId!==c.attempt.runId||x.attempt!==c.attempt.number||x.specDigest!==p.specDigest||
    x.planDigest!==p.planDigest||x.policyDigest!==p.policy.digest||x.manifestDigest!==c.manifest.manifestDigest||
    !same(x.candidate,c.manifest.candidate)||!control||!control.caseIds.includes(x.caseId)||
    x.fingerprint!==findingFingerprint(x.controlId,x.caseId,x.subjectRef))return invalid();
  return x;
}
function matchingEvidence(c:ReturnType<typeof auditContext>,f:AuditFindingV1,proof:IndependentEvidenceV1){
  const evidence=checkCorroboratedEvidence(c.context,proof);
  const control=c.controls.find(x=>x.id===f.controlId)!;
  if(evidence.gateId!==control.gateId||evidence.slotId!==control.slotId||
    !evidence.caseResults?.some(x=>x.id===f.caseId))return invalid();
  return evidence;
}
const confirmedTokens=new WeakSet<object>(),triageTokens=new WeakSet<object>();
export interface ConfirmedAuditFinding { readonly finding:AuditFindingV1;readonly source:'corroborated-local';readonly digest:string }
export function confirmAuditFinding(input:Context,trusted:Trusted,catalog:unknown,finding:unknown,proof:IndependentEvidenceV1):ConfirmedAuditFinding{
  const c=auditContext(input,trusted,catalog),f=checkedFinding(c,finding),e=matchingEvidence(c,f,proof);
  if(f.confidence!=='corroborated'||e.id!==f.evidenceId||deliveryDigest('evidence',e)!==f.evidenceDigest||
    !e.caseResults!.some(x=>x.id===f.caseId&&(x.outcome==='fail'||x.outcome==='blocked')))return invalid();
  const token=freeze({source:'corroborated-local' as const,finding:f,digest:deliveryDigest('evidence',{confirmedFinding:f,proof:proof.digest})});
  confirmedTokens.add(token);return token;
}
const decisionSchema=z.strictObject({actorId:id('ACTOR'),roleId:id('ROLE'),at:utc,decision:z.enum(['false_positive','accepted_risk']),
  reason:z.enum(['condition-refuted','bounded-residual-risk']),mitigationRef:id('REF').nullable(),expiresAt:utc.nullable(),
  responsibleActorId:id('ACTOR').nullable()});
export interface AuditDispositionV1 {
  readonly fingerprint:string;readonly findingDigest:string;readonly decision:'false_positive'|'accepted_risk';
  readonly actorId:string;readonly at:string;readonly reason:'condition-refuted'|'bounded-residual-risk';
  readonly mitigationRef:string|null;readonly expiresAt:string|null;readonly responsibleActorId:string|null;
  readonly evidenceDigest:string;readonly digest:string;
}
const severe=(f:AuditFindingV1)=>f.potentialCritical||['critical','high','unknown'].includes(f.severity);
export function ratifyAuditDisposition(input:Context,trusted:Trusted,catalog:unknown,finding:unknown,
  proof:IndependentEvidenceV1,localDecision:unknown):AuditDispositionV1{
  const c=auditContext(input,trusted,catalog),f=checkedFinding(c,finding),e=matchingEvidence(c,f,proof);
  const d=decisionSchema.safeParse(localDecision);if(!d.success)return invalid();
  const decision=d.data,control=c.controls.find(x=>x.id===f.controlId)!;
  const gate=c.bundle.plan.gates.find(g=>g.id===control.gateId)!;
  assertManualRole(c.bundle,trusted.catalog,trusted.roster,{actorId:decision.actorId,roleId:decision.roleId,action:'record-local-decision'});
  if(decision.actorId===proof.authority.actorId||decision.actorId===c.attempt.implementerActorId||decision.at<proof.authority.at)return invalid();
  if(decision.decision==='false_positive'){
    if(decision.reason!=='condition-refuted'||decision.expiresAt!==null||decision.mitigationRef!==null||decision.responsibleActorId!==null||
      corroboratedSlotOutcome(c.context,proof)!=='pass'||e.caseResults!.find(x=>x.id===f.caseId)?.outcome!=='pass')return invalid();
  }else if(decision.reason!=='bounded-residual-risk'||severe(f)||!control.allowsResidualRisk||control.required||gate.priority==='required'||
    !decision.expiresAt||decision.expiresAt<=decision.at||decision.expiresAt>c.bundle.plan.budget.expiresAt||
    !decision.mitigationRef||!decision.responsibleActorId||!(trusted.roster as Array<{id:string}>).some(a=>a.id===decision.responsibleActorId)||f.confidence!=='corroborated'||
    e.id!==f.evidenceId||deliveryDigest('evidence',e)!==f.evidenceDigest||
    e.caseResults!.find(x=>x.id===f.caseId)?.outcome!=='fail')return invalid();
  const payload={fingerprint:f.fingerprint,findingDigest:deliveryDigest('evidence',f),decision:decision.decision,
    actorId:decision.actorId,at:decision.at,reason:decision.reason,mitigationRef:decision.mitigationRef,
    expiresAt:decision.expiresAt,responsibleActorId:decision.responsibleActorId,evidenceDigest:proof.digest};
  const item=freeze({...payload,digest:deliveryDigest('evidence',{auditDisposition:payload})});triageTokens.add(item);return item;
}
const aggregate=(r:Outcome[]):Outcome=>r.includes('blocked')?'blocked':r.includes('fail')?'fail':r.includes('unknown')?'unknown':!r.length||r.includes('not-run')?'not-run':'pass';
export function evaluateIndependentAudit(input:Context,trusted:Trusted,catalog:unknown,independent:readonly IndependentEvidenceV1[],
  reported:readonly unknown[],confirmed:readonly ConfirmedAuditFinding[],dispositions:readonly AuditDispositionV1[],asOf:string){
  const c=auditContext(input,trusted,catalog);
  if(!utc.safeParse(asOf).success||[independent,reported,confirmed,dispositions].some(x=>x.length>256))return invalid();
  let conflict=false;
  const evidenceById=new Map<string,IndependentEvidenceV1>();
  for(const token of independent){
    const e=checkCorroboratedEvidence(c.context,token);
    const old=evidenceById.get(e.id);
    if(old&&old.digest!==token.digest)conflict=true;
    else if(!old)evidenceById.set(e.id,token);
  }
  const uniqueEvidence=[...evidenceById.values()];
  const evidence=uniqueEvidence.map(x=>x.evidence);
  const auditEvidence=evidence.filter(e=>c.bundle.plan.gates.some(g=>g.id===e.gateId&&isAuditGate(g)));
  const controls=c.controls.map(control=>{
    const gate=c.bundle.plan.gates.find(g=>g.id===control.gateId)!;
    const slot=gate.verification!.slots.find(x=>x.id===control.slotId)!;
    const observations=auditEvidence.filter(e=>e.gateId===gate.id&&e.slotId===slot.id);
    const results=control.caseIds.map(caseId=>{
      const outcomes=observations.map(e=>{
        const result=e.caseResults?.find(r=>r.id===caseId)?.outcome;
        if(!result)return 'unknown' as Outcome;
        if(result==='pass'&&(e.outcome!=='pass'||e.counts.expected!==slot.caseIds.length||e.counts.selected!==slot.caseIds.length||
          e.counts.executed!==slot.caseIds.length||e.counts.passed!==slot.caseIds.length||e.counts.failed!==0||e.counts.skipped!==0||e.counts.unknown!==0||
          e.caseResults?.length!==slot.caseIds.length||!e.artifactDigest))return 'unknown' as Outcome;
        return result;
      });
      return {id:caseId,outcome:outcomes.includes('fail')?'fail' as Outcome:new Set(outcomes).size>1?'blocked' as Outcome:aggregate(outcomes)};
    });
    return {id:control.id,family:control.family,required:control.required,outcome:aggregate(results.map(r=>r.outcome)),
      expected:control.caseIds.length,observed:results.filter(x=>x.outcome==='pass'||x.outcome==='fail').length,results};
  });
  const findings=new Map<string,{finding:AuditFindingV1;confirmed:boolean}>();
  for(const raw of reported){
    const f=checkedFinding(c,raw),old=findings.get(f.id);
    if(old&&!same(old.finding,f))conflict=true;else if(!old)findings.set(f.id,{finding:f,confirmed:false});
  }
  for(const token of confirmed){
    if(!confirmedTokens.has(token))return invalid();
    const f=checkedFinding(c,token.finding),old=findings.get(f.id);
    if(old&&!same(old.finding,f))conflict=true;else findings.set(f.id,{finding:f,confirmed:true});
  }
  const byFingerprint=new Set<string>();
  const entries=[...findings.values()].map(({finding:f,confirmed})=>{
    if(byFingerprint.has(f.fingerprint))conflict=true;byFingerprint.add(f.fingerprint);
    const candidates=dispositions.filter(d=>d.fingerprint===f.fingerprint);
    if(candidates.some(d=>!triageTokens.has(d)||d.findingDigest!==deliveryDigest('evidence',f))||new Set(candidates.map(d=>d.digest)).size>1)return invalid();
    const d=candidates[0],effect=d&&d.at<=asOf&&(!d.expiresAt||d.expiresAt>asOf)?d:undefined;
    let disposition:Disposition=confirmed?'confirmed':'reported';
    if(effect?.decision==='false_positive'&&!confirmed)disposition='false_positive';
    if(effect?.decision==='accepted_risk'&&confirmed)disposition='accepted_risk';
    const control=c.controls.find(x=>x.id===f.controlId)!;
    const blocking=disposition!=='false_positive'&&(severe(f)||
      (control.required&&(disposition==='reported'||disposition==='confirmed')));
    return {id:f.id,controlId:f.controlId,fingerprint:f.fingerprint,severity:f.severity,
      confidence:confirmed?'corroborated':(f.confidence==='corroborated'?'reported':f.confidence),
      disposition,blocking};
  });
  if(dispositions.some(d=>!triageTokens.has(d)||!byFingerprint.has(d.fingerprint)))return invalid();
  const blockingFindingIds=entries.filter(x=>x.blocking).map(x=>x.id);
  const requiredOutcome:Outcome=conflict||blockingFindingIds.length?'blocked':aggregate(controls.filter(x=>x.required).map(x=>x.outcome));
  const counts=<K extends string>(keys:readonly K[],getKey:(x:typeof entries[number])=>K)=>
    Object.fromEntries(keys.map(k=>[k,entries.filter(x=>getKey(x)===k).length]));
  const payload={schemaVersion:1,taskId:c.bundle.plan.taskId,runId:c.attempt.runId,planDigest:c.bundle.plan.planDigest,
    manifestDigest:c.manifest.manifestDigest,candidate:c.manifest.candidate.hash,controls,findings:entries,blockingFindingIds,requiredOutcome,
    severityCounts:counts(severity.options,x=>x.severity),confidenceCounts:counts(confidence.options,x=>x.confidence),
    dispositionCounts:counts(['reported','confirmed','false_positive','accepted_risk'] as const,x=>x.disposition)};
  return freeze({...payload,auditDigest:deliveryDigest('evidence',{audit:payload,catalog:c.catalog,
    evidence:uniqueEvidence.map(e=>e.digest).sort(),confirmed:[...new Set(confirmed.map(f=>f.digest))].sort(),
    dispositions:[...new Set(dispositions.map(d=>d.digest))].sort()})});
}
// A historical "fixed" record cannot alter the old observation and requires
// every mandatory gate on the exact NEW candidate, not an author's statement.
export function historicalAuditFix(previous:ConfirmedAuditFinding,current:Context,trusted:Trusted,catalog:unknown,
  independent:readonly IndependentEvidenceV1[],links:IndependentChangeLinksV1,reported:readonly unknown[],asOf:string){
  if(!confirmedTokens.has(previous))return invalid();
  const c=auditContext(current,trusted,catalog),f=previous.finding;
  if(f.taskId!==c.bundle.plan.taskId||f.planDigest!==c.bundle.plan.planDigest||same(f.candidate,c.manifest.candidate)||
    f.manifestDigest===c.manifest.manifestDigest)return invalid();
  const control=c.controls.find(x=>x.id===f.controlId);
  if(!control||!control.caseIds.includes(f.caseId))return invalid();
  const audit=evaluateIndependentAudit(current,trusted,catalog,independent,reported,[],[],asOf);
  const matrix=evaluateTraceability(current,[],independent,links);
  if(audit.requiredOutcome!=='pass'||matrix.requiredOutcome!=='pass'||!audit.controls.find(x=>x.id===f.controlId)?.results.some(x=>x.id===f.caseId&&x.outcome==='pass'))return invalid();
  const payload={status:'fixed' as const,fingerprint:f.fingerprint,priorFindingDigest:previous.digest,
    priorCandidate:f.candidate.hash,newCandidate:c.manifest.candidate.hash,
    auditDigest:audit.auditDigest,matrixDigest:matrix.assessmentDigest};
  return freeze({...payload,digest:deliveryDigest('evidence',{historicalFix:payload})});
}

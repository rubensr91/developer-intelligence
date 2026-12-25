import { z } from 'zod';
import { captureGitManifest } from './git-manifest';
import { buildDogfoodDraft, dogfoodCaseId, dogfoodChecks, dogfoodGateId, dogfoodRuntimes, dogfoodSlotId } from './dogfood';
import { checkedDogfoodTrace, observationDigest } from './dogfood-trace';
import { canonicalDeliveryJson, deliveryDigest, policySnapshot, sealPlan, type VerifiedPlanBundleV1 } from './snapshots';
import type { ExecutionStateV1 } from './execution';
import { corroborateChangeLinks, corroborateLocalEvidence, evaluateTraceability } from './quality';
import { actorRosterDigest, assertCatalogAdmission, assertManualRole, catalogDigest } from './catalog';
import type { EvidenceRefV1 } from './contracts';

const id=(prefix:string)=>z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const utc=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v);
const request=z.strictObject({trace:z.unknown(),authority:z.strictObject({actorId:id('ACTOR'),roleId:id('ROLE'),proofRef:id('REF'),at:utc}),
  selected:z.array(z.strictObject({check:z.enum(dogfoodChecks),runtime:z.enum(dogfoodRuntimes)})).min(1).max(24),confirmLinks:z.boolean()});
const invalid=():never=>{throw new Error('DI dogfood review requires distinct trusted local authority and exact binding');};
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
type Trusted={catalog:unknown;roster:unknown};

// This is a local verifier's explicit review of observed CI steps. It does
// not prove all functional cases merely because a CI step passed. The trusted
// plan must pin this specific oracle, inventory and real materialized revision.
// No review is persisted, no state transition or approval is made.
export function dogfoodReview(bundle:VerifiedPlanBundleV1,state:ExecutionStateV1,trusted:Trusted,checkout:string,input:unknown,confirm?:string){
  const r=request.parse(input),{current:c}=checkedDogfoodTrace(r.trace),p=bundle.plan,a=state.attempts.at(-1);
  if(!a||!state.planApproval||state.binding.planDigest!==p.planDigest||p.specDigest!==c.manifest.specDigest||p.taskId!==c.manifest.taskId||
    p.projectId!==c.manifest.projectId||!same(p.base,c.manifest.base)||!a.candidate||!same(a.candidate,c.manifest.candidate)||
    a.runId!==state.activeRunId||r.authority.actorId===a.implementerActorId||r.authority.actorId===state.planApproval.actorId||
    !['validation_pending','validating','audit_pending','auditing','review_required'].includes(state.phase)||Date.parse(r.authority.at)>Date.now()||
    new Set(r.selected.map(s=>s.check+':'+s.runtime)).size!==r.selected.length)return invalid();
  const actual=captureGitManifest(bundle,{id:p.projectId,checkout},c.manifest.candidate);
  if(a.manifestDigest!==actual.manifestDigest||!same(actual.changes,c.manifest.changes)||actual.baseTree!==c.manifest.baseTree||
    actual.candidateTree!==c.manifest.candidateTree)return invalid();
  const evidence:EvidenceRefV1[]=r.selected.map(s=>{
    const row=c.observations.find(o=>o.runtime===s.runtime),gate=p.gates.find(g=>g.id===dogfoodGateId(s.check)),
      declared=c.bundle.plan.gates.find(g=>g.id===dogfoodGateId(s.check)),slot=gate?.verification?.slots.find(v=>v.id===dogfoodSlotId(s.runtime));
    if(!row||!gate||!declared||!same(gate,declared)||!gate.verification||!slot||!same(slot.caseIds,[dogfoodCaseId]))return invalid();
    const action=['architecture','security','privacy'].includes(gate.kind)?'record-audit':'record-qa';
    assertManualRole(bundle,trusted.catalog,trusted.roster,{actorId:r.authority.actorId,roleId:r.authority.roleId,action});
    const outcome=row.checks[s.check],executed=outcome==='pass'||outcome==='fail'?1:0;
    const artifact=observationDigest(row),suffix=deliveryDigest('evidence',{artifact,gateId:gate.id,slotId:slot.id,actorId:r.authority.actorId,at:r.authority.at}).slice(0,40).toUpperCase();
    return {schemaVersion:1,taskId:p.taskId,projectId:p.projectId,runId:a.runId,attempt:a.number,specDigest:p.specDigest,planDigest:p.planDigest,
      policyDigest:p.policy.digest,base:{...p.base},candidate:{...actual.candidate},id:'EV-'+suffix,verificationId:'VER-'+suffix,gateId:gate.id,slotId:slot.id,
      criterionIds:[...slot.criterionIds],manifestDigest:actual.manifestDigest,recipeDigest:gate.recipe.digest,oracleDigest:gate.oracle.digest,
      environmentDigest:gate.verification.environmentDigest,fixtureDigest:gate.verification.fixtureDigest,inventoryDigest:gate.verification.inventoryDigest,
      claimedActorId:r.authority.actorId,claimedRoleId:r.authority.roleId,startedAt:r.authority.at,finishedAt:r.authority.at,durationMs:null,
      outcome,reason:outcome==='pass'?'completed':outcome==='fail'?'assertion-failed':outcome==='not-run'?'skipped':'missing-results',
      artifactDigest:artifact,localRef:r.authority.proofRef,counts:{expected:1,selected:1,executed,passed:outcome==='pass'?1:0,failed:outcome==='fail'?1:0,
        skipped:outcome==='not-run'?1:0,unknown:outcome==='unknown'?1:0},caseResults:[{id:dogfoodCaseId,outcome}]};
  });
  const context={bundle,manifest:actual,state};
  const digest=deliveryDigest('evidence',{review:{taskId:p.taskId,planDigest:p.planDigest,manifestDigest:actual.manifestDigest,
    stateVersion:state.stateVersion,authority:r.authority,evidenceDigests:evidence.map(e=>deliveryDigest('evidence',e)),confirmLinks:r.confirmLinks,
    links:r.confirmLinks?c.links:[]}});
  const preview={schemaVersion:1,taskId:p.taskId,planDigest:p.planDigest,manifestDigest:actual.manifestDigest,reviewDigest:digest,
    selected:r.selected,actorId:r.authority.actorId,roleId:r.authority.roleId,humanAcceptance:'not-recorded',executionAuthorized:false};
  if(confirm===undefined)return {...preview,status:'review-preview',independentQA:false};
  if(confirm!==digest)return invalid();
  // Only here does the explicitly confirmed local reviewer supply B1 tokens.
  // They are in-memory only; the matrix is an observation, not an approval.
  const proofs=evidence.map(e=>corroborateLocalEvidence(context,trusted,e,r.authority));
  const links=r.confirmLinks?corroborateChangeLinks(context,trusted,c.links,r.authority):undefined;
  const matrix=evaluateTraceability(context,evidence,proofs,links);
  return {...preview,status:'corroborated-ci-steps',matrix,independentQA:false,persisted:false};
}

// The operator supplies a policy and a profile from the protected catalogue.
// This produces an importable draft only, before any changes to the task;
// the ordinary private approval and ledger workflow is still mandatory.
export function prepareDogfoodTrustedDraft(input:unknown,trusted:Trusted){
  const r=z.strictObject({scope:z.unknown(),policy:z.unknown(),profileId:id('PROFILE'),roleIds:z.array(id('ROLE')).min(1).max(64)}).parse(input);
  const {scope,bundle:observed}=buildDogfoodDraft(r.scope);
  const {policy,digest}=policySnapshot(r.policy);
  if(!scope.trace||policy.projectId!==observed.plan.projectId||policy.catalogDigest!==catalogDigest(trusted.catalog)||
    policy.actorRosterDigest!==actorRosterDigest(trusted.roster)||Date.parse(policy.budget.expiresAt)<=Date.now()||
    observed.plan.gates.some(g=>!policy.gates.some(pg=>same(g,pg))))return invalid();
  const {planDigest:discard,...preimage}=observed.plan;void discard;
  const draft=sealPlan(observed.specification,policy,{...preimage,profileId:r.profileId,roleIds:r.roleIds,
    policy:{id:policy.id,revision:policy.revision,digest},budget:policy.budget,gates:policy.gates,
    scope:{...preimage.scope,excludedPrefixes:policy.scope.excludedPrefixes}});
  return assertCatalogAdmission(draft,trusted.catalog);
}

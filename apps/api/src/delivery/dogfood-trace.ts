import { z } from 'zod';
import { buildDogfoodDraft, declaredChangeLinks, dogfoodChecks, dogfoodGateId, dogfoodRuntimes } from './dogfood';
import { GitRevisionV1Schema } from './contracts';
import { verifyManifest } from './git-manifest';
import { canonicalDeliveryJson, deliveryDigest } from './snapshots';

const digest=z.string().regex(/^[a-f0-9]{64}$/);
const sha=z.string().regex(/^[a-f0-9]{40}$/);
const outcome=z.enum(['pass','fail','not-run','unknown']);
const checks=z.strictObject({secrets:outcome,scope:outcome,lint:outcome,test:outcome,build:outcome,postgres:outcome,smoke:outcome,browser:outcome});
const result=z.strictObject({schemaVersion:z.literal(1),source:z.literal('github-actions-step-outcomes'),
  revision:z.strictObject({base:sha,head:sha,candidate:sha}),taskId:z.string().regex(/^TASK-DI-[1-9][0-9]{0,8}$/),manifestDigest:digest,
  specDigest:digest,planDigest:digest,scopeAuthority:z.literal('candidate-declared-not-approved'),checks,overall:z.enum(['pass','fail','incomplete']),
  runtime:z.enum(dogfoodRuntimes),usage:z.strictObject({tokens:z.null(),costUsd:z.null(),coverage:z.literal('none')}),
  independentQA:z.literal(false),executionAuthorized:z.literal(false),acceptance:z.literal('not-recorded')});
export type DogfoodObservation=z.infer<typeof result>;
const manifestEnvelope=z.strictObject({schemaVersion:z.literal(1),status:z.literal('checked'),source:z.literal('materialized-git'),head:GitRevisionV1Schema,
  scope:z.unknown(),manifest:z.unknown(),draftPlan:z.unknown(),declaredLinks:z.unknown(),scopeAuthority:z.literal('candidate-declared-not-approved'),
  independentQA:z.literal(false),executionAuthorized:z.literal(false),acceptance:z.literal('not-recorded')});
const round=z.strictObject({manifest:z.unknown(),observations:z.array(z.unknown()).max(24)});
const inputSchema=round.extend({prior:z.array(round).max(8).optional()});
const invalid=():never=>{throw new Error('Invalid or conflicting DI trace observation');};
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const overall=(v:DogfoodObservation['checks'])=>Object.values(v).includes('fail')?'fail':Object.values(v).every(s=>s==='pass')?'pass':'incomplete';
export const observationDigest=(o:DogfoodObservation)=>deliveryDigest('evidence',{ciObservation:o});

function verifyRound(input:z.infer<typeof round>){
  const outer=manifestEnvelope.parse(input.manifest),{scope,bundle}=buildDogfoodDraft(outer.scope);
  if(!scope.trace||!same(bundle,outer.draftPlan))return invalid();
  const manifest=verifyManifest(bundle,outer.manifest);
  if(outer.head.algorithm!==manifest.candidate.algorithm||manifest.base.algorithm!=='sha1')return invalid();
  const links=declaredChangeLinks(scope,manifest);
  if(!same(links,outer.declaredLinks))return invalid();
  const observations=new Map<string,DogfoodObservation>();
  for(const raw of input.observations){
    const row=result.parse(raw);
    if(row.taskId!==manifest.taskId||row.manifestDigest!==manifest.manifestDigest||row.specDigest!==manifest.specDigest||
      row.planDigest!==manifest.planDigest||row.revision.base!==manifest.base.hash||row.revision.head!==outer.head.hash||
      row.revision.candidate!==manifest.candidate.hash||row.overall!==overall(row.checks))return invalid();
    const previous=observations.get(row.runtime);if(previous&&!same(previous,row))return invalid();
    observations.set(row.runtime,row);
  }
  return {scope,bundle,manifest,head:outer.head,links,observations:[...observations.values()].sort((a,b)=>a.runtime.localeCompare(b.runtime))};
}

export function checkedDogfoodTrace(input:unknown){
  const data=inputSchema.parse(input);
  const current=verifyRound({manifest:data.manifest,observations:data.observations});
  const candidates=new Set([current.manifest.candidate.hash]);
  const prior=(data.prior??[]).map(p=>{
    const verified=verifyRound(p);
    if(verified.manifest.taskId!==current.manifest.taskId||verified.manifest.planDigest!==current.manifest.planDigest||
      verified.manifest.specDigest!==current.manifest.specDigest||verified.manifest.base.hash!==current.manifest.base.hash||
      candidates.has(verified.manifest.candidate.hash))return invalid();
    candidates.add(verified.manifest.candidate.hash);
    return verified;
  });
  return {current,prior};
}
type ObservedOutcome='pass'|'fail'|'incomplete';
function aggregate(rows:readonly ('pass'|'fail'|'unknown'|'not-run'|'incomplete')[]):ObservedOutcome{
  return rows.includes('fail')?'fail':rows.length>0&&rows.every(r=>r==='pass')?'pass':'incomplete';
}
export function dogfoodTraceReport(input:unknown){
  const {current:c,prior}=checkedDogfoodTrace(input);
  const byRuntime=new Map(c.observations.map(o=>[o.runtime,o]));
  const gates=dogfoodChecks.map(check=>{
    const runtimes=dogfoodRuntimes.map(runtime=>({runtime,outcome:byRuntime.get(runtime)?.checks[check]??'not-run',
      observationDigest:byRuntime.has(runtime)?observationDigest(byRuntime.get(runtime)!):null}));
    return {gateId:dogfoodGateId(check),check,runtimes,observedOutcome:aggregate(runtimes.map(r=>r.outcome)),
      independentOutcome:'not-corroborated',verifiedCases:null};
  });
  const criteria=c.bundle.specification.criteria.map(criterion=>({
    id:criterion.id,requirementIds:[...criterion.requirementIds],expected:criterion.expected,gateIds:[...criterion.gateIds],
    changeIds:c.links.filter(l=>l.criterionIds.includes(criterion.id)).map(l=>l.changeId),
    observedGateOutcome:aggregate(criterion.gateIds.map(id=>gates.find(g=>g.gateId===id)?.observedOutcome??'not-run')),
    acceptance:'not-recorded',verifiedCases:null
  }));
  return {schemaVersion:1,source:'declared-trace-and-ci-observations',taskId:c.manifest.taskId,base:c.manifest.base.hash,
    candidate:c.manifest.candidate.hash,head:c.head.hash,specDigest:c.manifest.specDigest,planDigest:c.manifest.planDigest,manifestDigest:c.manifest.manifestDigest,
    scopeAuthority:'candidate-declared-not-approved',requirements:c.bundle.specification.requirements.map(r=>({id:r.id,statement:r.statement})),
    changes:c.manifest.changes.map(m=>({id:m.id,path:m.path,status:m.status,criterionIds:c.links.find(l=>l.changeId===m.id)?.criterionIds??[]})),
    criteria,gates,coverage:{expectedRuntimes:dogfoodRuntimes.length,observedRuntimes:c.observations.length,declaredChanges:c.links.length,
      independentVerifiedCases:null},observedOutcome:aggregate(gates.map(g=>g.observedOutcome)),
    rework:{observedCandidates:prior.length+1,observedPriorFailures:prior.some(p=>p.observations.length)?prior.filter(p=>p.observations.some(row=>row.overall==='fail')).length:null,coverage:prior.some(p=>p.observations.length)?'partial':'none'},
    usage:{tokens:null,costUsd:null,coverage:'none'},independentQA:false,executionAuthorized:false,humanAcceptance:'not-recorded'};
}

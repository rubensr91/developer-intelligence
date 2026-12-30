import { z } from 'zod';
import { captureGitManifest, readDogfoodDeclaration, type GitManifestV1 } from './git-manifest';
import { GitRevisionV1Schema, RelativePrefixV1Schema, type GateDefinitionV1, type SpecificationV1 } from './contracts';
import { deliveryDigest, policySnapshot, sealPlan, specificationSnapshot, type PolicySnapshotV1 } from './snapshots';
import { withinPrefix } from './policy-scope';
import { legacyScopePath, independentScopeTask, isScopeNamespace, isScopePath, validScopeChange } from './dogfood-scope-path.js';

const rootPrefixes=['.github','.gitignore','AGENTS.md','LICENSE','README.md','apps','compose.yaml','docs','fixtures','package.json','packages','pnpm-lock.yaml','pnpm-workspace.yaml','templates'];
const prefixes=z.array(RelativePrefixV1Schema).min(1).max(128).refine(a=>new Set(a).size===a.length);
export const dogfoodChecks=['secrets','scope','lint','test','build','postgres','smoke','browser'] as const;
export type DogfoodCheckName=typeof dogfoodChecks[number];
export const dogfoodRuntimes=['22.22.3','24.24.0','26.15.1'] as const;
const checkName=z.enum(dogfoodChecks);
const note=z.string().min(1).max(400);
const id=(prefix:string)=>z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const traceSchema=z.strictObject({revision:z.literal(1),objective:note,requirements:z.array(z.strictObject({id:id('REQ'),statement:note,
  criteria:z.array(z.strictObject({id:id('AC'),expected:note,checks:z.array(checkName).min(1).max(8).refine(a=>new Set(a).size===a.length),paths:prefixes})).min(1).max(16)})).min(1).max(16)});
const declaration=z.strictObject({schemaVersion:z.literal(1),taskId:z.string().regex(/^TASK-DI-[1-9][0-9]{0,8}$/),base:GitRevisionV1Schema,
  allowedPrefixes:prefixes,sensitivePrefixes:z.array(RelativePrefixV1Schema).max(128).refine(a=>new Set(a).size===a.length),trace:traceSchema.optional()});
export type DogfoodDeclaration=z.infer<typeof declaration>;
const invalid=():never=>{throw new Error('Invalid DI dogfood declaration or candidate');};
const revision=(hash:string)=>GitRevisionV1Schema.parse({algorithm:hash.length===40?'sha1':'sha256',hash});
export const dogfoodGateId=(name:DogfoodCheckName)=>'GT-'+name.toUpperCase();
export const dogfoodSlotId=(runtime:typeof dogfoodRuntimes[number])=>'SLOT-NODE'+runtime.split('.')[0];
export const dogfoodCaseId='CASE-CI-OUTCOME';
const kinds:Record<DogfoodCheckName,GateDefinitionV1['kind']>={secrets:'security',scope:'integrity',lint:'lint',test:'unit',build:'build',postgres:'integration',smoke:'contract',browser:'e2e'};

// Non-admissible, read-only snapshot for integrity observation. The identities
// describe the check, not real actors and not a catalogue with approvals.
// An expired zero-budget plan cannot be used to authorize agent work.
function declaredScopePath(scope:DogfoodDeclaration):string {
  const paths=scope.allowedPrefixes.filter(isScopeNamespace);
  if(paths.length!==1||!isScopePath(paths[0])||
    (paths[0]!==legacyScopePath&&independentScopeTask(paths[0])!==scope.taskId))return invalid();
  return paths[0];
}
function requireScopeChange(scope:DogfoodDeclaration,manifest:GitManifestV1):void {
  const path=declaredScopePath(scope);
  const changes=manifest.changes.filter(c=>isScopeNamespace(c.path));
  if(changes.length!==1||changes[0].path!==path||!validScopeChange(path,changes[0].status))return invalid();
}
export function buildDogfoodDraft(input:unknown){
  const scope=declaration.parse(input),base=scope.base,scopeFile=declaredScopePath(scope);
  if(scope.allowedPrefixes.some(p=>!rootPrefixes.some(r=>withinPrefix(p,r)))||
    scope.sensitivePrefixes.some(p=>!rootPrefixes.some(r=>withinPrefix(p,r))||!scope.allowedPrefixes.some(a=>withinPrefix(p,a)||withinPrefix(a,p))))return invalid();
  const projectId='PROJECT-DI',roleId='ROLE-DOGFOOD',profileId='PROFILE-DOGFOOD';
  const descriptor={schemaVersion:1,check:'git-manifest-real-candidate',scopeFile,authority:'none',rootPrefixes};
  const recipe=deliveryDigest('evidence',{recipe:descriptor});
  const oracle=deliveryDigest('evidence',{oracle:'exact materialized candidate, clean regular tree, declared scope'});
  const gate:GateDefinitionV1={id:'GT-INTEGRITY',kind:'integrity',priority:'required',global:false,criterionIds:['AC-SCOPE'],
    independentRequired:true,recipe:{id:'RECIPE-DOGFOOD',revision:1,digest:recipe},oracle:{id:'ORACLE-DOGFOOD',revision:1,digest:oracle},
    slotIds:['SLOT-SCOPE'],expected:'Git manifest captured within declared scope',limitMs:30000};
  let gates=[gate];
  let spec:SpecificationV1={schemaVersion:1,taskId:scope.taskId,projectId,specVersion:1,previousSpecDigest:null,
    objective:'Observe DI repository change against its declared scope',
    requirements:[{id:'REQ-SCOPE',kind:'maintenance',statement:'Changed paths must stay inside the declared scope',rationale:'Trace changes to the task',priority:'required',state:'active'}],
    criteria:[{id:'AC-SCOPE',requirementIds:['REQ-SCOPE'],priority:'required',state:'active',context:'Exact local Git candidate',
      stimulus:'Capture Git manifest',expected:'All changed paths permitted',boundary:'No authorization or independent QA claim',contractIds:[],
      gateIds:[gate.id],method:'automated',oracleId:gate.oracle.id,measure:null}],contracts:[],assumptions:[],openQuestions:[],
    deliverables:[{id:'DEL-MANIFEST',description:'Candidate Git manifest'}],exclusions:['Agent execution','Human approval','Independent validation','Model billing']};
  if(scope.trace){
    const reqs=scope.trace.requirements,criteria=reqs.flatMap(r=>r.criteria);
    if(criteria.length>64||new Set(reqs.map(r=>r.id)).size!==reqs.length||new Set(criteria.map(c=>c.id)).size!==criteria.length||
      criteria.some(c=>c.paths.some(p=>!scope.allowedPrefixes.some(a=>withinPrefix(p,a))))||
      scope.allowedPrefixes.some(a=>!criteria.some(c=>c.paths.some(p=>withinPrefix(a,p)))))return invalid();
    gates=dogfoodChecks.map(name=>{
      const criterionIds=criteria.filter(c=>c.checks.includes(name)).map(c=>c.id);
      const slots=dogfoodRuntimes.map(runtime=>({id:dogfoodSlotId(runtime),criterionIds:[...criterionIds],caseIds:[dogfoodCaseId]}));
      const g:GateDefinitionV1={id:dogfoodGateId(name),kind:kinds[name],priority:'required',global:!criterionIds.length,criterionIds,
        independentRequired:true,recipe:{id:'RECIPE-'+name.toUpperCase(),revision:1,digest:deliveryDigest('evidence',{recipe:'github-actions-step-outcome',check:name,version:1})},
        oracle:{id:'ORACLE-'+name.toUpperCase(),revision:1,digest:deliveryDigest('evidence',{oracle:'observed CI step success',check:name,version:1})},
        slotIds:slots.map(s=>s.id),expected:'Observe runner step outcome; independent criterion review remains separate',limitMs:30000,
        verification:{environmentDigest:deliveryDigest('evidence',{matrix:dogfoodRuntimes}),fixtureDigest:deliveryDigest('evidence',{subject:'materialized-candidate'}),
          inventoryDigest:deliveryDigest('evidence',{slots}),slots}};
      return g;
    });
    spec={...spec,objective:scope.trace.objective,requirements:reqs.map(r=>({id:r.id,kind:'maintenance',statement:r.statement,rationale:'Declared task acceptance',priority:'required',state:'active'})),
      criteria:reqs.flatMap(r=>r.criteria.map(c=>({id:c.id,requirementIds:[r.id],priority:'required',state:'active',context:'Exact local Git candidate',
        stimulus:'Inspect declared paths, observed CI checks and independent evidence',expected:c.expected,boundary:'Observed CI is not independent criterion acceptance',
        contractIds:['CT-TRACE'],gateIds:c.checks.map(dogfoodGateId),method:'automated',oracleId:'ORACLE-'+c.checks[0].toUpperCase(),measure:null}))),
      contracts:[{id:'CT-TRACE',kind:'other',revision:1,contentDigest:deliveryDigest('spec',{trace:scope.trace}),localRef:'REF-DECLARED-TRACE',constraints:['Paths and checks are declared before changes']}],
      deliverables:[{id:'DEL-MANIFEST',description:'Candidate Git manifest and criterion report'}]};
  }
  const budget={maxAttempts:1,maxVerificationsPerCandidate:1,maxInfrastructureRepeats:0,maxTaskWallMs:1,maxAttemptWallMs:1,
    expiresAt:'1970-01-01T00:00:00.000Z',maxTokens:0,maxRequests:0,maxCostMicroUsd:0,maxActiveSlots:1 as const,maxDepth:0,maxFanOut:0};
  const policy:PolicySnapshotV1={schemaVersion:1,id:'POLICY-DOGFOOD',revision:1,mode:'manual',projectId,
    scope:{allowedPrefixes:rootPrefixes,excludedPrefixes:[],sensitivePrefixes:[...scope.sensitivePrefixes],approvedSensitivePrefixes:[...scope.sensitivePrefixes]},
    risks:[],catalogDigest:deliveryDigest('policy',{readOnlyCheck:descriptor}),actorRosterDigest:deliveryDigest('policy',{authority:'none'}),
    allowedProfileIds:[profileId],allowedRoleIds:[roleId],
    roleScopes:[{roleId,readPrefixes:[...scope.allowedPrefixes],writePrefixes:[...scope.allowedPrefixes]}],gates,mandatoryGateIds:gates.map(g=>g.id),budget};
  const bundle=sealPlan(spec,policy,{schemaVersion:1,taskId:scope.taskId,projectId,specVersion:1,specDigest:specificationSnapshot(spec).digest,
    policy:{id:policy.id,revision:1,digest:policySnapshot(policy).digest},base,mode:'manual',scope:{allowedPrefixes:scope.allowedPrefixes,
      excludedPrefixes:[],deliverableIds:['DEL-MANIFEST'],preserve:[]},profileId,roleIds:[roleId],gates,budget});
  return {scope,bundle,scopeFile};
}
export function declaredChangeLinks(scope:DogfoodDeclaration,manifest:GitManifestV1){
  requireScopeChange(scope,manifest);
  if(!scope.trace)return [];
  const criteria=scope.trace.requirements.flatMap(r=>r.criteria);
  const links=manifest.changes.map(c=>({changeId:c.id,criterionIds:criteria.filter(cr=>cr.paths.some(p=>withinPrefix(c.path,p))).map(cr=>cr.id),deliverableIds:['DEL-MANIFEST']}));
  if(links.some(l=>!l.criterionIds.length))return invalid();
  return links;
}

export function dogfoodCheck(checkout:string,baseHash:string,candidateHash:string,headHash:string){
  const base=revision(baseHash),candidate=revision(candidateHash),head=revision(headHash);
  const selected=readDogfoodDeclaration(checkout,base,candidate,head);
  const {scope,bundle,scopeFile}=buildDogfoodDraft(selected.declaration);
  if(selected.path!==scopeFile||scope.base.hash!==base.hash||scope.base.algorithm!==base.algorithm)return invalid();
  const manifest=captureGitManifest(bundle,{id:bundle.plan.projectId,checkout},candidate);
  const links=declaredChangeLinks(scope,manifest);
  return {schemaVersion:1,status:'checked',source:'materialized-git',head,scope,manifest,
    ...(scope.trace?{draftPlan:bundle,declaredLinks:links}:{}),
    scopeAuthority:'candidate-declared-not-approved',independentQA:false,executionAuthorized:false,acceptance:'not-recorded'};
}

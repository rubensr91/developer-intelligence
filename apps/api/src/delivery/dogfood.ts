import { z } from 'zod';
import { captureGitManifest, readDogfoodDeclaration } from './git-manifest';
import { GitRevisionV1Schema, RelativePrefixV1Schema, type GateDefinitionV1, type SpecificationV1 } from './contracts';
import { deliveryDigest, policySnapshot, sealPlan, specificationSnapshot, type PolicySnapshotV1 } from './snapshots';
import { withinPrefix } from './policy-scope';

const rootPrefixes=['.github','.gitignore','AGENTS.md','LICENSE','README.md','apps','compose.yaml','docs','fixtures','package.json','packages','pnpm-lock.yaml','pnpm-workspace.yaml','templates'];
const scopeFile='.github/di-change-scope.json';
const prefixes=z.array(RelativePrefixV1Schema).min(1).max(128).refine(a=>new Set(a).size===a.length);
const declaration=z.strictObject({schemaVersion:z.literal(1),taskId:z.string().regex(/^TASK-DI-[1-9][0-9]{0,8}$/),base:GitRevisionV1Schema,
  allowedPrefixes:prefixes,sensitivePrefixes:z.array(RelativePrefixV1Schema).max(128).refine(a=>new Set(a).size===a.length)});
const invalid=():never=>{throw new Error('Invalid DI dogfood declaration or candidate');};
const revision=(hash:string)=>GitRevisionV1Schema.parse({algorithm:hash.length===40?'sha1':'sha256',hash});

// Non-admissible, read-only snapshot for integrity observation. The identities
// below describe the check, not real actors and not a catalogue with approvals.
// An expired zero-budget plan cannot be used to authorize agent work.
export function dogfoodCheck(checkout:string,baseHash:string,candidateHash:string,headHash:string){
  const base=revision(baseHash),candidate=revision(candidateHash),head=revision(headHash);
  const scope=declaration.parse(readDogfoodDeclaration(checkout,base,candidate,head));
  if(scope.base.hash!==base.hash||scope.base.algorithm!==base.algorithm||!scope.allowedPrefixes.includes(scopeFile)||
    scope.allowedPrefixes.some(p=>!rootPrefixes.some(r=>withinPrefix(p,r)))||
    scope.sensitivePrefixes.some(p=>!rootPrefixes.some(r=>withinPrefix(p,r))||!scope.allowedPrefixes.some(a=>withinPrefix(p,a)||withinPrefix(a,p))))return invalid();
  const projectId='PROJECT-DI',roleId='ROLE-DOGFOOD',profileId='PROFILE-DOGFOOD';
  const descriptor={schemaVersion:1,check:'git-manifest-real-candidate',scopeFile,authority:'none',rootPrefixes};
  const recipe=deliveryDigest('evidence',{recipe:descriptor});
  const oracle=deliveryDigest('evidence',{oracle:'exact materialized candidate, clean regular tree, declared scope'});
  const gate:GateDefinitionV1={id:'GT-INTEGRITY',kind:'integrity',priority:'required',global:false,criterionIds:['AC-SCOPE'],
    independentRequired:true,recipe:{id:'RECIPE-DOGFOOD',revision:1,digest:recipe},oracle:{id:'ORACLE-DOGFOOD',revision:1,digest:oracle},
    slotIds:['SLOT-SCOPE'],expected:'Git manifest captured within declared scope',limitMs:30000};
  const spec:SpecificationV1={schemaVersion:1,taskId:scope.taskId,projectId,specVersion:1,previousSpecDigest:null,
    objective:'Observe DI repository change against its declared scope',
    requirements:[{id:'REQ-SCOPE',kind:'maintenance',statement:'Changed paths must stay inside the declared scope',rationale:'Trace changes to the task',priority:'required',state:'active'}],
    criteria:[{id:'AC-SCOPE',requirementIds:['REQ-SCOPE'],priority:'required',state:'active',context:'Exact local Git candidate',
      stimulus:'Capture Git manifest',expected:'All changed paths permitted',boundary:'No authorization or independent QA claim',contractIds:[],
      gateIds:[gate.id],method:'automated',oracleId:gate.oracle.id,measure:null}],contracts:[],assumptions:[],openQuestions:[],
    deliverables:[{id:'DEL-MANIFEST',description:'Candidate Git manifest'}],exclusions:['Agent execution','Human approval','Independent validation','Model billing']};
  const budget={maxAttempts:1,maxVerificationsPerCandidate:1,maxInfrastructureRepeats:0,maxTaskWallMs:1,maxAttemptWallMs:1,
    expiresAt:'1970-01-01T00:00:00.000Z',maxTokens:0,maxRequests:0,maxCostMicroUsd:0,maxActiveSlots:1 as const,maxDepth:0,maxFanOut:0};
  const policy:PolicySnapshotV1={schemaVersion:1,id:'POLICY-DOGFOOD',revision:1,mode:'manual',projectId,
    scope:{allowedPrefixes:rootPrefixes,excludedPrefixes:[],sensitivePrefixes:[...scope.sensitivePrefixes],approvedSensitivePrefixes:[...scope.sensitivePrefixes]},
    risks:[],catalogDigest:deliveryDigest('policy',{readOnlyCheck:descriptor}),actorRosterDigest:deliveryDigest('policy',{authority:'none'}),
    allowedProfileIds:[profileId],allowedRoleIds:[roleId],
    roleScopes:[{roleId,readPrefixes:[...scope.allowedPrefixes],writePrefixes:[...scope.allowedPrefixes]}],
    gates:[gate],mandatoryGateIds:[gate.id],budget};
  const bundle=sealPlan(spec,policy,{schemaVersion:1,taskId:scope.taskId,projectId,specVersion:1,specDigest:specificationSnapshot(spec).digest,
    policy:{id:policy.id,revision:1,digest:policySnapshot(policy).digest},base,mode:'manual',scope:{allowedPrefixes:scope.allowedPrefixes,
      excludedPrefixes:[],deliverableIds:['DEL-MANIFEST'],preserve:[]},profileId,roleIds:[roleId],gates:[gate],budget});
  const manifest=captureGitManifest(bundle,{id:projectId,checkout},candidate);
  // A new task has to declare its scope in this very change, not inherit an
  // old task's declaration. On merge, the same declaration is checked again.
  if(!manifest.changes.some(c=>c.path===scopeFile&&c.status!=='D'))return invalid();
  return {schemaVersion:1,status:'checked',source:'materialized-git',head,scope,manifest,
    scopeAuthority:'candidate-declared-not-approved',independentQA:false,executionAuthorized:false,acceptance:'not-recorded'};
}

import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { z } from 'zod';
import { dogfoodCheck, dogfoodChecks, dogfoodRuntimes } from './dogfood';

// This verifies consistency, not provider authenticity or permission to merge.
// Use the SAME installed CI path classifier, never a caller-selected policy.
type ProfileSelector=(input:{event:'pull_request';runtime:string;sameRepo:'true'|'false';base:string;candidate:string;readPaths:()=>string[]})=>'full'|'context'|'compatibility'|'quota'|'cli'|'application';
function installedProfile(){
  return createRequire(__filename)(resolve(__dirname,'../../../../.github/scripts/di-ci-profile.mjs')) as {selectCiProfile:ProfileSelector;validQuotaPathChange:(path:string,status:string)=>boolean;validCliPathChange:(path:string,status:string)=>boolean;validApplicationPathChange:(path:string,status:string)=>boolean;requiresCliCompatibility:(paths:string[])=>boolean};
}
const sha=z.string().regex(/^[a-f0-9]{40}$/);
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const positive=z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const instant=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v);
const status=z.enum(['pass','fail','not-run','unknown']);
const conclusion=z.enum(['success','failure','cancelled','timed-out','unknown']).nullable();
const profile=z.enum(['full','context','compatibility','quota','cli','application']);
const stepNames=[...dogfoodChecks,'profile','profileContract','context','quota','cli','application','trace','artifact'] as const;
const steps=z.strictObject({secrets:status,scope:status,lint:status,test:status,build:status,postgres:status,smoke:status,browser:status,
  profile:status,profileContract:status,context:status,quota:status.default('not-run'),cli:status.default('not-run'),application:status.default('not-run'),trace:status,artifact:status});
const refs=z.strictObject({repositoryId:positive,headRepositoryId:positive,pr:positive,baseRef:z.literal('develop'),
  develop:sha,prBase:sha,head:sha,candidate:sha,at:instant,state:z.enum(['open','closed']),draft:z.boolean(),mergeable:z.boolean().nullable(),
  reviews:z.enum(['clear','blocked','unknown'])});
const job=z.strictObject({runtime:z.enum(dogfoodRuntimes),profile,runAttempt:positive,conclusion,steps,
  artifact:z.strictObject({name:z.string().max(128),expired:z.boolean()}).nullable()});
const cliOs=z.enum(['ubuntu-latest','windows-latest','macos-latest']);
// The caller may report a selective retry from the latest provider inventory.
// A checkout claim is deliberately bound to every job/run/ref, not evidence
// of provider authentication. Only the separate portable CLI workflow uses it.
const cliCheckout=z.strictObject({source:z.literal('github-actions-checkout-log'),jobId:positive,repositoryId:positive,
  runId:positive,runAttempt:positive,base:sha,head:sha,candidate:sha});
const cliJob=z.strictObject({os:cliOs,runAttempt:positive,conclusion,contract:status,pack:status,checkout:cliCheckout.optional()});
const cliRunSchema=z.strictObject({repositoryId:positive,pr:positive,id:positive,attempt:positive,workflow:z.literal('CLI compatibility'),
  base:sha,head:sha,candidate:sha,status:z.enum(['pending','completed']),conclusion,inventoryComplete:z.boolean(),jobs:z.array(cliJob).max(3)});
const inputSchema=z.strictObject({schemaVersion:z.literal(1),first:refs,last:refs,cliRun:cliRunSchema.optional(),run:z.strictObject({repositoryId:positive,pr:positive,id:positive,attempt:positive,
  base:sha,head:sha,candidate:sha,manifestDigest:digest.nullable(),status:z.enum(['pending','completed']),conclusion,inventoryComplete:z.boolean(),jobs:z.array(job).max(dogfoodRuntimes.length)})});

type Reason='invalid-input'|'refs-unavailable'|'stale-base'|'stale-head'|'stale-candidate'|'review-blocked'|'ci-pending'|'ci-failed'|'ci-incomplete'|'scope-unverified'|'profile-mismatch'|'consistent-reported-only';
function result(reason:Reason, pr:number|null, scopeChecked=false, observedJobs=0) {
  return {schemaVersion:1,mode:'read-only-merge-readiness',status:reason,pr,scopeChecked,observedJobs,expectedJobs:dogfoodRuntimes.length,
    trust:'caller-declared-unverified',providerAuthenticated:false,atomicBaseGuard:false,mergeAuthorized:false,executionAuthorized:false,networkUsed:false,modelCalls:0} as const;
}

/** Compare two provider ref observations with the exact materialized local PR
 * candidate and declared CI steps. Stale/unknown is never treated as green.
 * This cannot prevent another merge after the final snapshot; no mutations. */
export function assessMergeReadiness(checkout:string, raw:unknown, now=Date.now()) {
  const parsed=inputSchema.safeParse(raw);
  if(!parsed.success||!Number.isFinite(now))return result('invalid-input',null);
  const {first,last,run,cliRun}=parsed.data,pr=last.pr;
  const firstAt=Date.parse(first.at),lastAt=Date.parse(last.at);
  if(first.repositoryId!==last.repositoryId||first.headRepositoryId!==last.headRepositoryId||first.pr!==pr||
    run.repositoryId!==last.repositoryId||run.pr!==pr||firstAt>lastAt||lastAt>now||now-firstAt>120000)return result('refs-unavailable',pr);
  if(first.develop!==last.develop||first.prBase!==first.develop||last.prBase!==last.develop||run.base!==last.develop)return result('stale-base',pr);
  if(first.head!==last.head||run.head!==last.head)return result('stale-head',pr);
  if(first.candidate!==last.candidate||run.candidate!==last.candidate||last.candidate===last.head)return result('stale-candidate',pr);
  if(first.state!=='open'||last.state!=='open'||first.draft||last.draft||first.mergeable!==true||last.mergeable!==true)return result('refs-unavailable',pr);
  if(first.reviews!=='clear'||last.reviews!=='clear')return result('review-blocked',pr);
  if(run.status!=='completed')return result('ci-pending',pr);
  if(run.conclusion!=='success')return result(run.conclusion===null||run.conclusion==='unknown'?'ci-incomplete':'ci-failed',pr);
  const jobs=new Map(run.jobs.map(row=>[row.runtime,row]));
  if(!run.inventoryComplete||jobs.size!==dogfoodRuntimes.length||jobs.size!==run.jobs.length||run.jobs.some(row=>row.runAttempt!==run.attempt))return result('ci-incomplete',pr,false,jobs.size);
  let local:ReturnType<typeof dogfoodCheck>;
  try { local=dogfoodCheck(checkout,last.develop,last.candidate,last.head); }
  catch { return result('scope-unverified',pr,false,jobs.size); }
  if(local.manifest.manifestDigest!==run.manifestDigest)return result('scope-unverified',pr,false,jobs.size);
  let policy:ReturnType<typeof installedProfile>;
  try { policy=installedProfile(); } catch { return result('profile-mismatch',pr,true,jobs.size); }
  const readPaths=()=>{if(local.manifest.changes.some(c=>!policy.validQuotaPathChange(c.path,c.status)||!policy.validCliPathChange(c.path,c.status)||!policy.validApplicationPathChange(c.path,c.status)))throw new Error('Unverified focused path change');return local.manifest.changes.map(c=>c.path);};
  for(const runtime of dogfoodRuntimes){
    const row=jobs.get(runtime)!;
    const expected=policy.selectCiProfile({event:'pull_request',runtime,sameRepo:last.repositoryId===last.headRepositoryId?'true':'false',base:last.develop,candidate:last.candidate,readPaths});
    if(row.profile!==expected)return result('profile-mismatch',pr,true,jobs.size);
    if(row.conclusion!=='success'||stepNames.some(k=>row.steps[k]==='fail'))return result(row.conclusion===null||row.conclusion==='unknown'?'ci-incomplete':'ci-failed',pr,true,jobs.size);
    const required=expected==='full'?[...dogfoodChecks,'profile','profileContract','trace','artifact']as const:
      expected==='context'?['build','smoke','profile','profileContract','context','artifact']as const:
      expected==='quota'?['secrets','scope','lint','build','smoke','profile','profileContract','quota','trace','artifact']as const:
      expected==='cli'?['secrets','scope','lint','build','smoke','profile','profileContract','cli','trace','artifact']as const:
      expected==='application'?['build','smoke','profile','profileContract','application','artifact']as const:['build','smoke','profile','profileContract','artifact']as const;
    if(required.some(k=>row.steps[k]!=='pass')||!row.artifact||row.artifact.expired||row.artifact.name!==`di-dogfood-${runtime}-${last.candidate}`)return result('ci-incomplete',pr,true,jobs.size);
  }
  // A separate workflow is not part of the three-job release attestation.
  // However the PR advisory must never report a CLI change consistent while
  // its cross-platform contract/pack evidence is absent, stale or failed.
  if(policy.requiresCliCompatibility(local.manifest.changes.map(c=>c.path))){
    if(!cliRun||cliRun.repositoryId!==last.repositoryId||cliRun.pr!==pr||cliRun.id===run.id||
      cliRun.base!==last.develop||cliRun.head!==last.head||cliRun.candidate!==last.candidate)return result('ci-incomplete',pr,true,jobs.size);
    if(cliRun.status!=='completed')return result('ci-pending',pr,true,jobs.size);
    if(cliRun.conclusion!=='success')return result(cliRun.conclusion===null||cliRun.conclusion==='unknown'?'ci-incomplete':'ci-failed',pr,true,jobs.size);
    const os=new Set(cliRun.jobs.map(j=>j.os));
    if(!cliRun.inventoryComplete||os.size!==3||cliRun.jobs.length!==3||cliRun.jobs.some(j=>j.runAttempt>cliRun.attempt)||
      !cliRun.jobs.some(j=>j.runAttempt===cliRun.attempt))return result('ci-incomplete',pr,true,jobs.size);
    // Legacy same-attempt evidence is unchanged. For mixed attempts do not
    // infer that old green jobs tested the same candidate: every current OS
    // row must carry explicit checkout provenance from its own job logs.
    const mixed=cliRun.jobs.some(j=>j.runAttempt!==cliRun.attempt);
    const jobIds=new Set<number>();
    for(const j of cliRun.jobs){
      const c=j.checkout;
      if(!c){if(mixed)return result('ci-incomplete',pr,true,jobs.size);continue;}
      if(jobIds.has(c.jobId)||c.repositoryId!==cliRun.repositoryId||c.runId!==cliRun.id||c.runAttempt!==j.runAttempt||
        c.base!==last.develop||c.head!==last.head||c.candidate!==last.candidate)return result('ci-incomplete',pr,true,jobs.size);
      jobIds.add(c.jobId);
    }
    if(cliRun.jobs.some(j=>j.contract==='fail'||j.pack==='fail'||j.conclusion!==null&&j.conclusion!=='unknown'&&j.conclusion!=='success'))return result('ci-failed',pr,true,jobs.size);
    if(cliRun.jobs.some(j=>j.conclusion!=='success'||j.contract!=='pass'||j.pack!=='pass'))return result('ci-incomplete',pr,true,jobs.size);
  }
  return result('consistent-reported-only',pr,true,jobs.size);
}
